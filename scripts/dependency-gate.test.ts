/**
 * scripts/dependency-gate.test.ts
 *
 * Pins scripts/lib/dependency-gate.ts — the production dependency gate and its
 * reviewed exception (security/audit-exceptions.json, owner decision D0,
 * 2026-12-24): exact advisory/path/version scope, hard expiry, fail-closed on
 * any drift, and every unrelated HIGH+ finding still failing. Dates, reports,
 * lockfiles and registry facts are injected; nothing here touches the network.
 *
 * Pure — no DB. Auto-discovered by scripts/run-tests.ts.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  MAX_EXCEPTION_DAYS, dependencyProblems, evaluateAudit, expiryProblem, parseExceptionFile, rangeFloor, reassess, scanUsage,
  type AuditException, type AuditReport,
} from "./lib/dependency-gate";

const ROOT = process.cwd();
const RECORD_RAW = JSON.parse(readFileSync(path.join(ROOT, "security/audit-exceptions.json"), "utf8"));
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

function record(): AuditException {
  const { exceptions, errors } = parseExceptionFile(clone(RECORD_RAW));
  assert.deepEqual(errors, []);
  return exceptions[0];
}

const ZIP_SLIP = {
  source: 1252759, name: "unzipper", dependency: "unzipper",
  title: "unzipper: Zip Slip Arbitrary File Write via Sibling-Prefix Path Validation Bypass",
  url: "https://github.com/advisories/GHSA-2756-j7rr-9464", severity: "high", range: "<=0.12.4",
};
const UUID = { source: 1119441, name: "uuid", url: "https://github.com/advisories/GHSA-w5hq-g745-h8pq", severity: "moderate", range: "<11.1.1" };

/** The shape `npm audit --omit=dev --json` reports for this tree once #577 lands (unzipper + exceljs + uuid). */
function report(): AuditReport {
  return {
    auditReportVersion: 2,
    vulnerabilities: {
      unzipper: { name: "unzipper", severity: "high", via: [clone(ZIP_SLIP)], nodes: ["node_modules/unzipper"], range: "<=0.12.4" },
      exceljs: { name: "exceljs", severity: "high", via: ["unzipper", "uuid"], nodes: ["node_modules/exceljs"], range: ">=1.8.0" },
      uuid: { name: "uuid", severity: "moderate", via: [clone(UUID)], nodes: ["node_modules/uuid"], range: "<11.1.1" },
      next: { name: "next", severity: "moderate", via: [{ source: 1, url: "https://github.com/advisories/GHSA-mfr8-8qww-v76h", severity: "moderate", range: ">=16.0.0 <16.4.5" }], nodes: ["node_modules/next"] },
    },
  };
}


/** npm's own metadata totals for a report, computed from its entries (as npm does). */
function withMeta(r: AuditReport): AuditReport {
  const counts: Record<string, number> = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
  for (const v of Object.values(r.vulnerabilities ?? {})) if (v && v.severity in counts) counts[v.severity]++;
  return { ...r, metadata: { vulnerabilities: { ...counts, total: Object.values(counts).reduce((a, b) => a + b, 0) } } };
}
/** Evaluate with metadata derived from the entries, unless the test set its own. */
const ev = (r: AuditReport, ex: AuditException[]) => evaluateAudit(r.metadata ? r : withMeta(r), ex);

// ── the record itself (owner requirements 1, 2, 3, 4) ───────────────────────

test("the reviewed record: exact advisory, package, versions, path, approval, hard expiry, weekly cadence", () => {
  const e = record();
  assert.equal(e.ghsa, "GHSA-2756-j7rr-9464");
  assert.deepEqual(e.advisories, ["GHSA-2756-j7rr-9464", "CVE-2026-59972"]);
  assert.equal(e.package, "unzipper");
  assert.equal(e.installedVersion, "0.10.14");
  assert.equal(e.advisoryRange, "<=0.12.4");
  assert.equal(e.advisorySeverity, "high");
  assert.deepEqual(e.path, ["exceljs@4.4.0", "unzipper@0.10.14"]);
  assert.deepEqual(e.auditNodes, ["node_modules/unzipper"]);
  assert.deepEqual(e.parent, { package: "exceljs", installedVersion: "4.4.0", declaredRange: "^0.10.11" });
  assert.equal(e.approvedOn, "2026-12-24");
  assert.ok(e.expiresOn <= "2027-01-23", "owner D0: hard expiry no later than 2027-01-23");
  assert.match(e.reassessment, /weekly/);
  assert.deepEqual(e.usageAllowlist, [], "no source file is allowed the forbidden usage");
  assert.ok(e.justification.reachability.some((r) => /xlsx\.load/.test(r) && /JSZip/.test(r)));
  assert.ok(e.justification.reachability.some((r) => /Parse\(\)/.test(r) && /never Extract or Open/.test(r)));
  assert.ok(e.evidence.length >= 2);
});

