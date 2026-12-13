// Sends signed JSON requests to PKFare and unwraps the { errorCode, errorMsg, data } envelope.

import { randomBytes } from 'node:crypto';
import { ProviderError } from '../../booking/errors.ts';
import type { DocumentFile } from '../../booking/types.ts';
import { sendRequest, type FetchFn, type HttpResponse } from '../../http.ts';
import { legacySign, signatureV2Headers } from './signature.ts';

export interface PkfareConfig {
  baseUrl: string;
  auth: 'legacy' | 'v2';
  partnerId: string;
  partnerKey?: string;
  keyId?: string;
  secret?: string;
  timeoutMs: number;
}

type Env = Record<string, string | undefined>;

export function readPkfareConfig(env: Env): { config?: PkfareConfig; missing: string[] } {
  const auth = (env.PKFARE_AUTH?.trim() || 'legacy').toLowerCase();
  if (auth !== 'legacy' && auth !== 'v2') return { missing: ['PKFARE_AUTH (legacy or v2)'] };
  const needed = ['PKFARE_PARTNER_ID', ...(auth === 'v2' ? ['PKFARE_KEY_ID', 'PKFARE_SECRET'] : ['PKFARE_PARTNER_KEY'])];
  const missing = needed.filter((name) => !env[name]?.trim());
  if (missing.length) return { missing };
  return {
    missing: [],
    config: {
      baseUrl: (env.PKFARE_BASE_URL?.trim() || 'https://api.pkfare.com').replace(/\/+$/, ''),
      auth,
      partnerId: env.PKFARE_PARTNER_ID!.trim(),
      partnerKey: env.PKFARE_PARTNER_KEY?.trim(),
      keyId: env.PKFARE_KEY_ID?.trim(),
      secret: env.PKFARE_SECRET?.trim(),
      timeoutMs: Number(env.HTTP_TIMEOUT_MS) || 60_000,
    },
  };
}

/** Extra advice for PKFare error codes that are easy to hit while testing. */
const HINTS: Record<string, string> = {
  B003: 'Check PKFARE_PARTNER_ID and PKFARE_PARTNER_KEY. If your partner is on Signature Authentication mode, set PKFARE_AUTH=v2.',
  S205: 'Your partner is on Legacy Authentication mode. Set PKFARE_AUTH=legacy, or ask PKFare to enable Migration Mode.',
  B029: 'Duplicate booking: these passengers already have an order for this flight. Cancel it first.',
  B103: 'The airline PNR is not ready yet. Wait about 2 minutes after booking, then try again.',
  B107: 'The fare changed while the PNR was being created. Wait about 2 minutes, then try again.',
  B109: 'The supplier crossed the day and the price changed. Wait about 2 minutes, then try again.',
  B166: 'This order can only be refunded for whole journeys: choose every segment of the journey.',
};

/** The file name from a Content-Disposition header, e.g. attachment; filename="voucher.pdf". */
export function filenameFrom(disposition: string | undefined): string | undefined {
  if (!disposition) return undefined;
  const encoded = disposition.match(/filename\*\s*=\s*[\w-]*''([^;]+)/i)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded.trim());
    } catch {
      // fall back to the plain filename
    }
  }
  return disposition.match(/filename\s*=\s*"?([^";]+)"?/i)?.[1].trim();
}

/**
 * A multipart/form-data body as PKFare's docs show it: a "param" part holding JSON (with
 * Content-Type: application/json) and the "file" part. Built by hand because FormData can
 * only give a part a content type by making it a file.
 */
