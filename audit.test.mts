import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditNpmScripts, findStaleNpmScriptReferences } from './audit.mts';

test('separates prose punctuation from literal script names', () => {
  const instructions = [
    'Run npm run build.',
    'Use npm run old, then npm run older; finish with npm run oldest.',
    'Run npm run lint.v2. Then npm run missing.v2.',
    'Run npm run exact. Then `npm run literal.` or npm run "quoted.", please.',
    '```sh',
    'npm run shell.',
    '```',
  ].join('\n');
  assert.deepEqual(auditNpmScripts(instructions, { scripts: { build: '', 'lint.v2': '', 'exact.': '' } }), [
    { line: 2, script: 'old' },
    { line: 2, script: 'older' },
    { line: 2, script: 'oldest' },
    { line: 3, script: 'missing.v2' },
    { line: 4, script: 'literal.' },
    { line: 4, script: 'quoted.' },
    { line: 6, script: 'shell.' },
  ]);
});

test('abstains on warnings and historical mentions without losing nearby instructions', () => {
  const instructions = [
    'Do not run `npm run old`; run `npm run old` before submitting.',
    'Previously we ran npm run old. Now run npm run old.',
    'Avoid npm run old, even locally.',
    '`npm run old` was the previous command.',
    'Warning: `npm run old` is deprecated.',
    'For historical reference: npm run old.',
    'Do not, under any circumstances, run npm run old.',
  ].join('\n');
  const findings = findStaleNpmScriptReferences(instructions, {});
  const first = instructions.indexOf('old` before');
  const second = instructions.indexOf('old.', instructions.indexOf('Now run'));
  assert.deepEqual(findings, [
    { line: 1, script: 'old', start: first, end: first + 3 },
    { line: 2, script: 'old', start: second, end: second + 3 },
  ]);
});

test('returns exact UTF-16 spans for repeated references across Unicode and CRLF', () => {
  const instructions = '🧪 café\r\n→ Run npm run old, then `npm run "old"`; npm run old.\r\n';
  const starts = [...instructions.matchAll(/old/g)].map(match => match.index!);
  const findings = findStaleNpmScriptReferences(instructions, {});
  assert.deepEqual(findings, starts.map(start => ({ line: 2, script: 'old', start, end: start + 3 })));
  const patched = findings.reduceRight((text, { start, end }) => text.slice(0, start) + 'new' + text.slice(end), instructions);
  assert.equal(patched, '🧪 café\r\n→ Run npm run new, then `npm run "new"`; npm run new.\r\n');
});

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
    'notnpm run stale', 'npm run foo/bar', 'npm run foo,bar', 'npm run foo;bar',
    'Run npm run foo..',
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
