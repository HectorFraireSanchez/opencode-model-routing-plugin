#!/usr/bin/env node
// Secret scanner. Prefers gitleaks when installed; otherwise runs a conservative,
// redacted fallback. Findings report rule + file:line only, never the secret value.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
process.chdir(top);

const ignored = fs.existsSync('.constraintsignore')
  ? fs.readFileSync('.constraintsignore', 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  : [];
const isIgnored = (file) => ignored.some((pattern) =>
  file === pattern || file.startsWith(`${pattern.replace(/[\\/]$/, '')}/`));

const hasGitleaks = spawnSync('gitleaks', ['version'], { stdio: 'ignore' }).status === 0;
if (hasGitleaks) {
  const result = spawnSync('gitleaks', ['dir', '.', '--redact', '--no-banner'], {
    stdio: 'inherit',
    env: { ...process.env, GITLEAKS_ENABLE_COMPILED_ARTIFACTS: 'false' },
  });
  process.exit(result.status ?? 1);
}

const patterns = [
  ['private-key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ['openai-api-key', /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/],
  ['anthropic-api-key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['google-api-key', /AIza[0-9A-Za-z_-]{35}/],
  ['github-token', /gh[pousr]_[A-Za-z0-9_]{36,}/],
  ['slack-token', /xox[baprs]-[A-Za-z0-9-]{20,}/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ['generic-secret', /(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|password|secret|authorization)\s*[:=]\s*['"][^'"\s]{12,}['"]/i],
];

const placeholder = /YOUR[_-]|REPLACE[_-]|EXAMPLE|PLACEHOLDER|FIXTURE|<redacted>|REDACTED|CHANGE[_-]ME/i;
const findings = [];
const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
  .split(/\r?\n/).filter(Boolean).filter((file) => !isIgnored(file));

for (const file of files) {
  let absolute;
  try { absolute = path.resolve(file); } catch { continue; }
  const stat = fs.statSync(absolute);
  if (!stat.isFile() || stat.size > 2_000_000) continue;
  let text;
  try { text = fs.readFileSync(absolute, 'utf8'); } catch { continue; }
  if (text.includes('\0')) continue;
  for (let index = 0; index < text.split(/\r?\n/).length; index++) {
    const line = text.split(/\r?\n/)[index];
    if (placeholder.test(line)) continue;
    for (const [name, pattern] of patterns) {
      if (pattern.test(line)) findings.push(`${name} ${file}:${index + 1}`);
    }
  }
}

if (findings.length) {
  console.error(`secret-scan: ${findings.length} finding(s) (values redacted):`);
  for (const finding of findings) console.error(`  ${finding}`);
  process.exit(1);
}
console.log('secret-scan: clean');
