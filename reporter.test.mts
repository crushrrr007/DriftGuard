import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { morningReport, structuredMorningReport } from './reporter.mts';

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

test('reproduces the published evidence report byte for byte', () => {
  const evidence = (name: string) => readFileSync(new URL(`./evidence/${name}`, import.meta.url));
  assert.deepEqual(Buffer.from(morningReport(evidence('unattended.log').toString('utf8'))), evidence('morning-report.md'));
});

const records = (...events: object[]) => log(...events.map(event => JSON.stringify({ v: 1, runId: 'night-1', ...event })));
const repository = 'owner/repo';
const started = { type: 'run-start', at: '2026-12-18T06:54:21.000Z', repository };
const finished = { type: 'run-end', at: '2026-12-18T06:54:31.000Z', cycles: 1, recoveries: 0 };
const closed = { type: 'cycle', cycle: 1, revision: sha, outcome: 'findings', findingIds: ['rename'], evidence: 'cycle/1' };
const patch = 'a'.repeat(64);
const target = { repository, project: 'owner_repo', ref: 'pr:4', sha: '5'.repeat(40) };
const fixed = {
  type: 'finding', findingId: 'rename', cycle: 1, revision: sha, decision: 'repair',
  file: 'AGENTS.md', line: 3, command: 'npm run test:old', replacement: 'npm run test:fast',
  reason: 'Unique historical rename', evidence: 'history/rename', patch, target,
  repair: { status: 'verified', patch, evidence: 'diff/1' },
  test: { status: 'pass', patch, evidence: 'test/1' },
  gate: { status: 'pass', patch, target, evidence: 'gate/1', analysisId: 'analysis-1' },
};

const totals = (report: string, repair: number, test: number, gate: number) =>
  assert.ok(report.includes(`Verified repairs: ${repair}; verified test passes: ${test}; verified gate passes: ${gate}`));

test('structured report leads with unresolved decisions and distinguishes mixed outcomes', () => {
  const review = { type: 'finding', findingId: 'lint', cycle: 1, revision: sha, decision: 'review',
    file: 'AGENTS.md', line: 4, command: 'npm run lint', candidates: ['lint:src', 'lint:docs'],
    reason: 'No unique replacement', evidence: 'history/lint' };
  const failed = { ...fixed, cycle: 2, findingId: 'failed', repair: undefined, gate: undefined,
    test: { ...fixed.test, status: 'fail', evidence: 'test/2' } };
  const report = structuredMorningReport(records(started, fixed, review, failed,
    { ...closed, findingIds: ['rename', 'lint'] },
    { ...closed, cycle: 2, outcome: 'failed', reason: 'Test exited nonzero', findingIds: ['failed'], evidence: 'cycle/2' },
    { ...closed, cycle: 3, outcome: 'clean', findingIds: [], evidence: 'cycle/3' },
    { ...closed, cycle: 4, outcome: 'recheck', findingIds: [], evidence: 'cycle/4' },
    { type: 'recovery', cycle: 1, recoveryId: 'resume', stage: 'verify', action: 'Reused saved diff', evidence: 'checkpoint/1' },
    { ...finished, cycles: 4, recoveries: 1 }));
  assert.ok(report.indexOf('lint:src, lint:docs') < report.indexOf('## Ready for review'));
  assert.match(report, /Ready for review\n\n- Cycle 1.*test:fast.*analysis-1/);
  assert.match(report, /head 5555.*analysis-1/);
  assert.match(report, /test: fail \[evidence: test\/2\]; gate: missing/);
  assert.match(report, /Reused saved diff \[evidence: checkpoint\/1\]/);
  assert.match(report, /Recorded cycles: 4 \/ 4; clean: 1; rechecks: 1; failed: 1/);
  assert.match(report, /Duration: 10 seconds/);
  totals(report, 1, 1, 1);
});

test('incomplete snapshots never count recorded passes as verified', () => {
  for (const input of [records(started, fixed, closed), records(started, fixed, closed, finished).trimEnd(),
    records(started, fixed, { ...closed, findingIds: ['rename', 'missing'] }, finished),
    records(started, fixed, closed, { ...finished, recoveries: 1 }),
    records(started, fixed, closed, { ...finished, cycles: 2 }), records(fixed, closed, finished),
    records(started, fixed, finished), records(started, fixed, closed, finished) + '{"v":']) {
    const report = structuredMorningReport(input);
    assert.match(report, /Incomplete evidence/);
    assert.match(report, /None verified/);
    totals(report, 0, 0, 0);
  }
});

test('ignores identical replays and counts shared receipts once', () => {
  const report = structuredMorningReport(records(started, fixed, { ...fixed, findingId: 'second' },
    { ...closed, findingIds: ['rename', 'second'] }, finished, fixed, { at: finished.at, ...finished }));
  assert.match(report, /Complete evidence/);
  assert.match(report, /duplicate records ignored: 2/);
  totals(report, 1, 1, 1);
});

test('rejects contradictions and malformed committed events', () => {
  for (const input of [records(started, fixed, { ...fixed, reason: 'different' }),
    records(started, fixed, { ...fixed, findingId: 'second', test: { ...fixed.test, status: 'fail' } }),
    records(started, fixed, { ...closed, revision: target.sha }, finished),
    records(started, fixed, { ...closed, findingIds: ['other'] }, finished),
    records(started, fixed, closed, { ...finished, cycles: 0 }),
    records(started, finished, fixed), records(started, { ...closed, runId: 'other' }),
    records(started, { ...fixed, v: 2 }), records(started, { ...fixed, gate: { ...fixed.gate, analysisId: undefined } }),
    records(started, { ...closed, findingIds: ['rename', 'rename'] }), records(started) + '{\n']) {
    assert.throws(() => structuredMorningReport(input), /structured|cycle manifest|Run-end/);
  }
});

test('matches each receipt independently and blocks readiness on any mismatch or skip', () => {
  const otherPatch = 'b'.repeat(64);
  const variants: [object, number, number, number, RegExp][] = [
    [{ repair: { ...fixed.repair, patch: otherPatch } }, 0, 1, 1, /Repair: mismatch/],
    [{ test: { ...fixed.test, patch: otherPatch } }, 1, 0, 1, /test: mismatch/],
    [{ test: { ...fixed.test, status: 'skipped' } }, 1, 0, 1, /test: skipped/],
    [{ gate: { ...fixed.gate, patch: otherPatch } }, 1, 1, 0, /gate: mismatch/],
    [{ target: { ...target, repository: 'another/repo' },
      gate: { ...fixed.gate, target: { ...target, repository: 'another/repo' } } }, 1, 1, 0, /gate: mismatch/],
    [{ gate: { ...fixed.gate, status: 'blocked', analysisId: undefined } }, 1, 1, 0, /gate: blocked/],
    ...(['sha', 'repository', 'project', 'ref'] as const).map((key): [object, number, number, number, RegExp] =>
      [{ gate: { ...fixed.gate, target: { ...target, [key]: sha } } }, 1, 1, 0, /gate: mismatch/]),
  ];
  for (const [changes, repair, test, gate, message] of variants) {
    const report = structuredMorningReport(records(started, { ...fixed, ...changes }, closed, finished));
    assert.match(report, /None verified/);
    assert.match(report, message);
    totals(report, repair, test, gate);
  }
});
