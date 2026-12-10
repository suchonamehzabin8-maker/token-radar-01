// Token Radar entry point (Node 22+, standard library only, no network).
//
//   node main.ts                                   bare run: input and output resolve below
//   node main.ts --input <snapshot.json|dir>       explicit snapshot
//   MAKEFUN_INPUT_DIR=... MAKEFUN_OUTPUT_DIR=... node main.ts
//
// Input resolution, in order: the --input flag; $MAKEFUN_INPUT_DIR/snapshot.json; a single
// .json file inside $MAKEFUN_INPUT_DIR; /input/snapshot.json (the grader's mount);
// input/snapshot.json beside this file. The program never fails merely because --input is
// absent. Output resolution: the --output flag; $MAKEFUN_OUTPUT_DIR; /output when that
// directory exists (the grader's bind mount); otherwise out/ beside this file.
//
// The output directory is emptied child by child, never removed itself: a bind-mounted
// /output refuses rmdir with EBUSY, but its children can always be deleted.
//
// Outputs: board.json (the ranked board), data.js (window.RADAR for the dashboard), copies of
// dashboard/ and screenshots/, and dossier.json written last with buildDossier from
// vendor/makefun-board.ts, exactly as the scorer rebuilds it.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_VERSION, boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

const TEXT_MAX_BYTES = 65_536;
const DOSSIER_MAX_BYTES = 1_572_864; // 1.5 MiB
const SCREENSHOT_MAX_BYTES = 524_288; // 512 KiB
const DASHBOARD_MAX_BYTES = 4_194_304; // 4 MiB

function fail(message: string): never {
  process.stderr.write(`token radar: ${message}\n`);
  process.exit(1);
}

/** --name <value> or --name=<value> out of the arguments, or undefined. */
function argValue(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? undefined : withEquals.slice(name.length + 3);
}

/** The snapshot file to read, following the resolution order in the header. */
function resolveInput(): string {
  const flag = argValue('input');
  if (flag !== undefined) {
    const file = flag.endsWith('.json') ? flag : join(flag, 'snapshot.json');
    if (!existsSync(file)) fail(`no snapshot at ${file} (from --input)`);
    return file;
  }
  const envDir = process.env.MAKEFUN_INPUT_DIR;
  if (envDir !== undefined && envDir !== '') {
    const named = join(envDir, 'snapshot.json');
    if (existsSync(named)) return named;
    if (existsSync(envDir)) {
      const jsons = readdirSync(envDir).filter((n) => n.endsWith('.json') && statSync(join(envDir, n)).isFile());
      if (jsons.length === 1) return join(envDir, jsons[0]!);
      if (jsons.length > 1) fail(`MAKEFUN_INPUT_DIR holds ${jsons.length} .json files and no snapshot.json; pass --input to choose one`);
    }
    fail(`no snapshot.json in MAKEFUN_INPUT_DIR (${envDir})`);
  }
  if (existsSync('/input/snapshot.json')) return '/input/snapshot.json';
  const beside = join(here, 'input', 'snapshot.json');
  if (existsSync(beside)) return beside;
  fail('no snapshot found: pass --input, set MAKEFUN_INPUT_DIR, or place input/snapshot.json beside main.ts');
}

/** The output directory to write, following the resolution order in the header. */
function resolveOutput(): string {
  const flag = argValue('output');
  if (flag !== undefined) return flag;
  const env = process.env.MAKEFUN_OUTPUT_DIR;
  if (env !== undefined && env !== '') return env;
  if (existsSync('/output')) return '/output';
  return join(here, 'out');
}

/** Empty a directory child by child so a bind-mounted output directory survives. */
function emptyDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(dir)) {
    rmSync(join(dir, name), { recursive: true, force: true });
  }
}

/** Copy one directory's regular files into `to`, skipping dotfiles; returns the names copied. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

/** Total bytes of a directory's regular files, for the dashboard size check. */
function dirBytes(dir: string): number {
  let total = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isFile()) total += statSync(path).size;
  }
  return total;
}

// ---------------------------------------------------------------- run

const inputFile = resolveInput();
const out = resolveOutput();

let snapshot;
try {
  snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
} catch (err) {
  fail(`cannot read the snapshot at ${inputFile}: ${err instanceof Error ? err.message : String(err)}`);
}

const { board, radar } = buildRadar(snapshot);

// Self-checks before anything is written: a board the gate refuses must never reach /output.
const issue = boardIssue(board, snapshot);
if (issue !== null) fail(`the model wrote a board the gate refuses: ${issue}`);

const shotsDir = join(here, 'screenshots');
if (!existsSync(shotsDir)) fail('screenshots/ is missing: hand in 3 images (board, detail, filtered)');
const shotNames = readdirSync(shotsDir).filter((n) => !n.startsWith('.') && statSync(join(shotsDir, n)).isFile()).sort();
if (shotNames.length < 3 || shotNames.length > 4) fail(`screenshots/ holds ${shotNames.length} files: hand in 3 or 4`);
for (const name of shotNames) {
  const size = statSync(join(shotsDir, name)).size;
  if (size > SCREENSHOT_MAX_BYTES) fail(`screenshots/${name} is ${size} bytes, over the 512 KiB cap`);
}

const dashboardDir = join(here, 'dashboard');
if (!existsSync(dashboardDir)) fail('dashboard/ is missing');
const dashboardBytes = dirBytes(dashboardDir);
if (dashboardBytes > DASHBOARD_MAX_BYTES) fail(`dashboard/ is ${dashboardBytes} bytes, over the 4 MiB cap`);

// Write: empty the output child by child, then board, data, dashboard, screenshots, dossier.
emptyDir(out);
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));
copyFiles(dashboardDir, join(out, 'dashboard'));
copyFiles(shotsDir, join(out, 'screenshots'));

let dossier: Uint8Array;
try {
  dossier = buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES });
} catch (err) {
  fail(`buildDossier refused the output: ${err instanceof Error ? err.message : String(err)}`);
}
if (dossier.length > DOSSIER_MAX_BYTES) fail(`the dossier is ${dossier.length} bytes, over the 1.5 MiB cap`);
writeFileSync(join(out, 'dossier.json'), dossier);

// Console summary: the facts a reader needs to judge the run at a glance.
const v = radar.validation;
const top = board[0]!;
const watchCovered = snapshot.watchlist.filter((s) => board.some((r) => r.slug === s)).length;
process.stdout.write(
  `token radar: model ${MODEL_VERSION}, snapshot ${snapshot.as_of} (${snapshot.protocols.length} protocols scanned)\n` +
    `token radar: board ${board.length} rows, rank 1 ${top.name} (${top.slug}) at $${top.implied_value_usd.toLocaleString('en-US')}\n` +
    `token radar: watchlist covered ${watchCovered}/${snapshot.watchlist.length}, calibration set ${radar.calibration_n} live-token protocols\n` +
    `token radar: validation 5-fold CV median |log10| ${v.model.median_abs_log10} (typical miss ${v.model.typical_miss}x, within 2x ${v.model.within_2x_pct}%, within 3x ${v.model.within_3x_pct}%); baseline ${v.baseline.median_abs_log10}; in-sample ${v.in_sample.median_abs_log10}\n` +
    `token radar: wrote board.json, data.js, dashboard/ (${dashboardBytes} bytes), screenshots/ (${shotNames.length} images), dossier.json (${dossier.length} bytes) to ${out}\n`,
);
