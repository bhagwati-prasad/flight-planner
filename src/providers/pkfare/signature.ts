// PKFare authentication. See docs/pkfare/Docs/Development Instructions/Signature.md
// (legacy) and docs/pkfare/Docs/Guides/Signature V2.md.

import { createHash, createHmac, randomBytes } from 'node:crypto';

/** Legacy: sign = MD5(partnerId + partnerKey), sent in the request body. */
export function legacySign(partnerId: string, partnerKey: string): string {
  return createHash('md5').update(partnerId + partnerKey).digest('hex');
}

/** RFC 3986 encoding: only A-Z a-z 0-9 - . _ ~ stay as they are, hex in upper case. */
function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Canonical query: decode, re-encode with RFC 3986, sort by key then value. "+" is a literal plus. */
export function canonicalQuery(rawQuery: string): string {
  if (!rawQuery) return '';
  const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return rawQuery
    .split('&')
    .map((part) => {
      const i = part.indexOf('=');
      const key = i < 0 ? part : part.slice(0, i);
      const value = i < 0 ? '' : part.slice(i + 1);
      return [rfc3986(decodeURIComponent(key)), rfc3986(decodeURIComponent(value))];
    })
    .sort((a, b) => byCodeUnit(a[0], b[0]) || byCodeUnit(a[1], b[1]))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

export interface SignatureV2Input {
  /** Base64 secret as issued by PKFare. */
  secret: string;
  partnerId: string;
  keyId: string;
  /** The full request URL. */
  url: string;
  /** The exact body that is sent, or null for a multipart/form-data upload (not hashed). */
  body: string | null;
  /** Unix time in seconds. */
  timestamp: string;
  requestId: string;
}

export function stringToSignV2(input: SignatureV2Input): string {
  const url = new URL(input.url);
  return [
    'PK2-HMAC-SHA256',
    decodeURIComponent(url.pathname),
    canonicalQuery(url.search.replace(/^\?/, '')),
    input.partnerId,
    input.keyId,
    input.timestamp,
    input.requestId,
    // File uploads (multipart/form-data) sign a fixed text instead of the body.
    input.body === null ? 'UNSIGNED-PAYLOAD' : createHash('sha256').update(input.body, 'utf8').digest('hex'),
  ].join('\n');
}

export function signV2(input: SignatureV2Input): string {
  return createHmac('sha256', Buffer.from(input.secret, 'base64')).update(stringToSignV2(input), 'utf8').digest('base64');
}

export interface V2Credentials {
  secret: string;
  partnerId: string;
  keyId: string;
}

/** The six X-PK-* headers for one request. Timestamp and request id are new every time. */
export function signatureV2Headers(credentials: V2Credentials, url: string, body: string | null, now = Date.now()): Record<string, string> {
  const timestamp = String(Math.floor(now / 1000));
  const requestId = `${now}-${randomBytes(6).toString('hex')}`;
  return {
    'X-PK-Auth-Version': '2',
    'X-PK-Partner-Id': credentials.partnerId,
    'X-PK-Key-Id': credentials.keyId,
    'X-PK-Timestamp': timestamp,
    'X-PK-Request-Id': requestId,
    'X-PK-Signature': signV2({ ...credentials, url, body, timestamp, requestId }),
  };
}
