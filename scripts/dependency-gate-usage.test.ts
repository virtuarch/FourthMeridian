/**
 * scripts/dependency-gate-usage.test.ts
 *
 * The usage assumption behind the GHSA-2756-j7rr-9464 exception
 * (security/audit-exceptions.json): unzipper's vulnerable extraction APIs are
 * unreachable because Fourth Meridian never imports unzipper and never uses
 * exceljs's streaming reader — its only unzipper consumer.
 *
 *   1. STATIC — the real source tree contains none of the forbidden shapes
 *      (scripts/lib/dependency-gate.ts FORBIDDEN_USAGE) outside the guard's own
 *      files and the record's reviewed usageAllowlist (currently empty). The gate
 *      (npm run deps:gate) runs the same scan and fails closed on a hit.
 *   2. RUNTIME — every unzipper export (and Open.*) is wrapped with a call
 *      counter; parseExcelFile() — the application's only exceljs entry point —
 *      parses an .xlsx fixture with ZERO unzipper calls. A positive control
 *      drives exceljs's streaming reader through the same wrappers and must
 *      record calls, so a probe that silently sees nothing cannot pass.
 *
 * No DB, no network. Auto-discovered by scripts/run-tests.ts.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { scanUsage } from "./lib/dependency-gate";

const ROOT = process.cwd();
const req = createRequire(path.join(ROOT, "package.json"));

// ── 1. static ────────────────────────────────────────────────────────────────

const SCAN_DIRS = ["app", "lib", "components", "jobs", "scripts", "prisma", "context", "types", "site"];
const SKIP = new Set(["node_modules", ".next", ".git", "tmp", "backups", "_v26pre_bundle"]);

function sources(): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.(?:[cm]?[jt]sx?)$/.test(e.name)) out.push({ path: path.relative(ROOT, full).split(path.sep).join("/"), text: readFileSync(full, "utf8") });
    }
  };
  for (const d of SCAN_DIRS) if (existsSync(path.join(ROOT, d))) walk(path.join(ROOT, d));
  for (const f of readdirSync(ROOT)) if (/\.(?:[cm]?[jt]sx?)$/.test(f) && statSync(path.join(ROOT, f)).isFile()) out.push({ path: f, text: readFileSync(path.join(ROOT, f), "utf8") });
  return out;
}

test("STATIC: no source file imports unzipper or uses exceljs's streaming reader", () => {
  const record = JSON.parse(readFileSync(path.join(ROOT, "security/audit-exceptions.json"), "utf8")) as { exceptions: Array<{ usageAllowlist: string[] }> };
  const files = sources();
  assert.ok(files.some((f) => f.path === "lib/imports/excel.ts"), "the scan reaches the exceljs call site");
  assert.deepEqual(scanUsage(files, record.exceptions[0].usageAllowlist), []);
});

// ── 2. runtime ───────────────────────────────────────────────────────────────

const calls: string[] = [];

function wrapExports(obj: Record<string, unknown>, prefix: string) {
  for (const key of Object.keys(obj)) {
    const v = obj[key];
    if (typeof v === "function") {
      const orig = v as (...a: unknown[]) => unknown;
      const wrapped = function (this: unknown, ...args: unknown[]) {
        calls.push(`${prefix}${key}`);
        return new.target ? Reflect.construct(orig, args, new.target) : orig.apply(this, args);
      };
      Object.assign(wrapped, orig);
      wrapped.prototype = orig.prototype;
      obj[key] = wrapped;
    } else if (v && typeof v === "object" && !prefix) {
      wrapExports(v as Record<string, unknown>, `${key}.`);
    }
  }
}

// Wrap BEFORE exceljs loads: exceljs holds the same cached module object and
// looks its members up at call time (`unzip.Parse(...)`).
const unzipper = req("unzipper") as Record<string, unknown>;
wrapExports(unzipper, "");

async function fixture(): Promise<Buffer> {
  const ExcelJS = req("exceljs") as typeof import("exceljs");
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Sheet1");
  ws.addRow(["Date", "Description", "Amount"]);
  ws.addRow([new Date(Date.UTC(2026, 2, 8)), "Coffee", -4.5]);
  ws.addRow(["2026-03-09", "Payroll", 2500]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test("RUNTIME: the probe wraps unzipper's extraction and parse entry points", () => {
  for (const k of ["Parse", "ParseOne", "Extract"]) assert.equal(typeof unzipper[k], "function", k);
  assert.equal(typeof (unzipper.Open as Record<string, unknown>).buffer, "function");
});

test("RUNTIME: parseExcelFile() parses an .xlsx with ZERO unzipper calls", async () => {
  const buf = await fixture();
  calls.length = 0;
  const { parseExcelFile } = await import("../lib/imports/excel");
  const parsed = await parseExcelFile(buf, "creditPositive");
  assert.ok("rows" in parsed, JSON.stringify(parsed).slice(0, 200));
  assert.equal((parsed as { rows: unknown[] }).rows.length, 2);
  assert.deepEqual(calls, [], "the import path must never reach unzipper");
});

test("RUNTIME positive control: exceljs's streaming reader DOES reach unzipper through the probe", async () => {
  // Asserts only what the control is for: the probe SEES exceljs's unzipper
  // use (Parse) and that it is never an extraction (Extract / Open.*). The
  // reader's own outcome is deliberately ignored: exceljs 4.4.0 + unzipper
  // 0.10 race when xl/workbook.xml follows the sheets in the zip (as exceljs
  // writes it) and can throw "reading 'sheets'" — that is exceljs's bug, not
  // the probe's, and must not make this test flaky.
  const ExcelJS = req("exceljs") as typeof import("exceljs");
  const buf = await fixture();
  calls.length = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the streaming reader's typings are incomplete
  const Reader = (ExcelJS as any).stream.xlsx.WorkbookReader;
  try {
    for await (const sheet of new Reader(Readable.from(buf), {})) for await (const _row of sheet) void _row;
  } catch {
    // tolerated — see above
  }
  assert.ok(calls.includes("Parse"), `expected unzipper.Parse via the streaming reader, saw ${JSON.stringify(calls)}`);
  assert.ok(!calls.includes("Extract") && !calls.some((c) => c.startsWith("Open.")), "even the streaming reader never extracts to disk");
});
