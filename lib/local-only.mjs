const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const PROXY_HEADERS = ["forwarded", "via", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "cf-connecting-ip"];

/**
 * Whether a request looks like it was made on this machine to this machine's own address.
 * A proxy that rewrites Host and adds no headers still passes, so this is a safety net, not a login.
 */
export function isDirectLocalRequest(headers) {
  return LOCAL_HOST.test(headers.host || "") && !PROXY_HEADERS.some((h) => headers[h] !== undefined);
}
