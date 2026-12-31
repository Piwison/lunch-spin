import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch, READ_TIMEOUT_MS } from "./apiFetch";

const silent = (_: unknown, init?: RequestInit) =>
  new Promise<Response>((_ok, fail) => init?.signal?.addEventListener("abort", () => fail(init.signal!.reason)));

describe("apiFetch", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("gives up on a read nobody answers", async () => {
    vi.stubGlobal("fetch", vi.fn(silent));
    const failed = expect(apiFetch("/api/x")).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    await failed;
  });

  it("never cuts off a write", async () => {
    const f = vi.fn(silent);
    vi.stubGlobal("fetch", f);
    void apiFetch("/api/x", { method: "POST" });
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS * 4);
    expect(f.mock.calls[0]![1]?.signal).toBeUndefined();
  });

  it("passes the caller's own cancel through", async () => {
    vi.stubGlobal("fetch", vi.fn(silent));
    const mine = new AbortController();
    const failed = expect(apiFetch("/api/x", { signal: mine.signal })).rejects.toBe("left the page");
    mine.abort("left the page");
    await failed;
  });

  it("returns the answer, cookies included", async () => {
    const f = vi.fn(async (_: unknown, _init?: RequestInit) => new Response('{"a":1}', { status: 207 }));
    vi.stubGlobal("fetch", f);
    const res = await apiFetch("/api/x");
    expect([res.status, await res.json(), f.mock.calls[0]![1]?.credentials]).toEqual([207, { a: 1 }, "include"]);
  });
});
