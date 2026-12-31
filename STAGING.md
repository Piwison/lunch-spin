# Staging Environment — Lunch Wheel

Why this exists: Vercel Preview Deployments already run for every PR, but
Google OAuth's `redirect_uri` is built from a single fixed `APP_ORIGIN`
(server/_core/env.ts), which points at production. Signing in on a preview
URL bounces to production, so the entire signed-in app — which is where
almost every feature lives — could only be verified *after* merging to
`main`. This sets up a second, fully isolated deployment so you can sign in
for real and click through everything on your phone before it ever touches
production.

Staging is a branch of the one Vercel project (`lunch-spin`), not a second
project. An early separate project was tried and is no longer used.

## Branch-scoped staging (the live setup)

- **Staging URL:** `https://lunch-spin-git-staging-egg0322-gmailcoms-projects.vercel.app`
  — the automatic Preview deployment of the long-lived `staging` branch. Free,
  stable (tracks the branch head), no custom domain needed.
- **Isolation** comes from **branch-scoped `Preview (staging)` environment
  variables** on the existing project: a separate `DATABASE_URL` (staging TiDB
  cluster), a fresh `JWT_SECRET`, and an `APP_ORIGIN` set to the staging URL
  above. Production's own vars are untouched — they stay scoped to
  `Production`. Verify the split any time with `vercel env ls` (staging rows
  read `Preview (staging)`; prod rows read `Production, Preview`).
- **Set/refresh a staging var:** `vercel env add <NAME> preview staging`
  (run each one individually — the CLI prompts for the value; pasting several
  `add` commands at once feeds later commands in as the answer to the first).
- **Deploying staging:** `git push origin staging` → the branch Preview
  rebuilds automatically and picks up the current `Preview (staging)` vars.
  Env vars are snapshotted at build time, so **after adding/changing a staging
  var, push a commit** (or redeploy from the dashboard) so the new value is
  baked in.
- **OAuth:** the staging URL's callback
  (`…vercel.app/api/auth/google/callback`) must be in the OAuth client's
  Authorized redirect URIs, and staging `APP_ORIGIN` must equal the staging
  URL — otherwise sign-in bounces.
- **Migrations apply themselves:** the build ends with
  `scripts/migrate-on-deploy.mjs`, which applies pending *additive* migrations to
  this deployment's own `DATABASE_URL` before it goes live (`staging` and
  production only; other previews carry the production URL and are skipped). A
  migration that drops or rewrites something fails the build instead: run
  `drizzle-kit migrate` by hand, then redeploy.
- **⚠️ Never `vercel --prod` from a clone linked to `lunch-spin`** — that
  deploys to *production*, not staging. Staging ships only via
  `git push origin staging`.

## Day-to-day workflow

1. Do feature work on a `claude/<topic>` branch as usual.
2. When ready to *see* it: merge (or push) that branch into `staging` →
   Vercel auto-deploys → open the staging URL on your phone, sign in for
   real, click through the actual feature against isolated data.
3. Once it looks right, merge the original feature branch into `main` as normal.
   (`staging` is a verification waypoint, not a long-lived integration branch —
   feel free to reset it to `main` periodically so it doesn't drift:
   `git checkout staging && git reset --hard origin/main && git push --force-with-lease`.)

## Gotchas (same shape as PRODUCTION.md's, don't relearn them here)
- Migrations: `drizzle-kit generate` ≠ applied. Run `migrate` against the
  **staging** `DATABASE_URL` too, separately from prod, whenever a PR adds one.
- `api/index.js` is a committed build artifact — `pnpm build` before pushing
  any `server/`/`shared/` change, same as for prod.
- This is still real infrastructure with its own (free-tier) cost surface —
  don't leave test data assuming it's ephemeral; TiDB Serverless free tier has
  usage caps like any other cluster.
