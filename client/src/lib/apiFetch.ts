/**
 * How long a read may go unanswered. Longer than a cold function in front of a
 * sleeping database needs, and short enough that somebody is still looking.
 */
export const READ_TIMEOUT_MS = 15_000;

/**
 * `fetch` for the API: cookies always, and a read that gets no answer fails
 * instead of leaving its skeleton up for good. React Query then asks again. A
 * write is never cut off, because giving up on it would not undo it.
 */
export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const options: RequestInit = { ...init, credentials: "include" };
  if ((init.method ?? "GET").toUpperCase() !== "GET") return fetch(input, options);

  const stop = new AbortController();
  const passOn = () => stop.abort(init.signal?.reason);
  if (init.signal?.aborted) passOn();
  init.signal?.addEventListener("abort", passOn);
  const timer = setTimeout(() => stop.abort(new DOMException("No answer in time", "TimeoutError")), READ_TIMEOUT_MS);
  try {
    const res = await fetch(input, { ...options, signal: stop.signal });
    // The body is part of the answer: read it before calling off the timer.
    const body = await res.arrayBuffer();
    return new Response(body.byteLength ? body : null, { status: res.status, statusText: res.statusText, headers: res.headers });
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", passOn);
  }
}
