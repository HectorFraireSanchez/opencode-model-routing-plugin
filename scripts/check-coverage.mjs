#!/usr/bin/env node
// Runs the Node suite, parses built-in V8 coverage, and enforces both the recorded
// project baseline and changed executable lines.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';

const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
process.chdir(top);

const BASELINE = Object.freeze({ line: 95.18, branch: 78.17, function: 85.15 });
const TOLERANCE = 0.5;

const ignored = fs.existsSync('.constraintsignore')
  ? fs.readFileSync('.constraintsignore', 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  : [];
const isIgnored = (file) => ignored.some((pattern) =>
  file === pattern || file.startsWith(`${pattern.replace(/[\\/]$/, '')}/`));

const result = spawnSync(process.execPath, ['--test', '--experimental-test-coverage'], {
  cwd: 'adaptive-routing',
  encoding: 'utf8',
});
if (result.status !== 0) {
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  console.error('coverage: test suite failed');
  process.exit(1);
}

const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
const rows = [];
for (const rawLine of output.split(/\r?\n/)) {
  const line = rawLine.replace(/^\S*\s+/, '').trim();
  const parts = line.split('|').map((part) => part.trim());
  if (parts.length < 5) continue;
  const [file, linePct, branchPct, fnPct, ...uncoveredParts] = parts;
  if (!/^\d+(?:\.\d+)?$/.test(linePct) || !/^\d+(?:\.\d+)?$/.test(branchPct) || !/^\d+(?:\.\d+)?$/.test(fnPct)) continue;
  rows.push([file, Number(linePct), Number(branchPct), Number(fnPct), uncoveredParts.join('|')]);
}
if (rows.length === 0) {
  console.error('coverage: could not parse Node coverage summary');
  console.error(output.slice(-4000));
  process.exit(2);
}

const files = {};
let all = null;
for (const [file, line, branch, fn, uncovered] of rows) {
  const metrics = { line, branch, function: fn, uncovered: parseRanges(uncovered) };
  if (file === 'all files') all = metrics;
  else files[`adaptive-routing/${file}`] = metrics;
}
if (!all) {
  console.error('coverage: no all-files summary');
  process.exit(2);
}

const failed = [];
for (const metric of ['line', 'branch', 'function']) {
  if (all[metric] < BASELINE[metric] - TOLERANCE) {
    failed.push(`${metric} coverage ${all[metric].toFixed(2)}% is below recorded baseline ${(BASELINE[metric] - TOLERANCE).toFixed(2)}%`);
  }
}

const base = process.env.CHECK_BASE || 'HEAD';
const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
const changedLines = [];
const addDiff = (diff) => {
  let file = '';
  let line = 0;
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('+++ b/')) {
      file = raw.slice(6);
    } else if (raw.startsWith('@@')) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
      if (match) line = Number(match[1]);
    } else if (raw.startsWith('+')) {
      changedLines.push({ file, line: line++, text: raw.slice(1) });
    } else if (raw.startsWith(' ')) {
      line += 1;
    }
  }
};
addDiff(execFileSync('git', ['diff', '--unified=0', base, '--', 'adaptive-routing'], { encoding: 'utf8', maxBuffer: 32_000_000 }));
const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', 'adaptive-routing'], { encoding: 'utf8' })
  .split(/\r?\n/).filter(Boolean);
for (const file of untracked) {
  const diff = spawnSync('git', ['diff', '--no-index', '--unified=0', nullDevice, file], { encoding: 'utf8', maxBuffer: 32_000_000 });
  addDiff(diff.stdout ?? '');
}

for (const change of changedLines) {
  if (isIgnored(change.file) || !change.file.startsWith('adaptive-routing/') || !change.file.endsWith('.mjs')) continue;
  if (/\.test\.mjs$/.test(change.file)) continue;
  const trimmed = change.text.trim();
  if (!trimmed) continue;
  if (/^(?:\/\/|\/\*|\*)/.test(trimmed)) continue;
  if (/^(?:import|export)\b/.test(trimmed)) continue;
  if (/^[{}()\[\],;|]+$/.test(trimmed)) continue;
  if (!files[change.file]) {
    failed.push(`changed line has no coverage report entry: ${change.file}:${change.line}`);
    continue;
  }
  if (files[change.file].uncovered?.includes(change.line)) {
    failed.push(`changed uncovered line ${change.file}:${change.line}`);
  }
}

console.log(`coverage: all files line=${all.line.toFixed(2)}% branch=${all.branch.toFixed(2)}% function=${all.function.toFixed(2)}%`);
if (failed.length) {
  console.error('coverage: failed');
  for (const failure of failed) console.error(`  ${failure}`);
  process.exit(1);
}
console.log(`coverage: clean (${changedLines.filter((c) => c.file.startsWith('adaptive-routing/') && !isIgnored(c.file) && c.text.trim()).length} tracked changed lines)`);

function parseRanges(value) {
  const out = [];
  for (const token of value.trim().split(/\s+/).filter(Boolean)) {
    const [from, to = from] = token.split('-').map(Number);
    for (let line = from; Number.isFinite(line) && line <= to; line++) out.push(line);
  }
  return out;
}