function multipartBody(param: unknown, file: DocumentFile) {
  const boundary = `----flight-planner-${randomBytes(12).toString('hex')}`;
  const part = (headers: string[]) => Buffer.from(`--${boundary}\r\n${headers.join('\r\n')}\r\n\r\n`);
  const filename = file.name.replace(/["\r\n\\]/g, '_');
  const body = Buffer.concat([
    part(['Content-Disposition: form-data; name="param"', 'Content-Type: application/json']),
    Buffer.from(JSON.stringify(param)),
    Buffer.from('\r\n'),
    part([`Content-Disposition: form-data; name="file"; filename="${filename}"`, `Content-Type: ${file.type}`]),
    Buffer.from(file.data),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

interface Envelope {
  errorCode?: string | number;
  errorMsg?: string;
  data?: unknown;
}

export class PkfareClient {
  readonly #config: PkfareConfig;
  readonly #fetch: FetchFn;

  constructor(config: PkfareConfig, fetchFn: FetchFn = fetch) {
    this.#config = config;
    this.#fetch = fetchFn;
  }

  /**
   * POSTs `payload` to `path` and returns the envelope's `data`.
   * `authField` is the name PKFare uses for the legacy credentials on that endpoint:
   * most use "Authentication", Shopping and Ticketing use "authentication".
   */
  async post<T>(path: string, payload: Record<string, unknown>, authField = 'Authentication'): Promise<T> {
    const { url, headers, body } = this.#jsonRequest(path, payload, authField);
    return this.#unwrap<T>(await this.#request(url, headers, body));
  }

  /**
   * POSTs JSON and expects a file back (DownloadAttachmentFile). An error comes back as the
   * usual JSON envelope instead.
   */
  async download(path: string, payload: Record<string, unknown>, authField = 'authentication'): Promise<{ data: Uint8Array; type: string; name?: string }> {
    const { url, headers, body } = this.#jsonRequest(path, payload, authField);
    headers.Accept = '*/*';
    const res = await this.#request(url, headers, body, undefined, true);
    if (res.file && res.status < 300) return { data: res.file.data, type: res.file.type, name: filenameFrom(res.file.disposition) };
    this.#unwrap(res); // throws for an error envelope
    throw new ProviderError('pkfare', 'NO_FILE', 'PKFare answered without a file', res.body);
  }

  /** Uploads a file (UploadAttachmentFile). The legacy credentials travel in the "param" part. */
  async upload<T>(path: string, file: DocumentFile): Promise<T> {
    const { auth, partnerId, partnerKey, keyId, secret } = this.#config;
    const url = `${this.#config.baseUrl}${path}`;
    const param = auth === 'legacy' ? { authentication: { partnerId, sign: legacySign(partnerId, partnerKey!) } } : {};
    const { body, contentType } = multipartBody(param, file);
    const headers: Record<string, string> = { 'Content-Type': contentType, Accept: 'application/json' };
    // Signature V2 does not hash multipart bodies: it signs the fixed text UNSIGNED-PAYLOAD.
    if (auth === 'v2') Object.assign(headers, signatureV2Headers({ partnerId, keyId: keyId!, secret: secret! }, url, null));
    const logBody = { param, file: `${file.name} (${file.type}, ${file.data.length} bytes)` };
    return this.#unwrap<T>(await this.#request(url, headers, body, logBody));
  }

  /** A signed JSON request: legacy credentials in the body, or Signature V2 headers. */
  #jsonRequest(path: string, payload: Record<string, unknown>, authField: string) {
    const { auth, partnerId, partnerKey, keyId, secret } = this.#config;
    const url = `${this.#config.baseUrl}${path}`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    // With Signature V2 the credentials go in headers and the body carries no authentication object.
    const body = JSON.stringify(
      auth === 'legacy' ? { [authField]: { partnerId, sign: legacySign(partnerId, partnerKey!) }, ...payload } : payload,
    );
    if (auth === 'v2') Object.assign(headers, signatureV2Headers({ partnerId, keyId: keyId!, secret: secret! }, url, body));
    return { url, headers, body };
  }

  #request(url: string, headers: Record<string, string>, body: string | Uint8Array<ArrayBuffer>, logBody?: unknown, binary = false) {
    return sendRequest({
      provider: 'pkfare',
      method: 'POST',
      url,
      headers,
      body,
      logBody,
      binary,
      fetch: this.#fetch,
      timeoutMs: this.#config.timeoutMs,
    });
  }

  /** Returns the envelope's data, or throws its error. */
  #unwrap<T>(res: HttpResponse): T {
    const envelope = (res.body && typeof res.body === 'object' ? res.body : {}) as Envelope;
    if (envelope.errorCode !== undefined && String(envelope.errorCode) !== '0') {
      const code = String(envelope.errorCode);
      const message = [envelope.errorMsg || 'PKFare returned an error', HINTS[code]].filter(Boolean).join('. ');
      throw new ProviderError('pkfare', code, message, envelope);
    }
    if (res.status !== 200 || envelope.errorCode === undefined) {
      throw new ProviderError('pkfare', `HTTP_${res.status}`, `Unexpected response from PKFare (HTTP ${res.status})`, res.body);
    }
    return envelope.data as T;
  }
}
