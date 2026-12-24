/**
 * scripts/lib/ci-contract.ts — THE CI CONTRACT, AS DATA.
 *
 * What GitHub CI runs, in the order it runs it, stated once. `npm run ci`
 * (scripts/ci-local.ts) executes these lists; scripts/ci-local.test.ts fails if
 * .github/workflows/ci.yml's `run:` steps, runtime source or Postgres service
 * drift from them. Pure — no I/O — so the test can import it without running
 * anything.
 */

/** ci.yml `test` job, step for step. */
export const TEST_JOB = [
  "npm ci",
  // SEC-002 / TEST-005 — production-dependency advisories at HIGH or above fail
  // the build. Runs before anything else so a vulnerable install is refused
  // before it is typechecked, tested or built. scripts/dependency-gate.ts runs
  // `npm audit --omit=dev` and fails at HIGH+ exactly as `--audit-level=high`
  // did, except the reviewed, expiring exceptions in security/audit-exceptions.json.
  "npm run deps:gate",
  "npx prisma generate",
  "npm run test:unit",
  "npm run typecheck",
  "npm run lint",
] as const;

/** ci.yml `architecture` job, step for step. */
export const ARCHITECTURE_JOB = [
  "npm ci",
  "npx prisma generate",
  "npx prisma migrate deploy",
  "npx prisma db seed",
  "npm run audit:ci",
  // RLS-3 — the tenant-isolation gate. Runs as fm_app (NOBYPASSRLS, non-owner)
  // against the job's own throwaway database, so CI exercises the POLICIES and
  // not merely the application's where-clauses. Before this step existed, CI
  // ran everything as a superuser and could not have detected a policy that
  // did nothing.
  "RLS_TARGET_URL=$DATABASE_URL npm run rls:accept",
  // RLS-8 — the APPLICATION-level proof. The SQL suite above would stay green
  // if the application never used fm_app at all; this one goes red the moment
  // a service reaches the database through any authority but its own. It
  // builds its own throwaway database because it must control the role URLs
  // before lib/db.ts binds them at module load.
  "npm run rls:accept:app",
  // RLS-AI — the AI-surface proof. The two suites above cannot reach it: the
  // model's tools read through their own context/evidence layer, and the
  // failure mode there is not a refusal but a SILENT EMPTY SET that this
  // surface renders as an English absence claim. So this suite proves the
  // absence contract as a real fm_app principal — that an empty-but-visible
  // Space still says "none recorded" while an inaccessible one says the record
  // could not be established, and that no tool argument can name another
  // database identity.
  "npm run rls:accept:ai",
  // RLS-P — the PROVIDER surface. The three suites above cannot reach it: the
  // operational ledger is revoked from fm_app entirely, so its writes have no
  // tenant to scope to and a refusal there is invisible to a tenant-isolation
  // test. This suite proves the ledger is written by fm_system and by nothing
  // else — including the part Postgres cannot tell you, since a row records no
  // writer identity, so the authority is discriminated by revoke/re-grant.
  "npm run rls:accept:plaid",
  // RLS-PREP-C — the CONVERTED FOREGROUND PATHS, attacked. The four suites above
  // predate the conversion of the authenticated foreground financial routes
  // (transaction correction, CSV import, wallet add, FICO, the Investments
  // workspace, Connections, the Plaid routes' own lookups, the wealth
  // amendment), so none of them asks whether Bob can reach Alice THROUGH those
  // paths, or whether a refused write on them raises instead of returning a
  // calm zero. It also runs the deployed-authority report against real roles
  // and against an impostor — the only place that verifier meets a database
  // before a cutover does.
  "npm run rls:accept:foreground",
  // AI RELIABILITY — the allowance reservation on a real fm_system principal.
  // A fake transaction cannot see that Prisma refuses pg_advisory_xact_lock's
  // `void` result (P2010); this suite runs the production module against a
  // throwaway database, concurrently, and measures the fallback's limit.
  "npm run rls:accept:allowance",
  // B11 — Platform AI conversations on real PostgreSQL roles: owner-only RLS,
  // writers never choose time, no fm_system table path, the purge definer under
  // a BYPASSRLS non-superuser owner (and its negative control), the R6
  // boundary, the rotation's narrow path, the account-purge cascade.
  "npm run rls:accept:ai-conversations",
  // Platform AI operational memory on real PostgreSQL roles: owner + ACTIVE-grant
  // RLS, the B2 sourceRefs trigger, immutability, the soft-delete definer as the
  // sole soft-delete path (S2's O1 cases), the purge definers and their negative
  // control, area revocation, the real store and retention seam, the precheck.
  "npm run rls:accept:ai-memory",
  // PRIV-004 — the ENCRYPTION_KEY rotation script and engine against a throwaway
  // database with per-run keys: re-encrypts every registered column, CAS-guarded,
  // read-back verified, idempotent, fail-closed on an unknown key id.
  "npm run accept:key-rotation",
  // B10.5 — the READ-ONLY owner-decision report against a throwaway database:
  // exact counts and date ranges per case, nothing written, no id / amount /
  // name / email in the output, a non-bypass principal refused, UNAVAILABLE on
  // a missing column.
  "npm run accept:b10-5-report",
] as const;

/**
 * ci.yml `site` job, step for step, each run in SITE_DIR. The public website
 * (domain-split Stage B) is its own project: own install, then `npm run verify`
 * — its structural boundary tests, typecheck, lint and a production build in a
 * CONSTRUCTED environment holding no application secret. The job references no
 * repository secret and no database (scripts/ci-local.test.ts pins both).
 */
export const SITE_JOB = [
  "npm ci",
  "npm run verify",
] as const;

/** Where the `site` job runs: the public site's project root. */
export const SITE_DIR = "site";

/** The only variables the local runner passes to the `site` job — no secret can be inherited. */
export function siteJobEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = { CI: "true" };
  for (const k of ["PATH", "HOME", "TMPDIR"] as const) {
    const v = env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** ci.yml's `postgres` service: image and credentials of the throwaway database. */
export const CI_POSTGRES = {
  image: "postgres:16",
  user: "fintracker",
  password: "fintracker",
  database: "fintracker_ci",
} as const;

/** Throwaway, as in ci.yml: prisma/seed.ts encrypts a fake Plaid token with it. */
export const CI_ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";

/** Every variable a Prisma client or CLI could take a database from. */
export const DB_URL_VARS = ["DATABASE_URL", "DIRECT_URL", "SHADOW_DATABASE_URL"] as const;

/** The major a `.nvmrc` names ("24", "v24", "24.21.0" ⇒ 24), or null. */
export function nvmrcMajor(text: string): number | null {
  const m = /^\s*v?(\d+)(?:\.\d+){0,2}\s*$/.exec(text);
  return m ? Number(m[1]) : null;
}

/** The major an `engines.node` range of the form "24.x" / "24" names, or null. */
export function enginesMajor(range: string | undefined): number | null {
  const m = /^\s*(\d+)(?:\.x)?\s*$/.exec(range ?? "");
  return m ? Number(m[1]) : null;
}

/** The inherited environment with every database URL removed. */
export function withoutDatabaseUrls(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of DB_URL_VARS) delete out[k];
  return out;
}
