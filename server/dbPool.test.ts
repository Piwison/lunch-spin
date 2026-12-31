import type { AddressInfo } from "node:net";
import { createServer, type Pool } from "mysql2";
import { afterEach, describe, expect, it } from "vitest";
import { createDbPool, dropIdle, IDLE_LIMIT_MS } from "./dbPool";

/** A MySQL server that answers every query with an OK, and counts who connects. */
async function fakeServer() {
  let opened = 0;
  const server = createServer();
  server.on("connection", (conn) => {
    opened++;
    conn.on("error", () => {});
    conn.serverHandshake({
      protocolVersion: 10,
      serverVersion: "test",
      connectionId: opened,
      statusFlags: 2,
      characterSet: 33,
      capabilityFlags: 0xffffff,
    } as never);
    conn.on("query", () => {
      const c = conn as unknown as { sequenceId: number; writeOk(): void };
      c.sequenceId = 1;
      c.writeOk();
    });
  });
  await new Promise<void>((done) => (server as unknown as { listen(p: number, cb: () => void): void }).listen(0, done));
  const port = ((server as unknown as { _server: { address(): AddressInfo } })._server.address()).port;
  return { url: `mysql://u:p@127.0.0.1:${port}/d`, opened: () => opened, close: () => server.close(() => {}) };
}

describe("dropIdle", () => {
  let cleanup = () => {};
  afterEach(() => cleanup());

  const burst = (pool: Pool, n: number) => Promise.all(Array.from({ length: n }, () => pool.promise().query("SELECT 1")));

  it("replaces connections left idle too long, and keeps the rest", async () => {
    const db = await fakeServer();
    const pool = createDbPool(db.url);
    cleanup = () => (pool.end(() => {}), db.close());

    await burst(pool, 5);
    expect(db.opened()).toBe(5);

    dropIdle(pool);
    await burst(pool, 5);
    expect(db.opened()).toBe(5);

    dropIdle(pool, Date.now() + IDLE_LIMIT_MS + 1000);
    await burst(pool, 5);
    expect(db.opened()).toBe(10);
  });
});
