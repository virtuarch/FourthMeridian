/**
 * scripts/lib/dependency-gate.ts — the production dependency gate, as pure logic.
 *
 * SEC-002 / TEST-005: production-dependency advisories at HIGH or above fail
 * the build. Until 2026-12 that was a bare `npm audit --omit=dev
 * --audit-level=high`. This module evaluates the same `npm audit --json` report
 * with ONE addition: a reviewed exception (security/audit-exceptions.json) may
 * suppress ONE advisory on ONE exact dependency path at ONE exact installed
 * version until a hard expiry. Everything else is enforced unchanged.
 *
 * FAIL CLOSED. The gate fails when:
 *   · the exception file is missing or malformed, or an entry's expiry is more
 *     than MAX_EXCEPTION_DAYS after its approval;
 *   · today (UTC) is after an entry's `expiresOn`;
 *   · the installed / locked version of the package or its parent differs from
 *     the record, the package gains another dependent, or a second copy appears;
 *   · an excepted advisory no longer matches a finding (stale exception: remove
 *     it) or its advisory range changed;
 *   · a source file starts using the dependency in the way the justification
 *     rules out (scanUsage below);
 *   · npm audit itself errors or returns no report;
 *   · any other finding at HIGH or above remains.
 *
 * Pure: no I/O. scripts/dependency-gate.ts does the I/O; the tests inject
 * reports, lockfiles, dates and source text.
 */

export const SEVERITY_ORDER = ["info", "low", "moderate", "high", "critical"] as const;
export type Severity = (typeof SEVERITY_ORDER)[number];
export const GATE_LEVEL: Severity = "high";

/** An exception may never be approved for longer than this (owner D0: 30 days). */
export const MAX_EXCEPTION_DAYS = 30;

export interface AuditException {
  id: string;
  advisories: string[];
  ghsa: string;
  package: string;
  installedVersion: string;
  advisoryRange: string;
  advisorySeverity: Severity;
  patchedIn: string;
  path: string[];
  auditNodes: string[];
  parent: { package: string; installedVersion: string; declaredRange: string };
  justification: { summary: string; reachability: string[]; whyNotFixed: string };
  evidence: string[];
  approvedBy: string;
  approvedOn: string;
  expiresOn: string;
  reassessment: string;
  usageAllowlist: string[];
}

const GHSA_RE = /^GHSA-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const dayNumber = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 86_400_000;
/** YYYY-MM-DD that names a real day (rejects 2027-02-30, which Date would roll over). */
const isCalendarDate = (iso: string) => DATE_RE.test(iso) && !Number.isNaN(dayNumber(iso)) && new Date(`${iso}T00:00:00Z`).toISOString().slice(0, 10) === iso;

