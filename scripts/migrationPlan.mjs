/**
 * What a deploy may do to its database — the decisions behind
 * scripts/migrate-on-deploy.mjs, kept free of I/O so they can be tested.
 */

/**
 * Only the two deployments that own a database migrate it. Every OTHER preview
 * branch is given the PRODUCTION DATABASE_URL (STAGING.md), so a feature branch
 * must never get here.
 * @returns {"production" | "staging" | null}
 */
export function migrationTarget(env) {
  if (env.VERCEL_ENV === "production") return "production";
  if (env.VERCEL_ENV === "preview" && env.VERCEL_GIT_COMMIT_REF === "staging")
    return "staging";
  return null;
}

/** Same rule as drizzle's migrator: newer than the newest one recorded. */
export function pendingMigrations(migrations, lastAppliedAt) {
  return migrations.filter(
    m => lastAppliedAt == null || m.folderMillis > Number(lastAppliedAt)
  );
}

const ADDITIVE = [
  /^CREATE\s+TABLE\b/i,
  /^CREATE\s+(UNIQUE\s+)?INDEX\b/i,
  /^ALTER\s+TABLE\s+\S+\s+ADD\b/i,
];

/**
 * Statements that are not purely additive. An allowlist, so anything it does
 * not recognise (DROP, MODIFY, RENAME, UPDATE, ...) waits for a person.
 */
export function needsAPerson(migrations) {
  return migrations
    .flatMap(m => m.sql)
    .map(s => s.replace(/--.*$/gm, "").trim())
    .filter(
      s =>
        s &&
        !(
          ADDITIVE.some(re => re.test(s)) &&
          !/\b(DROP|MODIFY|CHANGE|RENAME)\s+(COLUMN|TABLE|INDEX|KEY|PRIMARY|`)/i.test(
            s
          )
        )
    );
}
