/** An answer from Neon outside 2xx, with the error the server named. */
export class NeonApiError extends Error {
  constructor(
    /** The HTTP status, or 0 when no answer came. */
    readonly status: number,
    /** The server's stable error code, such as `not_found` or `edit_conflict`. */
    readonly code: string,
    message: string,
    /** For `429` and `503`: how many seconds to wait, from `Retry-After`. */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = "NeonApiError";
  }

  /**
   * Whether the same request may succeed later: no answer, a rate limit, an unavailable server,
   * or a gateway or proxy in front of it that gave up waiting for it, as Cloudflare's 520 to 524.
   */
  get transient(): boolean {
    const { status } = this;
    return (
      status === 0 ||
      status === 429 ||
      status === 502 ||
      status === 503 ||
      status === 504 ||
      (status >= 520 && status <= 524)
    );
  }
}

/** Seconds to wait from a `Retry-After` header, or null. */
export function retryAfter(header: string | undefined, now: number): number | null {
  if (header === undefined) return null;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, Math.ceil((date - now) / 1000));
}
