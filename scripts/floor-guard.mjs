#!/usr/bin/env node
// Diff-scoped enforcement of the repo quality floor.
// Usage: node floor-guard.mjs [--base <ref>] (default: HEAD)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const base = (() => {
  const i = process.argv.indexOf('--base');
  if (i > -1) return process.argv[i + 1];
  return process.env.CHECK_BASE || 'HEAD';
})();

const git = (args, { diffExit = false } = {}) => {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    return diffExit && error.status === 1 && typeof error.stdout === 'string' ? error.stdout : null;
  }
};

const bail = (message) => {
  console.error(`floor-guard: ${message}`);
  process.exit(2);
};

const top = git(['rev-parse', '--show-toplevel'])?.trim();
if (!top) bail('not inside a git work tree');
process.chdir(top);

const resolvedBase = git(['rev-parse', base])?.trim();
if (!resolvedBase) bail(`cannot resolve ${base}`);

const tracked = git(['diff', '--unified=0', resolvedBase, '--']);
if (tracked === null) bail(`could not diff against ${resolvedBase}`);
const untrackedFiles = git(['ls-files', '--others', '--exclude-standard']);
if (untrackedFiles === null) bail('could not list untracked files');
const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
const untracked = untrackedFiles.split('\n').filter(Boolean).map((file) => {
  const diff = git(['diff', '--no-index', '--unified=0', nullDevice, file], { diffExit: true });
  if (diff === null) bail(`could not diff untracked file ${file}`);
  return diff;
}).join('\n');
const diff = `${tracked}\n${untracked}`;

