import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditNpmScripts } from './audit.mts';

test('reports missing references in occurrence order with one-based CRLF line numbers', () => {
  const instructions = 'npm run build\r\n\r\nnpm run old npm run stale\r\nnpm run old';
  assert.deepEqual(auditNpmScripts(instructions, { scripts: { build: '' } }), [
    { line: 3, script: 'old' },
    { line: 3, script: 'stale' },
    { line: 4, script: 'old' },
  ]);
});

test('recognizes quoted names and Markdown code spans and fences', () => {
  const instructions = [
    'Try `npm run \'lint:js_2.0\'` or ``npm run "test-unit"``.',
    '```sh',
    'npm run deploy',
    '```',
  ].join('\n');
  assert.deepEqual(auditNpmScripts(instructions, {}), [
    { line: 1, script: 'lint:js_2.0' },
    { line: 1, script: 'test-unit' },
    { line: 3, script: 'deploy' },
  ]);
});

test('ignores dynamic, compound, option and non-run tokens', () => {
  const instructions = [
    'npm run $TASK', 'npm run "${TASK}"', 'npm run build-$TASK',
    'npm run $(task)', 'npm run foo`bar`', 'npm run foo"bar"', 'npm run "two words"',
    'npm run --silent', "npm run '-x'", 'npm run-script stale',
    'notnpm run stale', 'npm run foo/bar',
  ].join('\n');
  assert.deepEqual(auditNpmScripts(instructions, {}), []);
});

test('only own string-valued scripts satisfy references', () => {
  const scripts = Object.assign(Object.create({ inherited: 'ignored' }), { numeric: 42 });
  assert.deepEqual(auditNpmScripts('npm run inherited\nnpm run numeric', { scripts }), [
    { line: 1, script: 'inherited' },
    { line: 2, script: 'numeric' },
  ]);
});

test('rejects invalid manifest and scripts shapes', () => {
  for (const manifest of [null, undefined, [], 'manifest', 0]) {
    assert.throws(() => auditNpmScripts('', manifest), /Manifest must be an object/);
  }
  for (const scripts of [null, undefined, [], 'build', 0]) {
    assert.throws(() => auditNpmScripts('', { scripts }), /Manifest scripts must be an object/);
  }
});