/** Validate the parsed exception file. Any problem ⇒ errors (the gate fails). */
export function parseExceptionFile(raw: unknown): { exceptions: AuditException[]; errors: string[] } {
  const errors: string[] = [];
  if (typeof raw !== "object" || raw === null) return { exceptions: [], errors: ["exception file is not a JSON object"] };
  const file = raw as { version?: unknown; exceptions?: unknown };
  if (file.version !== 1) errors.push(`unsupported exception file version ${JSON.stringify(file.version)} (expected 1)`);
  if (!Array.isArray(file.exceptions)) return { exceptions: [], errors: [...errors, "`exceptions` must be an array"] };
  const exceptions: AuditException[] = [];
  file.exceptions.forEach((e: unknown, i: number) => {
    const at = `exceptions[${i}]`;
    if (typeof e !== "object" || e === null) { errors.push(`${at}: not an object`); return; }
    const x = e as Record<string, unknown>;
    const errs: string[] = [];
    for (const k of ["id", "ghsa", "package", "installedVersion", "advisoryRange", "advisorySeverity", "patchedIn", "approvedBy", "approvedOn", "expiresOn", "reassessment"]) {
      if (!isStr(x[k])) errs.push(`${at}.${k} missing`);
    }
    for (const k of ["advisories", "path", "auditNodes", "evidence", "usageAllowlist"]) {
      if (!isStrArr(x[k])) errs.push(`${at}.${k} must be a string array`);
    }
    const parent = x.parent as Record<string, unknown> | undefined;
    if (!parent || !isStr(parent.package) || !isStr(parent.installedVersion) || !isStr(parent.declaredRange)) errs.push(`${at}.parent incomplete`);
    const j = x.justification as Record<string, unknown> | undefined;
    if (!j || !isStr(j.summary) || !isStrArr(j.reachability) || j.reachability.length === 0 || !isStr(j.whyNotFixed)) errs.push(`${at}.justification incomplete`);
    if (errs.length === 0) {
      if (!GHSA_RE.test(x.ghsa as string)) errs.push(`${at}.ghsa is not a GHSA id`);
      if (!(x.advisories as string[]).includes(x.ghsa as string)) errs.push(`${at}.advisories must include the ghsa`);
      if (!SEMVER_RE.test(x.installedVersion as string) || !SEMVER_RE.test(parent!.installedVersion as string)) errs.push(`${at}: installed versions must be exact x.y.z`);
      if (!isSeverity(x.advisorySeverity)) errs.push(`${at}.advisorySeverity must be one of ${SEVERITY_ORDER.join("/")}`);
      if (!isCalendarDate(x.approvedOn as string) || !isCalendarDate(x.expiresOn as string)) errs.push(`${at}: dates must be real YYYY-MM-DD calendar dates`);
      else {
        const span = dayNumber(x.expiresOn as string) - dayNumber(x.approvedOn as string);
        if (!(span >= 0 && span <= MAX_EXCEPTION_DAYS)) errs.push(`${at}: expiresOn must be within ${MAX_EXCEPTION_DAYS} days of approvedOn (is ${span})`);
      }
      if ((x.auditNodes as string[]).length === 0 || (x.evidence as string[]).length === 0) errs.push(`${at}: auditNodes and evidence must be non-empty`);
      const path = x.path as string[];
      if (path.length < 2 || path[path.length - 1] !== `${x.package}@${x.installedVersion}` || path[path.length - 2] !== `${parent!.package}@${parent!.installedVersion}`) {
        errs.push(`${at}.path must end "${parent?.package}@<v> > ${x.package}@<v>" matching the installed versions`);
      }
    }
    if (errs.length) errors.push(...errs);
    else exceptions.push(x as unknown as AuditException);
  });
  return { exceptions, errors };
}

/** Hard expiry: the exception covers `expiresOn` itself (UTC) and nothing after. */
export function expiryProblem(e: AuditException, todayUTC: string): string | null {
  return todayUTC > e.expiresOn ? `${e.id} EXPIRED on ${e.expiresOn} (today ${todayUTC} UTC) — the advisory is enforced again` : null;
}

export function daysUntilExpiry(e: AuditException, todayUTC: string): number {
  return dayNumber(e.expiresOn) - dayNumber(todayUTC);
}

type LockPackages = Record<string, { version?: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>; peerDependencies?: Record<string, string> }>;

/**
 * The dependency assumptions behind the record, checked against package-lock
 * and what is actually installed (node_modules/<pkg>/package.json versions).
 */
