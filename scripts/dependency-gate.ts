/**
 * scripts/dependency-gate.ts — the production dependency gate (SEC-002 / TEST-005).
 *
 *   npm run deps:gate               # CI `test` job, right after `npm ci`
 *   npm run deps:gate -- --reassess # weekly workflow: audit WITHOUT exceptions + registry check
 *
 * Gate mode runs `npm audit --omit=dev --json` and fails on every finding at
 * HIGH or above, exactly like `npm audit --omit=dev --audit-level=high`, except
 * the advisories recorded in security/audit-exceptions.json — each one only on
 * its exact path and installed version, only until its hard expiry, and only
 * while the usage assumption behind it holds. All the logic and every
 * fail-closed rule live in scripts/lib/dependency-gate.ts (pure, tested by
 * scripts/dependency-gate.test.ts); the runtime reachability probe is
 * scripts/dependency-gate-usage.test.ts (runs in `npm run test:unit`).
 *
 * The clock is the real UTC date. There is deliberately no flag or env var to
 * move it: an expired exception cannot be revived without editing the reviewed
 * record.
 *
 * Reassess mode never affects the PR gate. It writes a report (to
 * $GITHUB_STEP_SUMMARY when set) and exits 1 when a patched compatible path
 * exists, when an exception no longer holds, or when the registry could not be
 * inspected — so the scheduled run is visibly red exactly when someone must act.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  daysUntilExpiry, dependencyProblems, evaluateAudit, expiryProblem, parseExceptionFile, reassess, scanUsage,
  type AuditException, type AuditReport, type RegistryFacts,
} from "./lib/dependency-gate";

const ROOT = process.cwd();
const EXCEPTIONS_FILE = "security/audit-exceptions.json";
const SCAN_DIRS = ["app", "lib", "components", "jobs", "scripts", "prisma", "context", "types", "site"];
const SKIP_DIRS = new Set(["node_modules", ".next", ".git", "tmp", "backups", "_v26pre_bundle"]);
const SOURCE_RE = /\.(?:[cm]?[jt]sx?)$/;

function todayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

function loadExceptions(): { exceptions: AuditException[]; errors: string[] } {
  const file = path.join(ROOT, EXCEPTIONS_FILE);
  if (!existsSync(file)) return { exceptions: [], errors: [`${EXCEPTIONS_FILE} is missing`] };
  try {
    return parseExceptionFile(JSON.parse(readFileSync(file, "utf8")));
  } catch (err) {
    return { exceptions: [], errors: [`${EXCEPTIONS_FILE} is not valid JSON: ${(err as Error).message}`] };
  }
}

function installedVersion(pkg: string): string | null {
  try {
    return (JSON.parse(readFileSync(path.join(ROOT, "node_modules", pkg, "package.json"), "utf8")) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

function collectSources(): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (SOURCE_RE.test(entry.name)) out.push({ path: path.relative(ROOT, full).split(path.sep).join("/"), text: readFileSync(full, "utf8") });
    }
  };
  for (const d of SCAN_DIRS) if (existsSync(path.join(ROOT, d)) && statSync(path.join(ROOT, d)).isDirectory()) walk(path.join(ROOT, d));
  for (const f of readdirSync(ROOT)) {
    if (SOURCE_RE.test(f) && statSync(path.join(ROOT, f)).isFile()) out.push({ path: f, text: readFileSync(path.join(ROOT, f), "utf8") });
  }
  return out;
}

function runAudit(): AuditReport {
  const r = spawnSync("npm", ["audit", "--omit=dev", "--json"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  try {
    return JSON.parse(r.stdout) as AuditReport;
  } catch {
    return { error: `npm audit exited ${r.status} without JSON: ${(r.stderr || r.stdout).slice(0, 300)}` };
  }
}

/** Every problem that makes an exception unusable, whatever the audit says. */
function exceptionProblems(exceptions: AuditException[], fileErrors: string[]): string[] {
  const problems = [...fileErrors];
  const lock = JSON.parse(readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
  const sources = collectSources();
  for (const e of exceptions) {
    const exp = expiryProblem(e, todayUTC());
    if (exp) problems.push(exp);
    problems.push(...dependencyProblems(e, lock, {
      [e.package]: installedVersion(e.package),
      [e.parent.package]: installedVersion(e.parent.package),
    }));
    problems.push(...scanUsage(sources, e.usageAllowlist).map((h) => `${e.id}: usage assumption broken — ${h}`));
  }
  return problems;
}

function gate(): number {
  const { exceptions, errors } = loadExceptions();
  const problems = exceptionProblems(exceptions, errors);
  // Fail closed: a broken exception record suppresses NOTHING.
  const usable = problems.length === 0 ? exceptions : [];
  const report = runAudit();
  const result = evaluateAudit(report, usable);

  console.log(`dependency gate — npm audit --omit=dev, fail at HIGH+; ${usable.length} active exception(s) (${EXCEPTIONS_FILE})`);
  for (const e of usable) {
    const left = daysUntilExpiry(e, todayUTC());
    console.log(`  exception ${e.id}: ${e.ghsa} on ${e.path.join(" > ")}, expires ${e.expiresOn} (${left} day(s) left)${left <= 7 ? "  ⚠️ EXPIRING" : ""}`);
  }
  for (const s of result.suppressed) console.log(`  suppressed: ${s}`);
  for (const p of problems) console.log(`  ✗ exception unusable: ${p}`);
  for (const e of result.errors) console.log(`  ✗ ${e}`);
  for (const f of result.blocking) console.log(`  ✗ ${f.package} — ${f.severity}${f.advisories.length ? `: ${f.advisories.join(", ")}` : ""}${f.via.length ? ` (via ${f.via.join(", ")})` : ""}`);
  const meta = (report as { metadata?: { vulnerabilities?: unknown } }).metadata?.vulnerabilities;
  if (meta) console.log(`  npm audit totals (before exceptions): ${JSON.stringify(meta)}`);

  const failed = problems.length > 0 || result.errors.length > 0 || result.blocking.length > 0;
  console.log(failed ? "\n[deps:gate] FAILED" : "\n[deps:gate] PASSED — no unexcepted HIGH/CRITICAL production advisory");
  return failed ? 1 : 0;
}

function npmView(spec: string, field: string): unknown {
  const r = spawnSync("npm", ["view", spec, field, "--json"], { cwd: ROOT, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`npm view ${spec} ${field} failed: ${r.stderr.slice(0, 200)}`);
  return r.stdout.trim() ? JSON.parse(r.stdout) : undefined;
}

/** Download (never install or execute) a package tarball and look for the require the app cannot bundle. */
function hasUnbundlableRequire(spec: string): boolean {
  const dir = mkdtempSync(path.join(tmpdir(), "deps-gate-"));
  try {
    const pack = spawnSync("npm", ["pack", spec, "--ignore-scripts", "--json", "--pack-destination", dir], { cwd: dir, encoding: "utf8" });
    if (pack.status !== 0) throw new Error(`npm pack ${spec} failed: ${pack.stderr.slice(0, 200)}`);
    const tgz = (JSON.parse(pack.stdout) as Array<{ filename: string }>)[0].filename;
    const tar = spawnSync("tar", ["-xzf", path.join(dir, tgz), "-C", dir], { encoding: "utf8" });
    if (tar.status !== 0) throw new Error(`tar failed: ${tar.stderr.slice(0, 200)}`);
    const pkg = JSON.parse(readFileSync(path.join(dir, "package", "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    const declared = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {})]);
    let found = false;
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) { if (e.name !== "node_modules") walk(f); continue; }
        if (!/\.[cm]?js$/.test(e.name)) continue;
        for (const m of readFileSync(f, "utf8").matchAll(/require\(\s*['"](@aws-sdk\/[^'"]+)['"]\s*\)/g)) if (!declared.has(m[1])) found = true;
      }
    };
    walk(path.join(dir, "package"));
    return found;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function reassessMode(): number {
  const out: string[] = ["## Dependency exception reassessment", "", `Date (UTC): ${todayUTC()}`, ""];
  let visible = false;

  const report = runAudit();
  const fmt = (f: { package: string; severity: string; advisories: string[]; via: string[] }) =>
    `${f.package} — ${f.severity}${f.advisories.length ? `: ${f.advisories.join(", ")}` : ""}${f.via.length ? ` (via ${f.via.join(", ")})` : ""}`;
  const raw = evaluateAudit(report, []);
  out.push("### Production audit WITHOUT exceptions (HIGH+)", "");
  if (raw.errors.length) { visible = true; out.push(...raw.errors.map((e) => `- ✗ ${e}`)); }
  out.push(...(raw.blocking.length ? raw.blocking.map((f) => `- ${fmt(f)}`) : ["- none"]), "");

  const { exceptions, errors } = loadExceptions();
  const problems = exceptionProblems(exceptions, errors);
  out.push("### Exception validity", "");
  if (problems.length) { visible = true; out.push(...problems.map((p) => `- ✗ ${p}`)); }
  else out.push(...exceptions.map((e) => `- ${e.id}: ${e.ghsa}, expires ${e.expiresOn} (${daysUntilExpiry(e, todayUTC())} day(s) left)`));
  out.push("");

  // Anything HIGH+ the exceptions do not cover (a new unrelated advisory) turns the run red too.
  const gated = evaluateAudit(report, problems.length ? [] : exceptions);
  out.push("### HIGH+ NOT covered by an exception", "");
  if (gated.blocking.length || gated.errors.length) visible = true;
  out.push(...gated.errors.map((e) => `- ✗ ${e}`), ...(gated.blocking.length ? gated.blocking.map((f) => `- ✗ ${fmt(f)}`) : gated.errors.length ? [] : ["- none"]), "");

  for (const e of exceptions) {
    out.push(`### Upgrade paths for ${e.id}`, "");
    try {
      const parentVersions = npmView(e.parent.package, "versions") as string[];
      const latestParent = parentVersions.filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop()!;
      const packageVersions = npmView(e.package, "versions") as string[];
      const latestPatched = packageVersions.filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop()!;
      const facts: RegistryFacts = {
        parentVersions,
        parentDeps: { [latestParent]: npmView(`${e.parent.package}@${latestParent}`, "dependencies") as Record<string, string> | undefined },
        packageVersions,
        unbundlable: { [latestPatched]: hasUnbundlableRequire(`${e.package}@${latestPatched}`) },
      };
      const r = reassess(e, facts);
      out.push(...r.lines, "");
      if (r.patchedCompatiblePath) visible = true;
    } catch (err) {
      visible = true;
      out.push(`- ✗ registry inspection failed: ${(err as Error).message}`, "");
    }
  }
  out.push(visible ? "**Result: ACTION NEEDED** (this run fails so it is visible)." : "**Result: no patched compatible path yet; exception still valid.** The PR gate is unaffected by this workflow.");

  const text = out.join("\n");
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  return visible ? 1 : 0;
}

process.exit(process.argv.includes("--reassess") ? reassessMode() : gate());
