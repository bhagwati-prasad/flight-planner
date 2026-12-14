import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  /** Parsed JSON body (or the raw text for form bodies). */
  body: any;
  rawBody?: string;
  /** Bodies sent as bytes (file uploads). */
  rawBytes?: Buffer;
}

export interface FakeResponse {
  status?: number;
  body?: unknown;
  /** Answer with a file instead of JSON. */
  bytes?: Uint8Array<ArrayBuffer>;
  headers?: Record<string, string>;
}

type Route = [match: string | RegExp, respond: (req: RecordedRequest) => FakeResponse];

/** A fetch that answers from `routes` (first match on the URL wins) and records every request. */
export function fakeFetch(routes: Route[]) {
  const requests: RecordedRequest[] = [];
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const rawBody = typeof init.body === 'string' ? init.body : undefined;
    let body: unknown = rawBody;
    try {
      body = rawBody ? JSON.parse(rawBody) : undefined;
    } catch {
      // form-encoded or text body: keep the text
    }
    const req: RecordedRequest = {
      method: init.method ?? 'GET',
      url,
      path: new URL(url).pathname,
      headers: { ...(init.headers as Record<string, string>) },
      body,
      rawBody,
      rawBytes: init.body instanceof Uint8Array ? Buffer.from(init.body) : undefined,
    };
    requests.push(req);
    const route = routes.find(([match]) => (typeof match === 'string' ? url.includes(match) : match.test(url)));
    if (!route) return new Response(JSON.stringify({ error: `no fake route for ${url}` }), { status: 599 });
    const { status = 200, body: resBody, bytes, headers } = route[1](req);
    if (bytes) return new Response(bytes, { status, headers });
    const hasBody = resBody !== undefined && status !== 204;
    return new Response(hasBody ? JSON.stringify(resBody) : null, {
      status,
      headers: hasBody ? { 'content-type': 'application/json' } : {},
    });
  }) as typeof fetch;
  return { fetch: fn, requests };
}

export function fixture(name: string): any {
  return JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8'));
}

/** Provider calls print one line each; keep test output readable. */
export function silenceLogs() {
  console.log = () => {};
}