export function dependencyProblems(e: AuditException, lock: { packages?: LockPackages }, installed: Record<string, string | null>): string[] {
  const p: string[] = [];
  const pk = lock.packages ?? {};
  const self = pk[`node_modules/${e.package}`];
  const parent = pk[`node_modules/${e.parent.package}`];
  if (self?.version !== e.installedVersion) p.push(`${e.id}: lockfile ${e.package} is ${self?.version ?? "absent"}, record says ${e.installedVersion}`);
  if (parent?.version !== e.parent.installedVersion) p.push(`${e.id}: lockfile ${e.parent.package} is ${parent?.version ?? "absent"}, record says ${e.parent.installedVersion}`);
  if (installed[e.package] !== e.installedVersion) p.push(`${e.id}: installed ${e.package} is ${installed[e.package] ?? "absent"}, record says ${e.installedVersion}`);
  if (installed[e.parent.package] !== e.parent.installedVersion) p.push(`${e.id}: installed ${e.parent.package} is ${installed[e.parent.package] ?? "absent"}, record says ${e.parent.installedVersion}`);
  const declared = parent?.dependencies?.[e.package];
  if (declared !== e.parent.declaredRange) p.push(`${e.id}: ${e.parent.package} declares ${e.package}@${declared ?? "nothing"}, record says ${e.parent.declaredRange}`);
  const copies = Object.keys(pk).filter((k) => k === `node_modules/${e.package}` || k.endsWith(`/node_modules/${e.package}`)).sort();
  if (JSON.stringify(copies) !== JSON.stringify([...e.auditNodes].sort())) p.push(`${e.id}: ${e.package} is installed at ${JSON.stringify(copies)}, record says ${JSON.stringify(e.auditNodes)}`);
  const dependents = Object.entries(pk)
    .filter(([k, v]) => k !== "" && [v.dependencies, v.optionalDependencies, v.peerDependencies].some((d) => d && e.package in d))
    .map(([k]) => k).sort();
  if (JSON.stringify(dependents) !== JSON.stringify([`node_modules/${e.parent.package}`])) p.push(`${e.id}: ${e.package} dependents are ${JSON.stringify(dependents)}, record allows only node_modules/${e.parent.package}`);
  const root = pk[""];
  if (root && [root.dependencies, root.optionalDependencies].some((d) => d && e.package in d)) p.push(`${e.id}: ${e.package} became a direct dependency`);
  return p;
}

// ── the audit report ─────────────────────────────────────────────────────────

export interface AuditAdvisory { source?: number; name?: string; title?: string; url?: string; severity?: string; range?: string }
export interface AuditVulnerability { name: string; severity: string; via: Array<string | AuditAdvisory>; nodes?: string[]; range?: string }
export interface AuditReport {
  auditReportVersion?: number;
  vulnerabilities?: Record<string, AuditVulnerability>;
  metadata?: { vulnerabilities?: Partial<Record<Severity | "total", number>> };
  error?: unknown;
}

export interface Finding { package: string; severity: Severity; advisories: string[]; via: string[] }

export const ghsaOf = (a: AuditAdvisory): string | null => a.url?.match(/GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i)?.[0] ?? null;
const rank = (s: Severity) => SEVERITY_ORDER.indexOf(s);
const isSeverity = (s: unknown): s is Severity => typeof s === "string" && (SEVERITY_ORDER as readonly string[]).includes(s);

/** The npm audit JSON shape this evaluator understands; anything else fails closed. */
export const AUDIT_REPORT_VERSION = 2;

/**
 * Evaluate a `npm audit --omit=dev --json` report.
 *
 * SUPPRESSION: an advisory is suppressed only when ghsa, package, audit node
 * set, advisory range AND advisory severity all equal an exception's.
 *
 * SEVERITY: a package's residual severity is the max of its unsuppressed
 * advisories and the residual severity of the packages it is vulnerable via,
 * FLOORED at npm's own package-level verdict unless an excepted advisory lies in
 * the package's own advisories or its transitive `via` subtree. So exceljs
 * (high only via unzipper, plus a moderate uuid) drops below the gate when
 * unzipper's one advisory is suppressed; every other package keeps at least the
 * severity npm gives it — exactly as `--audit-level=high` would.
 *
 * FAIL CLOSED on report-shape drift: an unknown report version, a missing or
 * unknown severity label (counted as critical), an entry with no `via`, a `via`
 * naming a package absent from the report, a missing `metadata.vulnerabilities`,
 * or npm's own HIGH+CRITICAL total disagreeing with the entries — each is an
 * error, and any error fails the gate.
 */