test("malformed records fail closed", () => {
  assert.ok(parseExceptionFile(null).errors.length > 0);
  assert.ok(parseExceptionFile({ version: 2, exceptions: [] }).errors.length > 0);
  assert.ok(parseExceptionFile({ version: 1 }).errors.length > 0);
  const mutate = (fn: (x: Record<string, unknown>) => void) => {
    const raw = clone(RECORD_RAW); fn(raw.exceptions[0]); return parseExceptionFile(raw);
  };
  for (const [label, fn] of Object.entries({
    "missing ghsa": (x: Record<string, unknown>) => { delete x.ghsa; },
    "bad ghsa": (x: Record<string, unknown>) => { x.ghsa = "GHSA-xxxx"; },
    "ghsa not in advisories": (x: Record<string, unknown>) => { x.advisories = ["CVE-2026-59972"]; },
    "range version": (x: Record<string, unknown>) => { x.installedVersion = "0.10.x"; },
    "path mismatch": (x: Record<string, unknown>) => { x.path = ["exceljs@4.4.0", "unzipper@0.10.15"]; },
    "no justification": (x: Record<string, unknown>) => { delete x.justification; },
    "empty reachability": (x: Record<string, unknown>) => { (x.justification as Record<string, unknown>).reachability = []; },
    "no evidence": (x: Record<string, unknown>) => { x.evidence = []; },
    "bad date": (x: Record<string, unknown>) => { x.expiresOn = "23/01/2027"; },
    "impossible calendar date": (x: Record<string, unknown>) => { x.approvedOn = "2027-02-01"; x.expiresOn = "2027-02-30"; },
    "missing advisory severity": (x: Record<string, unknown>) => { delete x.advisorySeverity; },
    "unknown advisory severity": (x: Record<string, unknown>) => { x.advisorySeverity = "HIGH"; },
    [`expiry beyond ${MAX_EXCEPTION_DAYS} days`]: (x: Record<string, unknown>) => { x.expiresOn = "2027-01-24"; },
    "expiry before approval": (x: Record<string, unknown>) => { x.expiresOn = "2026-12-23"; },
  })) {
    const r = mutate(fn);
    assert.ok(r.errors.length > 0, label);
    assert.equal(r.exceptions.length, 0, `${label}: a malformed entry is never usable`);
  }
});

// ── hard expiry (requirement 3, 6) ───────────────────────────────────────────

test("hard expiry: valid through 2027-01-23 UTC, fails closed from 2027-01-24", () => {
  const e = record();
  assert.equal(expiryProblem(e, "2026-12-24"), null);
  assert.equal(expiryProblem(e, "2027-01-23"), null);
  assert.match(expiryProblem(e, "2027-01-24") ?? "", /EXPIRED/);
  assert.match(expiryProblem(e, "2030-01-01") ?? "", /EXPIRED/);
  // What the CLI does with an unusable exception: suppress nothing ⇒ the advisory blocks again.
  const r = ev(report(), []);
  assert.deepEqual(r.blocking.map((f) => f.package), ["exceljs", "unzipper"]);
});

// ── dependency drift (requirement 6) ─────────────────────────────────────────

