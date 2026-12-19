import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const timestamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/;
const header = /^Run started; main_sha=([a-f0-9]{40}) initial_sonar_analysis=[A-Za-z0-9_-]{1,128} duration_seconds=(\d+) cadence_seconds=(\d+)$/;
const cycleStart = /^Cycle ([1-9]\d*) started; elapsed_seconds=(\d+)$/;
const cycleEnd = /^Cycle ([1-9]\d*) finished; exit=(-?\d+) elapsed_seconds=(\d+)$/;
const runEnd = /^Run finished; elapsed_seconds=(\d+) cycles=(\d+) failures=(\d+)$/;

type Cycle = {
  number: number;
  staleLine?: string;
  tirion?: boolean;
  clean?: boolean;
  test?: 'Pass' | 'Fail';
  gate?: 'Pass' | 'Fail' | 'Blocked';
  analysis?: string;
  final?: 'Succeeded' | 'Failed';
  exit?: number;
};

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function receipt(text: string) {
  try { return object(JSON.parse(text)); } catch { return undefined; }
}

function readEvidence(cycle: Cycle, line: string, sha: string) {
  if (line.startsWith('Scan: ')) {
    cycle.staleLine = /^Scan: line ([1-9]\d*), missing script test:old$/.exec(line)?.[1];
  } else if (line.startsWith('Tirion: ')) {
    const tirion = receipt(line.slice('Tirion: '.length));
    cycle.tirion = tirion?.exit === 0 && object(tirion.outcome)?.status === 'completed';
  } else if (line.startsWith('Verify: ')) {
    const verify = /^Verify: zero findings; npm exit=(-?\d+|null); marker present=(true|false)$/.exec(line);
    cycle.clean = !!verify;
    cycle.test = verify ? (verify[1] === '0' && verify[2] === 'true' ? 'Pass' : 'Fail') : undefined;
  } else if (line.startsWith('Gatekeeper: ')) {
    const gate = receipt(line.slice('Gatekeeper: '.length));
    const target = object(gate?.target);
    const evidence = object(gate?.evidence);
    const exactSonar = target?.kind === 'main' && target.sha === sha
      && evidence?.sha === sha && evidence.source === 'sonarcloud';
    const id = exactSonar ? evidence.analysisId : undefined;
    cycle.analysis = typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) && id === id.trimEnd()
      ? id : undefined;
    cycle.gate = 'Blocked';
    if (exactSonar && gate?.verdict === 'fail' && evidence.status === 'ERROR') cycle.gate = 'Fail';
    else if (exactSonar && gate?.verdict === 'pass' && evidence.status === 'OK') {
      cycle.gate = 'Pass';
    }
  } else if (line === 'Final run status: succeeded') {
    cycle.final = 'Succeeded';
  } else if (/^Final run status: failed(?: \(runner succeeded=(?:true|false); marker matches=(?:true|false)\))?$/.test(line)) {
    cycle.final = 'Failed';
  }
}

const repaired = (cycle: Cycle) => cycle.staleLine && cycle.tirion && cycle.clean;
const failed = (cycle: Cycle) => cycle.final === 'Failed' || (cycle.exit !== undefined && cycle.exit !== 0);

