import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (process.argv.length !== 2) {
  console.error('Usage: node make-disposable-sample.mts (creates a new disposable temporary repository)');
  process.exit(2);
}

const repo = mkdtempSync(join(realpathSync(tmpdir()), 'driftguard-disposable-sample-'));
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'user.name=DriftGuard Sample',
  '-c', 'user.email=sample@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, env });
const write = (name: string, text: string) => writeFileSync(join(repo, name), text);
const manifest = (scripts: Record<string, string>) => write('package.json', `${JSON.stringify({
  name: 'driftguard-disposable-sample', private: true, scripts,
}, null, 2)}\n`);
const body = 'node --test sum.test.mjs';

git('init', '--quiet', '--template=', '--object-format=sha1');
write('AGENTS.md', '# Disposable DriftGuard sample — not a production repository\n\nRun `npm run test:unit` before submitting changes.\nRun `npm run lint` before opening a PR.\n');
write('sum.mjs', 'export const sum = (a, b) => a + b;\n');
write('sum.test.mjs', "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { sum } from './sum.mjs';\ntest('adds two numbers', () => assert.equal(sum(2, 3), 5));\n");
manifest({ 'test:unit': body, lint: 'node --check sum.mjs && node --check sum.test.mjs' });
git('add', '--', 'AGENTS.md', 'package.json', 'sum.mjs', 'sum.test.mjs');
git('commit', '-qm', 'Add disposable sample scripts and instructions');
manifest({ 'test:fast': body, 'lint:source': 'node --check sum.mjs', 'lint:tests': 'node --check sum.test.mjs' });
git('commit', '-qm', 'Rename unit tests and split lint', '--', 'package.json');
console.log(repo);