type Lock = { packages: Record<string, { version?: string; dependencies?: Record<string, string> }> };
const realLock = (): Lock => JSON.parse(readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
const realInstalled = () => {
  const v = (p: string) => (JSON.parse(readFileSync(path.join(ROOT, "node_modules", p, "package.json"), "utf8")) as { version: string }).version;
  return { unzipper: v("unzipper"), exceljs: v("exceljs") };
};

test("the committed lockfile and the installed tree match the record", () => {
  assert.deepEqual(dependencyProblems(record(), realLock(), realInstalled()), []);
});

test("version or path drift fails closed", () => {
  const e = record();
  const cases: Record<string, (l: Lock, i: Record<string, string | null>) => void> = {
    "unzipper bumped in lock": (l) => { l.packages["node_modules/unzipper"].version = "0.10.15"; },
    "exceljs bumped in lock": (l) => { l.packages["node_modules/exceljs"].version = "4.4.1"; },
    "installed unzipper differs": (_l, i) => { i.unzipper = "0.12.5"; },
    "installed exceljs missing": (_l, i) => { i.exceljs = null; },
    "exceljs declares another range": (l) => { l.packages["node_modules/exceljs"].dependencies!.unzipper = "^0.11.2"; },
    "a second dependent": (l) => { l.packages["node_modules/some-zip-tool"] = { version: "1.0.0", dependencies: { unzipper: "^0.10.0" } }; },
    "a nested second copy": (l) => { l.packages["node_modules/other/node_modules/unzipper"] = { version: "0.9.0" }; },
    "unzipper becomes direct": (l) => { (l.packages[""] as { dependencies: Record<string, string> }).dependencies.unzipper = "^0.10.14"; },
  };
  for (const [label, fn] of Object.entries(cases)) {
    const l = realLock(); const i: Record<string, string | null> = realInstalled();
    fn(l, i);
    assert.ok(dependencyProblems(e, l, i).length > 0, label);
  }
});

// ── the audit evaluation (requirements 1, 7) ─────────────────────────────────

test("with the exception, ONLY the recorded advisory on the recorded path is suppressed", () => {
  const r = ev(report(), [record()]);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.blocking, [], "exceljs falls to its moderate uuid finding; nothing HIGH remains");
  assert.equal(r.suppressed.length, 1);
  assert.match(r.suppressed[0], /GHSA-2756-j7rr-9464 on unzipper \(exceljs@4\.4\.0 > unzipper@0\.10\.14\)/);
});

test("every unrelated HIGH/CRITICAL finding still fails, unchanged", () => {
  const e = record();
  const add = (name: string, sev: string, extra: Partial<{ via: unknown[]; nodes: string[] }> = {}) => {
    const r = report();
    r.vulnerabilities![name] = { name, severity: sev, via: [{ source: 9, url: `https://github.com/advisories/GHSA-2m3w-6mh6-8j3w`, severity: sev, range: "<9" }], nodes: [`node_modules/${name}`], ...extra } as never;
    return ev(r, [e]);
  };
  assert.deepEqual(add("papaparse", "high").blocking.map((f) => f.package), ["papaparse"]);
  assert.deepEqual(add("next", "critical").blocking.map((f) => [f.package, f.severity]), [["next", "critical"]]);
  assert.deepEqual(add("lodash", "moderate").blocking, [], "below the gate stays below the gate");

  // A SECOND advisory on unzipper is not covered.
  const r2 = report();
  r2.vulnerabilities!.unzipper.via.push({ source: 2, url: "https://github.com/advisories/GHSA-qxr8-q827-836c", severity: "high", range: "<1" });
  assert.deepEqual(ev(r2, [e]).blocking.map((f) => f.package), ["exceljs", "unzipper"]);

  // exceljs's OWN high advisory is not covered.
  const r3 = report();
  r3.vulnerabilities!.exceljs.via.push({ source: 3, url: "https://github.com/advisories/GHSA-6746-99mh-37fc", severity: "high", range: ">=1" });
  assert.deepEqual(ev(r3, [e]).blocking.map((f) => f.package), ["exceljs"]);

  // uuid escalating to high is not covered (exceljs is vulnerable via it).
  const r4 = report();
  (r4.vulnerabilities!.uuid.via[0] as { severity: string }).severity = "high";
  r4.vulnerabilities!.uuid.severity = "high";
  assert.deepEqual(ev(r4, [e]).blocking.map((f) => f.package), ["exceljs", "uuid"]);

  // The same GHSA on a DIFFERENT package is not covered.
  const r5 = report();
  r5.vulnerabilities!.archiver = { name: "archiver", severity: "high", via: [{ ...ZIP_SLIP, name: "archiver" }], nodes: ["node_modules/archiver"] };
  assert.deepEqual(ev(r5, [e]).blocking.map((f) => f.package), ["archiver"]);
});

