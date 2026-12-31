import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs, no types
import {
  migrationTarget,
  needsAPerson,
  pendingMigrations,
} from "./migrationPlan.mjs";

const one = (sql: string) => [{ sql: [sql], folderMillis: 1 }];

describe("migrationTarget", () => {
  it("migrates only production and the staging branch", () => {
    expect(
      migrationTarget({
        VERCEL_ENV: "production",
        VERCEL_GIT_COMMIT_REF: "main",
      })
    ).toBe("production");
    expect(
      migrationTarget({
        VERCEL_ENV: "preview",
        VERCEL_GIT_COMMIT_REF: "staging",
      })
    ).toBe("staging");
  });

  it("never migrates from a feature branch, whose preview holds the production URL", () => {
    expect(
      migrationTarget({
        VERCEL_ENV: "preview",
        VERCEL_GIT_COMMIT_REF: "claude/x",
      })
    ).toBeNull();
    expect(
      migrationTarget({
        VERCEL_ENV: "development",
        VERCEL_GIT_COMMIT_REF: "staging",
      })
    ).toBeNull();
    expect(migrationTarget({})).toBeNull();
  });
});

describe("pendingMigrations", () => {
  const all = [{ folderMillis: 10 }, { folderMillis: 20 }];
  it("takes what is newer than the newest one applied", () => {
    expect(pendingMigrations(all, "10")).toEqual([{ folderMillis: 20 }]);
    expect(pendingMigrations(all, 20)).toEqual([]);
    expect(pendingMigrations(all, null)).toHaveLength(2);
  });
});

describe("needsAPerson", () => {
  it("lets additive changes through", () => {
    expect(
      needsAPerson(
        one(
          "ALTER TABLE `wheels` ADD `votingEnabled` boolean DEFAULT true NOT NULL;"
        )
      )
    ).toEqual([]);
    expect(needsAPerson(one("CREATE TABLE `a` (`id` int);"))).toEqual([]);
    expect(needsAPerson(one("CREATE INDEX `i` ON `a` (`id`);"))).toEqual([]);
  });

  it.each([
    "ALTER TABLE `wheels` DROP COLUMN `name`;",
    "ALTER TABLE `wheels` ADD `x` int, DROP COLUMN `name`;",
    "ALTER TABLE `wheels` ADD `x` int, DROP `name`;",
    "ALTER TABLE `wheels` MODIFY COLUMN `name` varchar(10);",
    "ALTER TABLE `a` RENAME TO `b`;",
    "DROP TABLE `wheels`;",
    "UPDATE wheels SET name = '';",
    "DELETE FROM wheels;",
  ])("stops on %s", sql => {
    expect(needsAPerson(one(sql))).toHaveLength(1);
  });

  it("the newest migration in this repo can go out on its own", () => {
    const all = readMigrationFiles({ migrationsFolder: "drizzle" });
    expect(needsAPerson(all.slice(-1))).toEqual([]);
  });
});