export function evaluateAudit(report: AuditReport, exceptions: AuditException[]): { blocking: Finding[]; suppressed: string[]; errors: string[] } {
  const errors: string[] = [];
  if (!report || typeof report !== "object" || report.error || typeof report.vulnerabilities !== "object" || report.vulnerabilities === null) {
    return { blocking: [], suppressed: [], errors: [`npm audit returned no usable report: ${JSON.stringify(report?.error ?? report).slice(0, 300)}`] };
  }
  if (report.auditReportVersion !== AUDIT_REPORT_VERSION) {
    return { blocking: [], suppressed: [], errors: [`npm audit report version ${JSON.stringify(report.auditReportVersion)} is not the understood version ${AUDIT_REPORT_VERSION} — re-review the gate before trusting it`] };
  }
  const vulns = report.vulnerabilities;
  const suppressed: string[] = [];
  const matched = new Set<string>();
  const sameSet = (a: string[] = [], b: string[] = []) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  const sev = (label: unknown, where: string): number => {
    if (isSeverity(label)) return rank(label);
    errors.push(`${where}: unknown severity ${JSON.stringify(label)} — treated as critical`);
    return rank("critical");
  };

  // Shape: every entry names itself, has a non-empty via, and every via string resolves.
  for (const [name, v] of Object.entries(vulns)) {
    if (!v || typeof v !== "object" || !Array.isArray(v.via) || v.via.length === 0) { errors.push(`${name}: audit entry has no via — unexpected report shape`); continue; }
    if (v.name !== name) errors.push(`${name}: audit entry names itself ${JSON.stringify(v.name)}`);
    for (const x of v.via) {
      if (typeof x === "string") { if (!(x in vulns)) errors.push(`${name}: via ${JSON.stringify(x)} is not in the report`); }
      else if (!x || typeof x !== "object") errors.push(`${name}: via entry is neither a package name nor an advisory`);
    }
  }
  const viaNames = (v: AuditVulnerability | undefined) => (Array.isArray(v?.via) ? v!.via : []).filter((x): x is string => typeof x === "string");
  const viaAdvisories = (v: AuditVulnerability | undefined) => (Array.isArray(v?.via) ? v!.via : []).filter((x): x is AuditAdvisory => !!x && typeof x === "object");

  const liveMemo = new Map<string, { live: AuditAdvisory[]; suppressedHere: number }>();
  const classify = (name: string) => {
    if (liveMemo.has(name)) return liveMemo.get(name)!;
    const v = vulns[name];
    let suppressedHere = 0;
    const live = viaAdvisories(v).filter((a) => {
      const g = ghsaOf(a);
      const exc = exceptions.find((e) => e.ghsa === g && e.package === v.name);
      if (!exc) return true;
      if (a.range !== exc.advisoryRange) { errors.push(`${exc.id}: advisory range is now ${a.range}, record says ${exc.advisoryRange} — re-review`); return true; }
      if (a.severity !== exc.advisorySeverity) { errors.push(`${exc.id}: advisory severity is now ${JSON.stringify(a.severity)}, record says ${exc.advisorySeverity} — re-review`); return true; }
      if (!sameSet(v.nodes, exc.auditNodes)) { errors.push(`${exc.id}: ${v.name} found at ${JSON.stringify(v.nodes)}, record says ${JSON.stringify(exc.auditNodes)}`); return true; }
      matched.add(exc.id);
      suppressedHere++;
      suppressed.push(`${g} on ${v.name} (${exc.path.join(" > ")}) — ${exc.id}, expires ${exc.expiresOn}`);
      return false;
    });
    const r = { live, suppressedHere };
    liveMemo.set(name, r);
    return r;
  };

  const touchesException = (name: string, seen: Set<string> = new Set()): boolean => {
    if (seen.has(name) || !vulns[name]) return false;
    seen.add(name);
    return classify(name).suppressedHere > 0 || viaNames(vulns[name]).some((d) => touchesException(d, seen));
  };

  const memo = new Map<string, number>();
  const residual = (name: string, seen: Set<string>): number => {
    if (memo.has(name)) return memo.get(name)!;
    const v = vulns[name];
    if (!v) return rank("critical");                         // dangling: already an error above
    if (seen.has(name)) return sev(v.severity, name);        // cyclic: keep npm's own verdict
    seen.add(name);
    let r = -1;
    for (const a of classify(name).live) r = Math.max(r, sev(a.severity, `${name} advisory ${ghsaOf(a) ?? a.source}`));
    for (const dep of viaNames(v)) r = Math.max(r, residual(dep, seen));
    const npmVerdict = sev(v.severity, name);
    if (!touchesException(name)) r = Math.max(r, npmVerdict);
    memo.set(name, r);
    return r;
  };

  const blocking: Finding[] = [];
  let explained = 0;
  let npmHighEntries = 0;
  for (const name of Object.keys(vulns).sort()) {
    const v = vulns[name];
    const r = residual(name, new Set());
    const npmHigh = sev(v?.severity, name) >= rank(GATE_LEVEL);
    if (npmHigh) npmHighEntries++;
    if (r >= rank(GATE_LEVEL)) {
      blocking.push({
        package: name, severity: SEVERITY_ORDER[r],
        advisories: classify(name).live.map((a) => `${ghsaOf(a) ?? a.source} (${a.severity})`),
        via: viaNames(v),
      });
    } else if (npmHigh) {
      explained++;   // npm says HIGH+, the residual is lower: only an exception in its subtree can do that
    }
  }

  // Cross-check npm's own totals: every HIGH/CRITICAL npm counted must be either blocking or explained by an exception.
  const meta = report.metadata?.vulnerabilities;
  if (!meta || typeof meta.high !== "number" || typeof meta.critical !== "number") {
    errors.push("npm audit metadata.vulnerabilities (high/critical totals) is missing — cannot cross-check");
  } else {
    const npmTotal = meta.high + meta.critical;
    if (npmHighEntries !== npmTotal) errors.push(`npm counts ${npmTotal} HIGH+CRITICAL, the entries carry ${npmHighEntries} — report shape mismatch`);
    if (blocking.length + explained < npmTotal) errors.push(`classified ${blocking.length} blocking + ${explained} excepted < npm's ${npmTotal} HIGH+CRITICAL`);
  }

  for (const e of exceptions) {
    if (!matched.has(e.id)) errors.push(`${e.id}: no longer matches any audit finding — the exception is stale; remove it from security/audit-exceptions.json`);
  }
  return { blocking, suppressed: [...new Set(suppressed)], errors: [...new Set(errors)] };
}