test("advisory or path assumptions changing fail closed", () => {
  const e = record();
  const widened = report();
  (widened.vulnerabilities!.unzipper.via[0] as { range: string }).range = "<=0.13.0";
  const w = ev(widened, [e]);
  assert.ok(w.errors.some((x) => /advisory range/.test(x)));
  assert.ok(w.blocking.some((f) => f.package === "unzipper"));

  const moved = report();
  moved.vulnerabilities!.unzipper.nodes = ["node_modules/unzipper", "node_modules/x/node_modules/unzipper"];
  const m = ev(moved, [e]);
  assert.ok(m.errors.some((x) => /found at/.test(x)));
  assert.ok(m.blocking.some((f) => f.package === "unzipper"));

  const fixed = report();
  delete fixed.vulnerabilities!.unzipper;
  fixed.vulnerabilities!.exceljs.via = ["uuid"];
  assert.ok(ev(fixed, [e]).errors.some((x) => /stale/.test(x)), "a stale exception must be removed, not left lying around");

  assert.ok(ev({ error: { code: "ENOTFOUND" } }, [e]).errors.length > 0, "npm audit failing is a failure");
  assert.ok(ev({} as AuditReport, [e]).errors.length > 0);
});

// ── usage guard (requirement 5), fixtures ────────────────────────────────────

test("usage scan: every forbidden shape is caught outside the guard's own files", () => {
  const bad = [
    `import unzipper from "unzipper";`,
    `import { Parse } from 'unzipper/lib/parse';`,
    `const u = require("unzipper");`,
    `const u = await import('unzipper');`,
    `new ExcelJS.stream.xlsx.WorkbookReader(stream)`,
    `const reader = ExcelJS.stream ["xlsx"];`,
    `const { WorkbookReader } = something;`,
    `import x from "exceljs/lib/stream/xlsx/workbook-reader";`,
  ];
  for (const text of bad) assert.equal(scanUsage([{ path: "lib/imports/x.ts", text }], []).length > 0, true, text);
  const ok = [`await workbook.xlsx.load(buffer)`, `import ExcelJS from "exceljs";`, `// a comment about unzipping`, `const stream = fs.createReadStream(p);`];
  for (const text of ok) assert.deepEqual(scanUsage([{ path: "lib/imports/x.ts", text }], []), [], text);
  assert.deepEqual(scanUsage([{ path: "scripts/dependency-gate-usage.test.ts", text: bad[2] }], []), [], "guard file exempt");
  assert.deepEqual(scanUsage([{ path: "lib/zip.ts", text: bad[2] }], ["lib/zip.ts"]), [], "reviewed allowlist entry exempt");
});

// ── weekly reassessment decisions (requirement 4) ────────────────────────────

test("reassessment: visible only when a patched compatible path exists", () => {
  const e = record();
  const base = { parentVersions: ["4.3.0", "4.4.0", "4.4.1-prerelease.0"], parentDeps: {}, packageVersions: ["0.10.14", "0.12.4", "0.12.5"], unbundlable: { "0.12.5": true } };
  assert.equal(reassess(e, base).patchedCompatiblePath, false, "today: no exceljs release, the patched unzipper does not bundle");
  assert.equal(reassess(e, { ...base, parentVersions: [...base.parentVersions, "4.4.1"], parentDeps: { "4.4.1": { unzipper: "^0.12.5" } } }).patchedCompatiblePath, true);
  assert.equal(reassess(e, { ...base, parentVersions: [...base.parentVersions, "5.0.0"], parentDeps: { "5.0.0": { jszip: "^3" } } }).patchedCompatiblePath, true, "exceljs dropping unzipper is a path");
  assert.equal(reassess(e, { ...base, parentVersions: [...base.parentVersions, "4.4.1"], parentDeps: { "4.4.1": { unzipper: "^0.11.2" } } }).patchedCompatiblePath, false);
  assert.equal(reassess(e, { ...base, parentVersions: [...base.parentVersions, "4.4.1"], parentDeps: { "4.4.1": { unzipper: "0.12.x || 1" } } }).patchedCompatiblePath, true, "an unparsed range asks for review");
  assert.equal(reassess(e, { ...base, packageVersions: [...base.packageVersions, "0.12.6"], unbundlable: { "0.12.6": false } }).patchedCompatiblePath, true);
  assert.equal(rangeFloor("^0.12.5"), "0.12.5");
  assert.equal(rangeFloor(">= 1.2.3"), "1.2.3");
  assert.equal(rangeFloor("1.x"), null);
});

test("the CLI wiring: package.json deps:gate, no clock override", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts["deps:gate"], "tsx scripts/dependency-gate.ts");
  const cli = readFileSync(path.join(ROOT, "scripts/dependency-gate.ts"), "utf8");
  assert.match(cli, /new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/);
  assert.doesNotMatch(cli, /process\.env\.[A-Z_]*(?:DATE|TODAY|NOW|CLOCK)/, "no env var may move the expiry clock");
  assert.doesNotMatch(cli, /--today|--date|--now/);
});

