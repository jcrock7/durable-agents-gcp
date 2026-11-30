// An outbound fetch that only reaches an exact list of hosts over https, with timeouts, and a size-capped body reader.

export type Fetch = typeof globalThis.fetch;

export interface AllowlistedFetchOptions {
  /** Exact host names that may be reached, over https on the default port. */
  hosts: readonly string[];
  /** Per request, for everything but tarballs. */
  timeoutMs: number;
  /** Per request, for the URLs `isTarball` picks out. */
  tarballTimeoutMs: number;
  isTarball: (url: URL) => boolean;
  /**
   * 0 (the default): any redirect is an error. Above 0: redirects are followed by hand, only for GET and
   * HEAD, only to the allowed hosts, at most this many, and the Authorization header is dropped when the
   * host changes.
   */
  maxRedirects?: number;
}

const REDIRECTS = [301, 302, 303, 307, 308];

/** Wraps a fetch so it only reaches `hosts` over https; the timeout is raced too, for a fetch that ignores its signal. */
export function allowlistedFetch(inner: Fetch, options: AllowlistedFetchOptions): Fetch {
  const { hosts, timeoutMs, tarballTimeoutMs, isTarball, maxRedirects = 0 } = options;
  const checkUrl = (url: URL) => {
    if (url.protocol !== "https:" || url.username || url.password || url.port || !hosts.includes(url.hostname)) {
      throw new Error(`request not allowed: ${url.protocol}//${url.host} (only ${hosts.join(" and ")} over https)`);
    }
  };
  return ((input: string | URL | Request, init?: RequestInit) => {
    let url: URL;
    try {
      url = new URL(input instanceof Request ? input.url : String(input));
      checkUrl(url);
    } catch (error) {
      return Promise.reject(error instanceof TypeError ? new Error("invalid URL") : error);
    }
    const ms = isTarball(url) ? tarballTimeoutMs : timeoutMs;
    const timeout = AbortSignal.timeout(ms);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    // The signal also aborts a real fetch mid-body; the race covers a fetch that ignores it.
    const expired = new Promise<never>((_, reject) => {
      const fail = () => reject(new Error(`request to ${url.host}${url.pathname} timed out after ${ms} ms`));
      if (signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
    });
    const follow = async (): Promise<Response> => {
      let current = url;
      let headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      for (let hop = 0; ; hop++) {
        const res = await inner(current.href, { ...init, headers, redirect: "manual", signal });
        const location = res.headers.get("location");
        if (!REDIRECTS.includes(res.status) || !location) return res;
        const method = (init?.method ?? "GET").toUpperCase();
        if (method !== "GET" && method !== "HEAD") throw new Error(`refusing to follow a ${res.status} redirect of a ${method} request`);
        if (hop >= maxRedirects) throw new Error("too many redirects");
        await res.body?.cancel().catch(() => undefined);
        const next = new URL(location, current);
        checkUrl(next);
        if (next.host !== current.host) {
          headers = new Headers(headers);
          headers.delete("authorization");
        }
        current = next;
      }
    };
    const request = maxRedirects > 0 ? follow() : inner(input, { ...init, redirect: "error", signal });
    request.catch(() => undefined);
    expired.catch(() => undefined);
    return Promise.race([request, expired]);
  }) as Fetch;
}

/**
 * Reads a response body, failing as soon as it passes `max` bytes, so a body without a content-length
 * cannot grow past the cap in memory. `tooLarge` gives the error message: with the declared size when the
 * content-length was already over the cap, else without.
 */
export async function readCapped(res: Response, max: number, tooLarge: (declared?: number) => string): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(tooLarge(declared));
  }
  if (!res.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error(tooLarge());
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