const ignored = fs.existsSync('.constraintsignore')
  ? fs.readFileSync('.constraintsignore', 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  : [];
const isIgnored = (file) => ignored.some((pattern) =>
  file === pattern || file.startsWith(`${pattern.replace(/[\\/]$/, '')}/`));

const added = [];
const removed = [];
const deleted = [];
const pathOf = (value) => value.replace(/^[ab]\//, '').replace(/\t$/, '');
let file = '';
let oldFile = '';
let inHeader = false;
let oldLine = 0;
let newLine = 0;
for (const line of diff.split('\n')) {
  if (line.startsWith('diff ')) inHeader = true;
  else if (line.startsWith('@@')) {
    inHeader = false;
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) {
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
    }
  } else if (inHeader) {
    if (line.startsWith('--- ')) oldFile = pathOf(line.slice(4));
    else if (line.startsWith('+++ ')) {
      const newFile = pathOf(line.slice(4));
      file = newFile === '/dev/null' ? oldFile : newFile;
      if (newFile === '/dev/null') deleted.push(file);
    }
  } else if (line.startsWith('+')) {
    if (!isIgnored(file)) added.push({ file, line: newLine++, text: line.slice(1) });
  } else if (line.startsWith('-')) {
    if (!isIgnored(file)) removed.push({ file, oldPath: oldFile, line: oldLine++, text: line.slice(1) });
  } else if (line.startsWith(' ')) {
    oldLine += 1;
    newLine += 1;
  }
}

const findings = [];
const flag = (rule, where) => findings.push({ rule, where });
const at = (change) => `${change.file}:${change.line}`;
const atBase = (change) => `${change.oldPath}:${change.line} (removed)`;
const isTest = (file) => /\.(test|spec)\.m?js$/.test(file);
const isConstraints = (file) => /CONSTRAINTS\.md$/.test(file);

const SUPPRESSIONS = /@ts-ignore|@ts-nocheck|eslint-disable|biome-ignore|# *noqa|# *type: *ignore|istanbul ignore|nosemgrep|gitleaks:allow|Stryker disable/;
const STUBS = /throw new (Error|NotImplemented).*[Nn]ot implemented|catch\s*\(\w*\)\s*\{\s*\}|catch\s*\{\s*\}|\bTODO\b/;
const SKIPS = /\.(skip|todo)\b|\bxit\(|\bxdescribe\(|@pytest\.mark\.skip|t\.Skip\(/;

for (const change of added) {
  if (SUPPRESSIONS.test(change.text)) flag('silenced-checker', at(change));
  if (STUBS.test(change.text)) flag('unfinished-work', at(change));
  if (SKIPS.test(change.text)) flag('test-made-easier', at(change));
  if (isConstraints(change.file) && /^\| *(W|E)\d+ *\|/.test(change.text)) flag('new-exception', at(change));
}

for (const file of deleted) if (isTest(file)) flag('test-deleted', `${file} (file deleted)`);
const addedAssertions = new Set(added
  .filter((change) => isTest(change.file) && /\b(expect|assert|should)\b/.test(change.text))
  .map((change) => `${change.file}:${change.line}`));
for (const change of removed) {
  if (isTest(change.file) && !deleted.includes(change.file) && /\b(expect|assert|should)\b/.test(change.text) &&
      !addedAssertions.has(`${change.file}:${change.line}`)) {
    flag('assertion-removed', atBase(change));
  }
}

const ruleKey = (text) => {
  const trimmed = text.trim();
  if (trimmed.startsWith('|')) return trimmed.split('|').map((cell) => cell.trim()).filter(Boolean)[0] ?? '';
  if (/^[-*] /.test(trimmed)) return trimmed.slice(2).split(':')[0].trim();
  return null;
};
const isException = (text) => /^\| *(W|E)\d+ *\|/.test(text.trim());
const MIN_BEFORE = /(>=|>|≥|at least|minimum|\bmin\b|no less than|not fall|not drop)\s*$/;
const MAX_BEFORE = /(<=|<|≤|at most|maximum|\bmax\b|no more than|under|below|not grow|not exceed)\s*$/;
const MIN_AFTER = /^\s*\S*\s*(?:\|\s*)?(or more|or higher|must not fall|must not drop)/;
const MAX_AFTER = /^\s*\S*\s*(?:\|\s*)?(or less|or lower|must not grow|must not exceed)/;
const thresholds = (text) => {
  const out = [];
  const re = /\d+(?:\.\d+)?/g;
  let match;
  while ((match = re.exec(text))) {
    const before = text.slice(Math.max(0, match.index - 24), match.index).toLowerCase();
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 40).toLowerCase();
    const dir = MIN_BEFORE.test(before) || MIN_AFTER.test(after) ? 'min'
      : MAX_BEFORE.test(before) || MAX_AFTER.test(after) ? 'max' : null;
    out.push({ n: Number(match[0]), dir });
  }
  return out;
};
const removedRules = removed.filter((change) => isConstraints(change.file) && ruleKey(change.text) !== null);
const addedRules = added.filter((change) => isConstraints(change.file) && ruleKey(change.text) !== null);
for (const removedRule of removedRules) {
  const addedRule = addedRules.find((change) => ruleKey(change.text) === ruleKey(removedRule.text));
  if (!addedRule) {
    if (!isException(removedRule.text)) flag('rule-removed', atBase(removedRule));
    continue;
  }
  const before = thresholds(removedRule.text);
  const after = thresholds(addedRule.text);
  let verdict = null;
  for (const dir of ['min', 'max', null]) {
    const was = before.filter((value) => value.dir === dir);
    const now = after.filter((value) => value.dir === dir);
    was.forEach((old, index) => {
      const current = now[index];
      if (verdict) return;
      if (!current) verdict = 'threshold-removed';
      else if (current.n === old.n) return;
      else if (dir === 'min' ? current.n < old.n : dir === 'max' ? current.n > old.n : true) {
        verdict = dir ? 'threshold-loosened' : 'threshold-changed';
      }
    });
  }
  if (verdict) flag(verdict, `${atBase(removedRule)} -> ${at(addedRule)}`);
}

if (findings.length === 0) {
  console.log('floor-guard: clean');
  process.exit(0);
}
console.error(`floor-guard: ${findings.length} floor violation(s):`);
for (const finding of findings) console.error(`  [${finding.rule}] ${finding.where}`);
console.error('\nEach is a move that lowers the bar. Fix the code, or route it through a tracked exception.');
process.exit(1);
