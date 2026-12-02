// http.js — bounded-timeout fetch wrapper (mirrors RPC_TIMEOUT_MS in chains.js)
export const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS) || 15000;

export function fetchWithTimeout(url, opts = {}, timeoutMs = HTTP_TIMEOUT_MS) {
  const signal = opts.signal ?? AbortSignal.timeout(timeoutMs);
  return fetch(url, { ...opts, signal });
}
