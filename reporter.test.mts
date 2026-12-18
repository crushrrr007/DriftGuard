import assert from 'node:assert/strict';
import { test } from 'node:test';
import { morningReport } from './reporter.mts';

const sha = '249d35236723254b4f8d76ca5735b3f8a931517d';
const stamp = (event: string) => `[2026-12-18T06:54:21Z] ${event}`;
const start = stamp(`Run started; main_sha=${sha} initial_sonar_analysis=initial-id duration_seconds=1800 cadence_seconds=1800`);
const begin = (n: number) => stamp(`Cycle ${n} started; elapsed_seconds=${(n - 1) * 1800}`);
const end = (n: number, exit = 0) => stamp(`Cycle ${n} finished; exit=${exit} elapsed_seconds=${(n - 1) * 1800 + 17}`);
const finish = (elapsed: number, cycles: number, failures: number) =>
  stamp(`Run finished; elapsed_seconds=${elapsed} cycles=${cycles} failures=${failures}`);
const log = (...lines: string[]) => `${lines.join('\n')}\n`;
const scan = 'Scan: line 3, missing script test:old';
const tirion = 'Tirion: {"exit":0,"outcome":{"status":"completed"}}';
const verify = 'Verify: zero findings; npm exit=0; marker present=true';
const gate = (evidenceSha = sha, verdict = 'pass', status = 'OK', kind = 'main', source = 'sonarcloud', targetSha = sha, analysisId = 'analysis-123') =>
  `Gatekeeper: ${JSON.stringify({ target: { kind, sha: targetSha }, verdict,
    evidence: { sha: evidenceSha, status, source, analysisId } })}`;
const pass = [scan, tirion, verify, gate(), 'Final run status: succeeded'];

test('reports the current cycle but ignores a partial JSON line and free text', () => {
  const report = morningReport(log(start, begin(1), scan, 'warning: private text') + 'Tirion: {"exit":0');
  assert.match(report, /Incomplete snapshot/);
  assert.match(report, /Cycles completed \/ planned: 0 \/ 2/);
  assert.ok(report.includes('| 1 | Unconfirmed (`npm run test:old`, line 3) | Missing | Missing | Unfinished |'));
  assert.doesNotMatch(report, /private text|Tirion:/);
  assert.match(morningReport(log(start, begin(1), ...pass) + end(1)), /0 \/ 2/);
});

test('reports independently confirmed evidence for a completed full run', () => {
  const report = morningReport(log(start, begin(1), ...pass, end(1), begin(2), ...pass, end(2), finish(1817, 2, 0)).replaceAll('\n', '\r\n'));
  assert.match(report, /Completed full run/);
  assert.match(report, /Started \(UTC\): 2026-12-18T06:54:21Z/);
  assert.ok(report.includes(`Source SHA: \`${sha}\``));
  assert.match(report, /Cycles completed \/ planned: 2 \/ 2/);
  for (const label of ['Confirmed AGENTS.md repairs', 'Test passes', 'Sonar gate passes']) {
    assert.ok(report.includes(`${label}: 2`));
  }
  assert.ok(report.includes('| 2 | Confirmed (`npm run test:old`, line 3) | Pass | Pass (`analysis-123`) | Succeeded |'));
});

test('counts a failed cycle without lending its evidence to the next cycle', () => {
  const report = morningReport(log(start, begin(1), scan, tirion,
    'Verify: zero findings; npm exit=0; marker present=false', gate(sha, 'fail', 'ERROR'), end(1, 1),
    begin(2), gate('1'.repeat(40)), end(2), finish(1817, 2, 1)));
  assert.match(report, /Completed full run/);
  assert.match(report, /Confirmed failed cycles: 1/);
  assert.match(report, /Test passes: 0/);
  assert.match(report, /Sonar gate passes: 0/);
  assert.ok(report.includes('| 1 | Confirmed (`npm run test:old`, line 3) | Fail | Fail (`analysis-123`) | Failed |'));
  assert.ok(report.includes('| 2 | Unconfirmed | Missing | Blocked | Finished (exit 0; unconfirmed) |'));
});

test('blocks non-main, non-Sonar, mismatched, and malformed gate receipts', () => {
  for (const entry of [gate(sha, 'pass', 'OK', 'pr'), gate(sha, 'pass', 'OK', 'main', 'github'),
    gate(sha, 'pass', 'OK', 'main', 'sonarcloud', sha.slice(0, 7)), gate('1'.repeat(40), 'fail', 'ERROR'),
    gate(sha, 'fail', 'ERROR', 'main', 'github'), gate(sha, 'fail', 'OK'), gate(sha, 'pass', 'ERROR'),
    'Gatekeeper: {', 'Gatekeeper: null']) {
    const report = morningReport(log(start, begin(1), entry, end(1)));
    assert.match(report, /Sonar gate passes: 0/);
    assert.match(report, /\| Blocked/);
  }
  const report = morningReport(log(start, begin(1), scan, 'Tirion: {', verify,
    gate(sha, 'pass', 'OK', 'main', 'sonarcloud', sha, '`|private text'), end(1)));
  assert.doesNotMatch(report, /private text/);
  assert.match(report, /Confirmed AGENTS.md repairs: 0/);
});

test('distinguishes interruption, invalid completion markers and unrecognizable logs', () => {
  const first = [start, begin(1), ...pass, end(1)];
  assert.match(morningReport(log(...first, finish(1817, 1, 0))), /Incomplete snapshot/);
  assert.match(morningReport(log(...first, begin(3), end(3), finish(3617, 2, 0))), /Incomplete snapshot/);
  const prefix = [...first, begin(2)];
  assert.match(morningReport(log(...prefix, stamp('Run interrupted by SIGTERM'))), /Interrupted \(SIGTERM\)/);
  assert.match(morningReport(log(...prefix, finish(1817, 1, 0))), /Incomplete snapshot/);
  for (const marker of [finish(1799, 2, 0), finish(1817, 1, 0), finish(1817, 2, 1)]) {
    assert.match(morningReport(log(...prefix, ...pass, end(2), marker)), /Incomplete snapshot/);
  }
  for (const invalid of ['', 'unrelated output\n', start, log(start.replace('cadence_seconds=1800', 'cadence_seconds=0'))]) {
    assert.throws(() => morningReport(invalid), /Unrecognizable DriftGuard log/);
  }
});
