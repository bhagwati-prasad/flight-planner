// Calls the Amadeus Enterprise APIs with an OAuth2 client-credentials token.
// The token is cached until a minute before it expires; a 401 clears it and retries once.

import { ProviderError } from '../../booking/errors.ts';
import { sendRequest, type FetchFn, type HttpResponse } from '../../http.ts';

export interface AmadeusConfig {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  /** Form of payment for ticket issuance (FormOfPayment.other.method), e.g. CASH. */
  paymentMethod: string;
  currency?: string;
  timeoutMs: number;
}

type Env = Record<string, string | undefined>;

export function readAmadeusConfig(env: Env): { config?: AmadeusConfig; missing: string[] } {
  const missing = ['AMADEUS_CLIENT_ID', 'AMADEUS_CLIENT_SECRET'].filter((name) => !env[name]?.trim());
  if (missing.length) return { missing };
  return {
    missing: [],
    config: {
      baseUrl: (env.AMADEUS_BASE_URL?.trim() || 'https://test.travel.api.amadeus.com').replace(/\/+$/, ''),
      clientId: env.AMADEUS_CLIENT_ID!.trim(),
      clientSecret: env.AMADEUS_CLIENT_SECRET!.trim(),
      paymentMethod: env.AMADEUS_PAYMENT_METHOD?.trim() || 'CASH',
      currency: env.AMADEUS_CURRENCY?.trim() || undefined,
      timeoutMs: Number(env.HTTP_TIMEOUT_MS) || 60_000,
    },
  };
}

interface AmadeusErrorBody {
  errors?: Array<{ status?: number; code?: number | string; title?: string; detail?: string }>;
  error?: string;
  error_description?: string;
}

function toProviderError(res: HttpResponse): ProviderError {
  const body = (res.body && typeof res.body === 'object' ? res.body : {}) as AmadeusErrorBody;
  const first = body.errors?.[0];
  if (first) {
    const message = [first.title, first.detail].filter(Boolean).join(': ') || `Amadeus error (HTTP ${res.status})`;
    return new ProviderError('amadeus', String(first.code ?? `HTTP_${res.status}`), message, body);
  }
  if (body.error) {
    return new ProviderError('amadeus', body.error, body.error_description || body.error, body);
  }
  return new ProviderError('amadeus', `HTTP_${res.status}`, `Unexpected response from Amadeus (HTTP ${res.status})`, res.body);
}

export interface AmadeusRequest {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export class AmadeusClient {
  readonly config: AmadeusConfig;
  readonly #fetch: FetchFn;
  #token?: { value: string; expiresAt: number };
  #pendingToken?: Promise<string>;

  constructor(config: AmadeusConfig, fetchFn: FetchFn = fetch) {
    this.config = config;
    this.#fetch = fetchFn;
  }

  /** Sends an authenticated JSON request and returns the parsed response body. */
  async request<T>(req: AmadeusRequest): Promise<T> {
    let res = await this.#send(req, await this.#accessToken());
    if (res.status === 401) {
      this.#token = undefined;
      res = await this.#send(req, await this.#accessToken());
    }
    if (res.status >= 400) throw toProviderError(res);
    return res.body as T;
  }

  #send(req: AmadeusRequest, token: string): Promise<HttpResponse> {
    const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${token}`, ...req.headers };
    if (req.body !== undefined) headers['Content-Type'] = 'application/json';
    return sendRequest({
      provider: 'amadeus',
      method: req.method,
      url: `${this.config.baseUrl}${req.path}`,
      headers,
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      fetch: this.#fetch,
      timeoutMs: this.config.timeoutMs,
    });
  }

  async #accessToken(): Promise<string> {
    if (this.#token && this.#token.expiresAt - 60_000 > Date.now()) return this.#token.value;
    // Share one token request between calls that arrive at the same time.
    this.#pendingToken ??= this.#fetchToken().finally(() => {
      this.#pendingToken = undefined;
    });
    return this.#pendingToken;
  }

  async #fetchToken(): Promise<string> {
    const res = await sendRequest({
      provider: 'amadeus',
      method: 'POST',
      url: `${this.config.baseUrl}/v1/security/oauth2/token`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
      }).toString(),
      fetch: this.#fetch,
      timeoutMs: this.config.timeoutMs,
    });
    const body = res.body as { access_token?: string; expires_in?: number };
    if (res.status !== 200 || !body?.access_token) {
      const err = toProviderError(res);
      throw new ProviderError('amadeus', err.code, `Could not get an Amadeus access token: ${err.message}`, err.details);
    }
    this.#token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 1799) * 1000 };
    return body.access_token;
  }
}
