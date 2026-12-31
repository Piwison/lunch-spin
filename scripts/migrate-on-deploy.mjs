#!/usr/bin/env node
/**
 * Runs at the end of a Vercel build (vercel.json buildCommand): applies pending
 * additive migrations to the database THIS deployment uses, before it goes live.
 * If anything is off it exits 1, the build fails, and the previous deployment
 * keeps serving. Outside production and the `staging` branch it does nothing.
 *
 * A migration that drops, renames or rewrites something is refused: apply it by
 * hand with `drizzle-kit migrate`, then redeploy.
 */
import { drizzle } from "drizzle-orm/mysql2";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { migrate } from "drizzle-orm/mysql2/migrator";
import mysql from "mysql2/promise";
import { isLocalHost, parseDbUrl } from "./dbUrl.mjs";
import {
  migrationTarget,
  needsAPerson,
  pendingMigrations,
} from "./migrationPlan.mjs";

const say = msg => console.log(`[migrate] ${msg}`);
const stop = msg => {
  console.error(`[migrate] ${msg}`);
  process.exit(1);
};

// "Don't know where I am" must not read as "nothing to do": the code would go
// live ahead of its database.
if (process.env.VERCEL && !process.env.VERCEL_ENV) {
  stop(
    "VERCEL_ENV is not set: turn on system environment variables for this project."
  );
}
const target = migrationTarget(process.env);
if (!target) {
  say("not production or staging — skipped.");
  process.exit(0);
}
const url = parseDbUrl(process.env.DATABASE_URL);
if (!url) stop(`DATABASE_URL is missing or unreadable for ${target}.`);

const conn = await mysql
  .createConnection({
    host: url.host,
    port: url.port,
    user: url.user,
    password: url.password,
    database: url.database,
    connectTimeout: 20_000,
    ssl: isLocalHost(url.host)
      ? undefined
      : { minVersion: "TLSv1.2", rejectUnauthorized: true },
  })
  .catch(e =>
    stop(`could not connect to the ${target} database: ${e.code ?? e.message}`)
  );

try {
  // Two Vercel projects build the staging branch at once. The second waits, then
  // finds nothing left to apply. Released when the connection closes.
  const [[lock]] = await conn.query(
    "SELECT GET_LOCK('lunch-spin-migrate', 60) AS ok"
  );
  if (Number(lock.ok) !== 1)
    throw new Error("another deploy is still migrating.");

  const has = async table =>
    (await conn.query("SHOW TABLES LIKE ?", [table]))[0].length > 0;
  const last = (await has("__drizzle_migrations"))
    ? (
        await conn.query(
          "SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1"
        )
      )[0][0]?.created_at
    : null;
  // Tables but no record of how they got there: replaying from 0000 would fail halfway.
  if (last == null && (await has("wheels"))) {
    throw new Error(
      "the database has tables but no migration record; apply by hand once."
    );
  }

  const pending = pendingMigrations(
    readMigrationFiles({ migrationsFolder: "drizzle" }),
    last
  );
  const blocked = last == null ? [] : needsAPerson(pending);
  if (blocked.length) {
    throw new Error(
      `not purely additive, apply by hand:\n${blocked.join("\n")}`
    );
  }
  if (pending.length) {
    await migrate(drizzle(conn), { migrationsFolder: "drizzle" });
    say(`${target}: applied ${pending.length}.`);
  } else {
    say(`${target}: nothing to apply.`);
  }
} catch (e) {
  await conn.end().catch(() => {});
  stop(e.cause?.message ?? e.message);
}
await conn.end();
