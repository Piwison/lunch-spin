import { createPool, type Pool } from "mysql2";

/**
 * A pooled connection unused for this long is closed instead of reused.
 *
 * Whatever stands between a serverless function and the database forgets idle
 * connections without saying so: a query written to one gets no error and no
 * answer. mysql2 keeps idle connections for good by default, and hands out the
 * most recently used first, so the ones a quiet app leaves behind go stale at
 * the bottom of the pile and are only met by the page that needs several at
 * once: the Lunch diary, which waited forever while the wheel stayed fast.
 */
export const IDLE_LIMIT_MS = 30_000;

type IdlePool = {
  _freeConnections: { length: number; get(i: number): { lastActiveTime: number; destroy(): void } | undefined };
};

export function createDbPool(uri: string): Pool {
  // `maxIdle` below the limit is what switches on mysql2's own idle timer. It
  // only runs while the function does, hence `dropIdle` as well.
  return createPool({ uri, connectionLimit: 10, maxIdle: 9, idleTimeout: IDLE_LIMIT_MS, enableKeepAlive: true });
}

/**
 * Close what has been idle too long, now. A frozen function's timers do not run,
 * so the first request after a pause would otherwise reach the stale connections
 * before mysql2's timer does. Call it before taking a connection.
 */
export function dropIdle(pool: Pool, now = Date.now()): void {
  const free = (pool as unknown as IdlePool)._freeConnections;
  if (!free) return;
  for (let i = free.length - 1; i >= 0; i--) {
    const c = free.get(i);
    if (c && now - c.lastActiveTime > IDLE_LIMIT_MS) c.destroy();
  }
}