export function morningReport(log: string): string {
  let run: { start: string; sha: string; duration: number; planned: number } | undefined;
  let active: Cycle | undefined;
  let finish: number[] | undefined;
  let signal: 'SIGINT' | 'SIGTERM' | undefined;
  const cycles = new Map<number, Cycle>();

  // The last fragment cannot be trusted until the writer appends a newline.
  const lines = log.split(/\r?\n/);
  lines.pop();
  for (const line of lines) {
    const envelope = /^\[([^\]]+)\] (.*)$/.exec(line);
    if (!envelope || !timestamp.test(envelope[1])) {
      if (active && run) readEvidence(active, line, run.sha);
      continue;
    }
    const [, time, event] = envelope;
    const start = header.exec(event);
    if (start) {
      const [, sha, durationText, cadenceText] = start;
      const duration = Number(durationText);
      const cadence = Number(cadenceText);
      const planned = Math.floor(duration / cadence) + 1;
      if (![duration, cadence, planned].every(Number.isSafeInteger) || cadence <= 0 || !Number.isFinite(Date.parse(time))) continue;
      run = { start: time, sha, duration, planned };
      cycles.clear();
      active = undefined;
      finish = undefined;
      signal = undefined;
    } else if (run && !signal && !finish) {
      const begin = cycleStart.exec(event);
      const end = cycleEnd.exec(event);
      const complete = runEnd.exec(event);
      if (begin) {
        const number = Number(begin[1]);
        active = undefined;
        if (Number.isSafeInteger(number) && !cycles.has(number)) {
          active = { number };
          cycles.set(number, active);
        }
      } else if (end && active && active.number === Number(end[1]) && Number.isSafeInteger(Number(end[2]))) {
        active.exit = Number(end[2]);
        active = undefined;
      } else if (complete) {
        finish = complete.slice(1).map(Number);
        active = undefined;
      } else if (event === 'Run interrupted by SIGINT' || event === 'Run interrupted by SIGTERM') {
        signal = event.endsWith('SIGINT') ? 'SIGINT' : 'SIGTERM';
        active = undefined;
      }
    }
  }

  if (!run) throw new Error('Unrecognizable DriftGuard log.');
  const rows = [...cycles.values()].sort((a, b) => a.number - b.number);
  const completed = rows.filter(cycle => cycle.exit !== undefined).length;
  const failures = rows.filter(failed).length;
  const full = finish?.every(Number.isSafeInteger) && finish[0] >= run.duration
    && finish[1] === completed && completed === run.planned && completed === rows.length
    && finish[2] === failures && rows.every((cycle, index) => cycle.number === index + 1);
  const status = signal ? `Interrupted (${signal})` : full ? 'Completed full run'
    : finish ? 'Incomplete snapshot (completion marker does not agree with duration or cycle totals)'
      : 'Incomplete snapshot';

  return [
    '# DriftGuard morning report', '',
    `- Run status: ${status}`,
    `- Started (UTC): ${run.start}`,
    `- Source SHA: \`${run.sha}\``,
    `- Cycles completed / planned: ${completed} / ${run.planned}`,
    `- Confirmed failed cycles: ${failures}`,
    `- Confirmed AGENTS.md repairs: ${rows.filter(repaired).length}`,
    `- Test passes: ${rows.filter(cycle => cycle.test === 'Pass').length}`,
    `- Sonar gate passes: ${rows.filter(cycle => cycle.gate === 'Pass').length}`, '',
    '| Cycle | Repair | Test | Sonar gate | Cycle result |',
    '| ---: | --- | --- | --- | --- |',
    ...rows.map(cycle => {
      const analysis = cycle.analysis ? ` (\`${cycle.analysis}\`)` : '';
      const result = failed(cycle) ? 'Failed' : cycle.exit === undefined ? 'Unfinished'
        : cycle.final === 'Succeeded' ? 'Succeeded' : 'Finished (exit 0; unconfirmed)';
      const stale = cycle.staleLine ? ` (\`npm run test:old\`, line ${cycle.staleLine})` : '';
      return `| ${cycle.number} | ${repaired(cycle) ? 'Confirmed' : 'Unconfirmed'}${stale} | ${cycle.test ?? 'Missing'} | ${cycle.gate ?? 'Missing'}${analysis} | ${result} |`;
    }), '',
  ].join('\n');
}

/*
 * Runner protocol v1: one JSON object per newline (including the last record).
 * Every record has v:1, runId and type. One run per file. Write run-start,
 * findings/recoveries and terminal cycle records, then run-end. References are
 * resolved after reading, so a cycle may precede its findings. Replay an exact
 * record with the same identity; never overwrite it. Identity is type plus
 * (cycle, findingId/recoveryId as applicable), scoped to runId. Use fresh cycle
 * numbers for new attempts, not for replay. The cycle manifest and run-end
 * counts contain distinct records, not append counts. Cycle numbers start at 1.
 *
 * The unions below describe the wire payloads. Omit absent receipts. Evidence
 * keys are opaque references into the runner's sanitized artifacts; the reporter
 * does not fetch them. Only emit verification receipts from independent checks,
 * not agent prose. `patch` is the SHA-256 of the approved patch bytes; repair
 * verifies the applied bytes and re-scan, test verifies that same patch using an
 * authorized command, and target binds the published patch to its exact Sonar
 * scope (`ref` is the exact branch or PR identifier) and full head SHA. A gate
 * pass/fail receipt represents SonarCloud's exact analysis, not a GitHub check.
 * A receipt evidence key identifies one immutable check of that kind within a
 * run. Reusing that check across findings counts once. Test failure/skip and
 * gate failure/block are separate
 * from repair verification. A new result after a terminal record is a new cycle.
 * `at` is canonical UTC ISO with milliseconds, as produced by Date.toISOString.
 */