test("the weekly reassessment workflow: Monday 06:00 UTC, read-only, never on PRs, separate from the gate", () => {
  const wf = readFileSync(path.join(ROOT, ".github/workflows/dependency-exception-reassessment.yml"), "utf8");
  const on = wf.slice(wf.indexOf("\non:\n"), wf.indexOf("\npermissions:"));
  assert.match(on, /schedule:\n\s+- cron: "0 6 \* \* 1"/);
  assert.doesNotMatch(on, /pull_request|push:/);
  assert.match(wf, /\npermissions:\n  contents: read\n/);
  assert.match(wf, /run: npm run deps:gate -- --reassess/);
  assert.match(wf, /timeout-minutes: \d+/);
  assert.doesNotMatch(readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8"), /--reassess/, "the PR gate never runs the reassessment");
});

// ── C1: report-shape drift fails closed (review probes A1–A8) ────────────────

test("report-shape drift fails closed, with or without exceptions", () => {
  const e = record();
  const axios = (adv: Record<string, unknown>, entry: Record<string, unknown> = {}) => {
    const r = report();
    r.vulnerabilities!.axios = { name: "axios", severity: "high", via: [{ source: 7, url: "https://github.com/advisories/GHSA-6746-99mh-37fc", range: "<1.21.0", ...adv }], nodes: ["node_modules/axios"], ...entry } as never;
    return r;
  };
  const failsBoth = (label: string, r: AuditReport) => {
    for (const ex of [[e], []]) {
      const out = ev(clone(r), ex);
      assert.ok(out.blocking.some((f) => f.package === "axios") || out.errors.length > 0, `${label} (exceptions: ${ex.length})`);
    }
  };
  failsBoth("A1 advisory without severity", axios({}));
  failsBoth("A2 upper-case label", axios({ severity: "HIGH" }));
  failsBoth("A3 unknown label, npm says critical", axios({ severity: "severe" }, { severity: "critical" }));
  failsBoth("A4 empty via", axios({ severity: "high" }, { via: [] }));
  failsBoth("A5 dangling via", axios({ severity: "high" }, { via: ["not-in-report"] }));
  // A6: npm's own package verdict is the floor — an entry npm calls HIGH stays HIGH even if its advisory says low.
  const a6 = ev(axios({ severity: "low" }), []);
  assert.deepEqual(a6.blocking.map((f) => f.package).includes("axios"), true, "A6 npm verdict floors the residual");
  // A7: unknown entry-level severity.
  failsBoth("A7 unknown package severity", axios({ severity: "high" }, { severity: "Critical" }));
  // A8: an unknown report version fails closed even with an empty, "clean" body.
  const a8 = evaluateAudit({ auditReportVersion: 3, vulnerabilities: {}, metadata: { vulnerabilities: { high: 3, critical: 0 } } }, [e]);
  assert.ok(a8.errors.some((x) => /report version/.test(x)));
  assert.ok(evaluateAudit({ vulnerabilities: {} } as AuditReport, []).errors.length > 0, "missing version");
});

test("npm's metadata totals are cross-checked", () => {
  const e = record();
  const r = withMeta(report());
  assert.deepEqual(ev(r, [e]).errors, []);
  const more = clone(r); more.metadata!.vulnerabilities!.high = 3;
  assert.ok(ev(more, [e]).errors.some((x) => /HIGH\+CRITICAL/.test(x)), "npm counts a HIGH the entries do not carry");
  const none = clone(r); delete none.metadata;
  assert.ok(evaluateAudit(none, [e]).errors.some((x) => /metadata/.test(x)), "missing totals fail closed");
});

test("the excepted GHSA escalating in severity is no longer covered", () => {
  const r = report();
  (r.vulnerabilities!.unzipper.via[0] as { severity: string }).severity = "critical";
  r.vulnerabilities!.unzipper.severity = "critical";
  r.vulnerabilities!.exceljs.severity = "critical";
  const out = ev(r, [record()]);
  assert.ok(out.errors.some((x) => /advisory severity/.test(x)));
  assert.deepEqual(out.blocking.map((f) => f.package), ["exceljs", "unzipper"]);
});

test("usage scan catch-all: any string literal naming the unzipper module", () => {
  for (const text of [`const r = createRequire(import.meta.url); r("unzipper");`, `const name = 'unzipper/lib/extract';`]) {
    assert.ok(scanUsage([{ path: "lib/x.ts", text }], []).length > 0, text);
  }
});
