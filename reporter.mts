import { readFileSync } from 'node:fs';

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

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    console.error('Usage: node reporter.mts <unattended.log>');
    process.exitCode = 1;
  } else {
    try {
      process.stdout.write(morningReport(readFileSync(args[0], 'utf8')));
    } catch {
      console.error('Cannot read or recognize the DriftGuard log.');
      process.exitCode = 1;
    }
  }
}
