// Outbound HTTP for providers. Every call is logged as one console line and recorded
// in the current request's call list, which the REST API returns as `calls` so you
// can see exactly what was sent to the provider and what came back.

import { AsyncLocalStorage } from 'node:async_hooks';
import { ProviderError } from './booking/errors.ts';

export type FetchFn = typeof fetch;

export interface ProviderCall {
  provider: string;
  method: string;
  url: string;
  status?: number;
  ms?: number;
  requestHeaders?: Record<string, string>;
  requestBody?: unknown;
  responseBody?: unknown;
  error?: string;
}

/** Holds the calls made while handling one incoming API request. */
export const callLog = new AsyncLocalStorage<ProviderCall[]>();

export interface HttpRequest {
  provider: string;
  method: string;
  url: string;
  headers?: Record<string, string>;
  /** The body exactly as it is sent (already serialized). */
  body?: string | Uint8Array<ArrayBuffer>;
  /** What to show for the body in logs and `calls`, instead of the body itself (e.g. for file uploads). */
  logBody?: unknown;
  /** Expect a file: a response that is not JSON comes back as bytes. */
  binary?: boolean;
  fetch: FetchFn;
  timeoutMs: number;
}

export interface HttpResponse {
  status: number;
  /** Parsed JSON, or the raw text when the body is not JSON. */
  body: unknown;
  /** For `binary` requests answered with a file. */
  file?: { data: Uint8Array; type: string; disposition?: string };
}

// Values that must never appear in logs or in `calls`.
const SECRET_KEYS = new Set([
  'sign',
  'partnerkey',
  'secret',
  'client_secret',
  'authorization',
  'x-pk-signature',
  'access_token',
]);

/** Deep copy with secret values replaced by "***". */
export function maskSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SECRET_KEYS.has(k.toLowerCase()) ? '***' : maskSecrets(v)]),
    );
  }
  return value;
}

function parseBody(text: string, contentType: string | null): unknown {
  if (!text) return null;
  if (contentType?.includes('json') || /^\s*[[{]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      // fall through: keep the text
    }
  }
  return text;
}

function forLog(body: string | undefined): unknown {
  if (body === undefined) return undefined;
  const parsed = parseBody(body, null);
  if (typeof parsed === 'string') {
    // form-encoded (Amadeus token request): mask its secret too
    return Object.fromEntries(new URLSearchParams(parsed));
  }
  return parsed;
}

export async function sendRequest(req: HttpRequest): Promise<HttpResponse> {
  const call: ProviderCall = {
    provider: req.provider,
    method: req.method,
    url: req.url,
    requestHeaders: maskSecrets(req.headers ?? {}) as Record<string, string>,
    requestBody: maskSecrets(req.logBody ?? (typeof req.body === 'string' ? forLog(req.body) : undefined)),
  };
  callLog.getStore()?.push(call);
  const started = performance.now();
  try {
    const res = await req.fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal: AbortSignal.timeout(req.timeoutMs),
    });
    const contentType = res.headers.get('content-type');
    call.status = res.status;
    if (req.binary && !contentType?.includes('json')) {
      const data = new Uint8Array(await res.arrayBuffer());
      const type = contentType ?? 'application/octet-stream';
      const disposition = res.headers.get('content-disposition') ?? undefined;
      call.responseBody = { file: `${data.length} bytes, ${type}${disposition ? `, ${disposition}` : ''}` };
      return { status: res.status, body: null, file: { data, type, disposition } };
    }
    const body = parseBody(await res.text(), contentType);
    call.responseBody = maskSecrets(body);
    return { status: res.status, body };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    call.error = message;
    throw new ProviderError(req.provider, 'NETWORK_ERROR', `Could not reach ${req.provider}: ${message}`);
  } finally {
    call.ms = Math.round(performance.now() - started);
    console.log(`[${req.provider}] ${req.method} ${req.url} -> ${call.status ?? 'failed'} in ${call.ms}ms`);
  }
}