// ── the usage assumption ─────────────────────────────────────────────────────

/** What the justification rules out: any direct unzipper use, and exceljs's streaming reader (its only unzipper consumer). */
export const FORBIDDEN_USAGE: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "imports unzipper", re: /\bfrom\s*["']unzipper(?:\/[^"']*)?["']|\bimport\s*["']unzipper(?:\/[^"']*)?["']/ },
  { label: "requires unzipper", re: /\brequire\s*\(\s*["'`]unzipper(?:\/[^"'`]*)?["'`]\s*\)/ },
  { label: "dynamically imports unzipper", re: /\bimport\s*\(\s*["'`]unzipper(?:\/[^"'`]*)?["'`]\s*\)/ },
  { label: "uses exceljs WorkbookReader (streaming reader → unzipper)", re: /\bWorkbookReader\b/ },
  { label: "uses exceljs stream.xlsx (streaming reader → unzipper)", re: /\bstream\s*(?:\.\s*xlsx\b|\[\s*["'`]xlsx["'`]\s*\])/ },
  { label: "imports exceljs internals (lib/stream)", re: /["'`]exceljs\/(?:lib|dist)\// },
  { label: "names the unzipper module in a string literal (alias require / createRequire)", re: /["'`]unzipper(?:\/[^"'`]*)?["'`]/ },
];

/**
 * The guard's own files name the patterns as data (and the runtime probe must
 * require unzipper to wrap it); they are the only built-in exemption. Anything
 * else needs an entry in the exception's reviewed `usageAllowlist`.
 */
export const GUARD_FILES: readonly string[] = [
  "scripts/lib/dependency-gate.ts",
  "scripts/dependency-gate.ts",
  "scripts/dependency-gate.test.ts",
  "scripts/dependency-gate-usage.test.ts",
];

export function scanUsage(files: Array<{ path: string; text: string }>, allowlist: readonly string[]): string[] {
  const exempt = new Set([...GUARD_FILES, ...allowlist]);
  const hits: string[] = [];
  for (const f of files) {
    if (exempt.has(f.path)) continue;
    for (const { label, re } of FORBIDDEN_USAGE) {
      if (re.test(f.text)) hits.push(`${f.path}: ${label}`);
    }
  }
  return hits;
}

// ── weekly reassessment (registry facts injected) ────────────────────────────

export const cmpVersion = (a: string, b: string): number => {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
};
const stable = (v: string) => SEMVER_RE.test(v);

/** Lowest version a simple range admits (^x, ~x, >=x, x); null when the shape is not understood. */
export function rangeFloor(range: string): string | null {
  const m = range.trim().match(/^(?:\^|~|>=|=)?\s*v?(\d+\.\d+\.\d+)$/);
  return m ? m[1] : null;
}

export interface RegistryFacts {
  parentVersions: string[];
  parentDeps: Record<string, Record<string, string> | undefined>;
  packageVersions: string[];
  /** For a candidate package version: does it require a module it does not declare and the app cannot bundle (the 0.12.x @aws-sdk/client-s3 break)? */
  unbundlable: Record<string, boolean>;
}

export interface Reassessment { lines: string[]; patchedCompatiblePath: boolean }

export function reassess(e: AuditException, facts: RegistryFacts): Reassessment {
  const lines: string[] = [];
  let patchedCompatiblePath = false;
  const newerParents = facts.parentVersions.filter((v) => stable(v) && cmpVersion(v, e.parent.installedVersion) > 0).sort(cmpVersion);
  if (newerParents.length === 0) {
    lines.push(`- ${e.parent.package}: no stable release newer than ${e.parent.installedVersion}.`);
  } else {
    const latest = newerParents[newerParents.length - 1];
    const range = facts.parentDeps[latest]?.[e.package];
    const floor = range === undefined ? null : rangeFloor(range);
    const fixed = range === undefined || (floor !== null && cmpVersion(floor, e.patchedIn) >= 0);
    if (fixed) {
      patchedCompatiblePath = true;
      lines.push(`- **${e.parent.package} ${latest}** ${range === undefined ? `no longer depends on ${e.package}` : `requires ${e.package}@${range} (≥ ${e.patchedIn})`} — **patched upgrade path available: upgrade and remove ${e.id}.**`);
    } else if (floor === null) {
      patchedCompatiblePath = true;
      lines.push(`- **${e.parent.package} ${latest}** requires ${e.package}@${range} — range not understood; **review manually.**`);
    } else {
      lines.push(`- ${e.parent.package} ${latest} still requires ${e.package}@${range} (below ${e.patchedIn}).`);
    }
  }
  const patched = facts.packageVersions.filter((v) => stable(v) && cmpVersion(v, e.patchedIn) >= 0).sort(cmpVersion);
  if (patched.length === 0) {
    lines.push(`- ${e.package}: no patched release (≥ ${e.patchedIn}) published.`);
  } else {
    const latest = patched[patched.length - 1];
    if (facts.unbundlable[latest] === false) {
      patchedCompatiblePath = true;
      lines.push(`- **${e.package} ${latest}** is patched and has no unbundlable require — **an npm override is worth testing (next build + .xlsx import smoke) and would retire ${e.id}.**`);
    } else {
      lines.push(`- ${e.package} ${latest} is patched but ${facts.unbundlable[latest] ? "still requires an undeclared module the app cannot bundle (@aws-sdk/client-s3)" : "could not be inspected"} — override not compatible as-is.`);
    }
  }
  return { lines, patchedCompatiblePath };
}