type Check = { patch: string; evidence: string };
type Target = { repository: string; project: string; ref: string; sha: string };
type WireEvent = { v: 1; runId: string } & (
  | { type: 'run-start'; at: string; repository: string }
  | { type: 'cycle'; cycle: number; revision: string; outcome: 'clean' | 'recheck' | 'findings' | 'failed';
      findingIds: string[]; evidence: string; reason?: string }
  | ({ type: 'finding'; cycle: number; findingId: string; revision: string;
      file: string; line: number; command: string; reason: string; evidence: string } & (
    | { decision: 'review'; candidates: string[] }
    | { decision: 'repair'; replacement: string; patch: string; target?: Target;
        repair?: Check & { status: 'verified' | 'failed' };
        test?: Check & { status: 'pass' | 'fail' | 'skipped' };
        gate?: Check & { status: 'pass' | 'fail' | 'blocked'; target: Target; analysisId?: string } }
  ))
  | { type: 'recovery'; cycle: number; recoveryId: string; stage: string; action: string; evidence: string }
  | { type: 'run-end'; at: string; cycles: number; recoveries: number }
);

const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
  && !/[\u0000-\u001f\u007f]/u.test(value);
const token = (value: unknown) => text(value) && /^[\w./:@#-]+$/.test(value);
const hash = (value: unknown, length: number) => text(value) && value.length === length && /^[a-f0-9]+$/.test(value);
const whole = (value: unknown, min: number) => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
const utc = (value: unknown) => text(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const oneOf = (value: unknown, ...choices: string[]) => choices.some(choice => choice === value);
const list = (value: unknown, valid: (item: unknown) => boolean) => Array.isArray(value)
  && value.every(valid) && new Set(value).size === value.length;
const validTarget = (value: unknown) => {
  const t = object(value);
  return t && [t.repository, t.project, t.ref].every(token) && hash(t.sha, 40);
};
const validCheck = (value: unknown, ...statuses: string[]) => {
  const c = object(value);
  return c && oneOf(c.status, ...statuses) && hash(c.patch, 64) && token(c.evidence);
};

function validEvent(e: Record<string, unknown>): e is Record<string, unknown> & WireEvent {
  if (e.v !== 1 || !token(e.runId)) return false;
  if (e.type === 'run-start') return utc(e.at) && token(e.repository);
  if (e.type === 'run-end') return utc(e.at) && whole(e.cycles, 0) && whole(e.recoveries, 0);
  if (!whole(e.cycle, 1) || !token(e.evidence)) return false;
  if (e.type === 'recovery') return token(e.recoveryId) && text(e.stage) && text(e.action);
  if (!hash(e.revision, 40)) return false;
  if (e.type === 'cycle') return Array.isArray(e.findingIds) && list(e.findingIds, token)
    && (e.reason === undefined || text(e.reason))
    && (e.outcome === 'failed' ? text(e.reason) : e.outcome === 'findings' ? e.findingIds.length > 0
      : oneOf(e.outcome, 'clean', 'recheck') && e.findingIds.length === 0);
  if (e.type !== 'finding' || !token(e.findingId) || !text(e.file) || !whole(e.line, 1)
      || !text(e.command) || !text(e.reason)) return false;
  if (e.decision === 'review') return list(e.candidates, text)
    && [e.replacement, e.patch, e.target, e.repair, e.test, e.gate].every(value => value === undefined);
  const gate = object(e.gate);
  return e.decision === 'repair' && e.candidates === undefined && text(e.replacement) && hash(e.patch, 64)
    && (e.target === undefined || validTarget(e.target))
    && (e.repair === undefined || validCheck(e.repair, 'verified', 'failed'))
    && (e.test === undefined || validCheck(e.test, 'pass', 'fail', 'skipped'))
    && (e.gate === undefined || (!!gate && validCheck(gate, 'pass', 'fail', 'blocked') && validTarget(gate.target)
      && (gate.status === 'blocked' && gate.analysisId === undefined || token(gate.analysisId))));
}

const markdown = (value: string) => value.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]!)
  .replace(/[\\`*_{}\[\]()#!|~]/g, '\\$&');

/** Render a v1 NDJSON snapshot. Invalid committed records and contradictions
 * throw; missing records suppress verified totals, never implying success. */
export function structuredMorningReport(log: string): string {
  const lines = log.split(/\r?\n/);
  const partial = lines.pop() !== '';
  const events = new Map<string, WireEvent>();
  let runId: string | undefined;
  let ended = false;
  let duplicates = 0;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const event = receipt(line);
    if (!event || !validEvent(event)) throw new Error(`Invalid structured event at line ${index + 1}.`);
    if (runId !== undefined && runId !== event.runId) throw new Error('Mixed structured run IDs.');
    runId = event.runId;
    const key = JSON.stringify([event.type, 'cycle' in event && event.cycle,
      'findingId' in event && event.findingId, 'recoveryId' in event && event.recoveryId]);
    const previous = events.get(key);
    if (previous) {
      if (!isDeepStrictEqual(previous, event)) throw new Error(`Conflicting structured event at line ${index + 1}.`);
      duplicates++;
      continue;
    }
    if (ended) throw new Error(`New structured event after run-end at line ${index + 1}.`);
    ended = event.type === 'run-end';
    events.set(key, event);
  }

  const records = [...events.values()];
  const start = records.find(e => e.type === 'run-start');
  const end = records.find(e => e.type === 'run-end');
  const cycles = records.filter(e => e.type === 'cycle').sort((a, b) => a.cycle - b.cycle);
  const findings = records.filter(e => e.type === 'finding');
  const recoveries = records.filter(e => e.type === 'recovery');
  const byCycle = new Map(cycles.map(c => [c.cycle, c]));
  const seenFindings = new Map<number, Set<string>>();
  let missing = false;
  for (const finding of findings) {
    const cycle = byCycle.get(finding.cycle);
    if (!cycle) { missing = true; continue; }
    if (cycle.revision !== finding.revision || !cycle.findingIds.includes(finding.findingId)) {
      throw new Error('Finding does not match its cycle manifest.');
    }
    const ids = seenFindings.get(cycle.cycle) ?? new Set<string>();
    ids.add(finding.findingId);
    seenFindings.set(cycle.cycle, ids);
  }
  if (start && end && Date.parse(start.at) > Date.parse(end.at)) throw new Error('Run end precedes run start.');
  if (end && (cycles.some(c => c.cycle > end.cycles) || recoveries.length > end.recoveries
      || [...findings, ...recoveries].some(e => e.cycle > end.cycles))) throw new Error('Run-end totals contradict recorded events.');
  const complete = !partial && !missing && start !== undefined && end !== undefined
    && cycles.length === end.cycles && recoveries.length === end.recoveries
    && recoveries.every(r => byCycle.has(r.cycle))
    && cycles.every((c, i) => c.cycle === i + 1 && c.findingIds.length === (seenFindings.get(c.cycle)?.size ?? 0));

  const review: string[] = [];
  const ready: string[] = [];
  const other: string[] = [];
  const repairs = new Set<string>(), tests = new Set<string>(), gates = new Set<string>();
  const receipts = new Map<string, Check>();
  for (const f of findings) {
    const label = `Cycle ${f.cycle}, ${markdown(f.file)}:${f.line}, ${markdown(f.command)} — ${markdown(f.reason)} [evidence: ${markdown(f.evidence)}]`;
    if (f.decision === 'review') {
      review.push(`- ${label}. Candidates: ${f.candidates.map(markdown).join(', ') || 'none recorded'}.`);
      continue;
    }
    for (const kind of ['repair', 'test', 'gate'] as const) {
      const check = f[kind];
      if (!check) continue;
      const identity = `${kind}:${check.evidence}`;
      const previous = receipts.get(identity);
      if (previous && !isDeepStrictEqual(previous, check)) throw new Error('Conflicting structured receipt.');
      receipts.set(identity, check);
    }
    const boundGate = f.target && f.target.repository === start?.repository && f.gate
      && isDeepStrictEqual(f.target, f.gate.target);
    const repair = f.repair?.patch === f.patch && f.repair.status === 'verified';
    const test = f.test?.patch === f.patch && f.test.status === 'pass';
    const gate = boundGate && f.gate?.patch === f.patch && f.gate.status === 'pass';
    if (complete) {
      if (repair) repairs.add(f.repair.evidence);
      if (test) tests.add(f.test.evidence);
      if (gate) gates.add(f.gate.evidence);
    }
    const result = (check: (Check & { status: string }) | undefined, bound = true) => !check ? 'missing'
      : `${!bound || check.patch !== f.patch ? 'mismatch' : complete ? check.status : `unconfirmed (${check.status} recorded)`} [evidence: ${markdown(check.evidence)}]`;
    const analysis = boundGate && f.gate?.patch === f.patch && f.gate.analysisId
      ? ` (head ${f.target!.sha}, analysis ${markdown(f.gate.analysisId)})` : '';
    const row = `- ${label} → ${markdown(f.replacement)}. Repair: ${result(f.repair)}; test: ${result(f.test)}; gate: ${result(f.gate, !!boundGate)}${analysis}.`;
    (complete && repair && test && gate && byCycle.get(f.cycle)?.outcome !== 'failed' ? ready : other).push(row);
  }
  for (const c of cycles) {
    other.push(`- Cycle ${c.cycle}: ${c.outcome}, source ${c.revision}${c.reason ? ` — ${markdown(c.reason)}` : ''} [evidence: ${markdown(c.evidence)}].`);
  }
  for (const r of recoveries) {
    other.push(`- Cycle ${r.cycle} recovery: ${markdown(r.stage)} — ${markdown(r.action)} [evidence: ${markdown(r.evidence)}].`);
  }
  return [
    '# DriftGuard morning report', '', '## Needs review', '', ...(review.length ? review : ['- None recorded.']), '',
    '## Ready for review', '', ...(ready.length ? ready : ['- None verified.']), '',
    '## Other outcomes and recovery', '', ...other, '', '## Proof', '',
    `- Run status: ${complete ? 'Complete evidence' : 'Incomplete evidence'}`,
    ...(runId ? [`- Run: ${markdown(runId)}`] : []),
    ...(start ? [`- Repository: ${markdown(start.repository)}`, `- Started (UTC): ${start.at}`] : []),
    ...(complete ? [`- Duration: ${(Date.parse(end.at) - Date.parse(start.at)) / 1000} seconds`] : []),
    `- Recorded cycles: ${cycles.length}${end ? ` / ${end.cycles}` : ''}; clean: ${cycles.filter(c => c.outcome === 'clean').length}; rechecks: ${cycles.filter(c => c.outcome === 'recheck').length}; failed: ${cycles.filter(c => c.outcome === 'failed').length}`,
    `- Needs-review findings: ${review.length}; recoveries: ${recoveries.length}; duplicate records ignored: ${duplicates}`,
    `- Verified repairs: ${repairs.size}; verified test passes: ${tests.size}; verified gate passes: ${gates.size}`,
    '',
  ].join('\n');
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const structured = args.length === 2 && args[0] === '--ndjson';
  if (args.length !== 1 && !structured) {
    console.error('Usage: node reporter.mts [--ndjson] <log>');
    process.exitCode = 1;
  } else {
    try {
      const log = readFileSync(args[structured ? 1 : 0], 'utf8');
      process.stdout.write(structured ? structuredMorningReport(log) : morningReport(log));
    } catch {
      console.error('Cannot read or recognize the DriftGuard log.');
      process.exitCode = 1;
    }
  }
}
