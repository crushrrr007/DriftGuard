import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { findStaleNpmScriptReferences } from './audit.mts';
import { verifiedCommit } from './repo-workflow.mts';
import { checkGate } from './gatekeeper.mts';
import { git, headRevision, simpleScript } from './rename-history.mts';

const workflow = fileURLToPath(new URL('./repo-workflow.mts', import.meta.url));
const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');
const object = (x: unknown): Record<string, unknown> | undefined =>
  x !== null && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : undefined;
function requireThat(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(reason);
}
const usage = 'Usage: node run-unattended.mts --authorized <checkout> --duration-seconds <n> --cadence-seconds <n> [--allow-test <script>] > new-log.ndjson';
function options([authorization, checkout, ...args]: string[]) {
  requireThat(authorization === '--authorized' && checkout && !checkout.startsWith('--'), usage);
  const flags = new Map<string, string>();
  while (args.length) {
    const [key, value] = args.splice(0, 2);
    requireThat(['--duration-seconds', '--cadence-seconds', '--allow-test'].includes(key)
      && value && !flags.has(key), usage);
    flags.set(key, value);
  }
  const seconds = (key: string) => {
    const raw = flags.get(key) ?? '';
    requireThat(/^[1-9]\d*$/.test(raw) && Number(raw) <= 2_147_483, usage);
    return Number(raw);
  };
  const test = flags.get('--allow-test');
  requireThat(test === undefined || simpleScript.test(test), usage);
  return { checkout, duration: seconds('--duration-seconds'), cadence: seconds('--cadence-seconds'), test };
}

function child(file: string, args: string[], cwd: string, timeout = 120_000) {
  return new Promise<{ stdout: string; exit: number | null }>(resolve => {
    execFile(file, args, { cwd, timeout, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      resolve({ stdout, exit: !error ? 0 : typeof error.code === 'number' ? error.code : null });
    });
  });
}

async function revision(root: string) {
  const top = await child('git', ['rev-parse', '--show-toplevel'], root, 5000);
  requireThat(top.exit === 0 && top.stdout.replace(/\r?\n$/, '') === root, 'Expected the root of a Git checkout');
  const head = await child('git', ['rev-parse', '--verify', 'HEAD^{commit}'], root, 5000);
  const sha = head.stdout.trim();
  requireThat(head.exit === 0 && /^[a-f0-9]{40}$/.test(sha), 'Cannot verify a SHA-1 Git HEAD');
  return sha;
}

function inputs(root: string) {
  const read = (name: string) => {
    const path = join(root, name);
    requireThat(lstatSync(path).isFile(), 'Expected regular root instruction and manifest files');
    const bytes = readFileSync(path);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  };
  const doc = read('AGENTS.md');
  const pkg = read('package.json');
  const manifest = object(JSON.parse(pkg.replace(/^\uFEFF/, '')));
  requireThat(manifest && object(manifest.scripts ?? {}), 'Invalid package manifest');
  return { doc, pkg, scripts: object(manifest.scripts), findings: findStaleNpmScriptReferences(doc, manifest) };
}

// Separate authorization boundary: publication is never performed by the runner.
// Only main has a Sonar analysis id suitable for the v1 morning-report schema.
const finishUsage = 'Usage: node run-unattended.mts finalize <job> --authorized <checkout> --allow-test <script> --authorized-published <owner> <repository> <project> main <sha>';

export async function finalize(args: string[], emit: (event: object) => void) {
  const [job, auth, checkout, allow, test, published, owner, repository, sonarProject, kind, sha] = args;
  requireThat(args.length === 11 && job && auth === '--authorized' && checkout && allow === '--allow-test'
    && simpleScript.test(test) && published === '--authorized-published' && kind === 'main', finishUsage);
  const proof = verifiedCommit(job, { kind, sha }, { owner, repository, sonarProject });
  const { root, sourceRevision, edits, digest: patch, findings, text } = proof;
  requireThat(root === realpathSync(checkout) && edits.every(edit => edit.target === test),
    'Authorize the matching checkout and a single replacement script');
  function clean() {
    const current = inputs(root);
    requireThat(headRevision(root) === sha && git(root, 'status', '--porcelain')?.length === 0
      && Buffer.from(current.doc).equals(proof.after) && Buffer.from(current.pkg).equals(proof.manifest),
    'Expected a clean, exact repair checkout');
  }
  clean();
  const target = { repository: owner + '/' + repository, project: sonarProject, ref: 'main', sha };
  const base = { cycle: 1, revision: sourceRevision };
  const now = () => new Date().toISOString();
  emit({ type: 'run-start', repository: target.repository, at: now() });
  const result = await child('npm', ['--ignore-scripts', 'run', test], root);
  let gate: Awaited<ReturnType<typeof checkGate>> | undefined;
  let reason = 'Allowed test failed';
  let tested = false;
  if (result.exit === 0) {
    reason = 'Checkout changed during test';
    try {
      clean();
      tested = true;
      const response = await checkGate(proof.target, proof.binding);
      reason = 'Checkout changed during gate check';
      clean();
      gate = response;
      reason = 'Exact main gate: ' + gate.evidence.status;
    } catch { /* Never promote a result with lost checkout proof. */ }
  }
  const findingIds = findings.map((f, index) => {
    const findingId = 'finding-' + (index + 1);
    const edit = edits.find(e => e.old === f.script && e.offset === Buffer.byteLength(text.slice(0, f.start)));
    const row = { type: 'finding', ...base, findingId, file: 'AGENTS.md', line: f.line,
      command: 'npm run ' + f.script, evidence: 'cycle/1/' + findingId };
    if (!edit) {
      emit({ ...row, decision: 'review', candidates: [], reason: 'No approved replacement' });
    } else {
      emit({ ...row, decision: 'repair', replacement: 'npm run ' + test, patch, target,
        reason: 'Verified child commit ' + sha, repair: { status: 'verified', patch, evidence: 'cycle/1/repair' },
        test: { status: tested ? 'pass' : 'fail', patch, evidence: 'cycle/1/test', script: test, exit: result.exit },
        gate: { status: gate?.verdict ?? 'blocked', patch, target, evidence: 'cycle/1/gate',
          analysisId: gate?.evidence.analysisId, detail: gate?.evidence.status ?? 'unverified' } });
    }
    return findingId;
  });
  const pass = gate?.verdict === 'pass';
  emit({ type: 'cycle', ...base, outcome: pass ? 'findings' : 'failed', reason, findingIds, evidence: 'cycle/1' });
  emit({ type: 'run-end', at: now(), cycles: 1, recoveries: 0, failures: pass ? 0 : 1 });
  return pass ? 0 : gate?.verdict === 'fail' || result.exit !== 0 ? 1 : 2;
}

async function main() {
  const runId = randomUUID();
  const emit = (event: object) => writeFileSync(1, `${JSON.stringify({ v: 1, runId, ...event })}\n`);
  if (process.argv[2] === 'finalize') {
    process.exitCode = await finalize(process.argv.slice(3), emit);
    return;
  }
  const { checkout, duration, cadence, test } = options(process.argv.slice(2));
  const root = realpathSync(checkout);
  const stop = new AbortController();
  let signal: string | undefined;
  const interrupt = (name: string) => { signal ??= name; stop.abort(); };
  const onInt = () => interrupt('SIGINT');
  const onTerm = () => interrupt('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  const start = Date.now();
  const clock = performance.now();
  const at = () => new Date(Math.max(start, Date.now())).toISOString();
  const elapsed = () => performance.now() - clock;
  let cycles = 0, failures = 0;
  let previous: string | undefined;
  let runError: string | undefined;
  emit({ type: 'run-start', at: at(), repository: 'local-checkout', durationSeconds: duration, cadenceSeconds: cadence });
  try {
    // Exclusive marker prevents two cooperating runners from using this checkout concurrently.
    const lock = join(root, '.driftguard-unattended.lock');
    const fd = openSync(lock, 'wx', 0o600);
    try {
      const interval = cadence * 1000;
      let next = 0;
      while (!signal && next < duration * 1000) {
        if (next > elapsed()) await sleep(next - elapsed(), undefined, { signal: stop.signal });
        if (signal || (cycles > 0 && elapsed() >= duration * 1000)) break;
        const cycle = cycles + 1;
        const scope = `cycle/${cycle}`;
        const rev = await revision(root);
        const base = { cycle, revision: rev };
        const rows: object[] = [];
        const findingIds: string[] = [];
        let outcome = 'failed';
        let reason = 'Could not read repository inputs';
        let workflowExit: number | null | undefined;
        let testExit: number | null | undefined;
        try {
          const before = inputs(root);
          const fingerprint = (x: typeof before) => sha256(JSON.stringify([rev, x.doc, x.pkg]));
          const key = fingerprint(before);
          if (key === previous) {
            outcome = 'recheck';
            reason = 'HEAD, instructions and manifest unchanged since last verified cycle';
          } else {
            previous = undefined;
            reason = 'Repository workflow did not return a supported terminal result';
            const run = await child(process.execPath, [workflow, 'repair', root], root);
            workflowExit = run.exit;
            const report = object(JSON.parse(run.stdout));
            if (report?.status === 'blocked' && run.exit === 2) reason = 'Repository workflow blocked';
            requireThat(report && (run.exit === 0 && ['applied', 'no-op'].includes(String(report.status))
              || run.exit === 1 && report.status === 'needs-review'), reason);
            reason = 'Workflow result disagrees with independently observed inputs or repair';
            const { decisions, findings } = report;
            requireThat(Array.isArray(decisions) && Array.isArray(findings)
              && decisions.length === before.findings.length && findings.length === before.findings.length, reason);
            const matches = (item: unknown, f: typeof before.findings[number]) => {
              const x = object(item);
              return x && x.line === f.line && x.script === f.script && x.start === f.start && x.end === f.end;
            };
            const edits = before.findings.flatMap((f, i) => {
              requireThat(matches(findings[i], f) && matches(decisions[i], f) && simpleScript.test(f.script), reason);
              const target: unknown = decisions[i].target;
              if (target === undefined) return [];
              requireThat(typeof target === 'string' && simpleScript.test(target) && target !== f.script
                && Object.hasOwn(before.scripts ?? {}, target), reason);
              return [{ offset: Buffer.byteLength(before.doc.slice(0, f.start)), old: f.script, target, index: i }];
            });
            let expected = before.doc;
            for (const { index, target } of [...edits].reverse()) {
              const f = before.findings[index];
              expected = expected.slice(0, f.start) + target + expected.slice(f.end);
            }
            const after = inputs(root);
            const remaining = before.findings.filter((_, i) => decisions[i].target === undefined);
            requireThat(await revision(root) === rev && after.doc === expected && after.pkg === before.pkg
              && after.findings.length === remaining.length
              && after.findings.every((f, i) => f.line === remaining[i].line && f.script === remaining[i].script)
              && report.status === (edits.length ? 'applied' : remaining.length ? 'needs-review' : 'no-op'), reason);

            if (edits.length && typeof report.runDirectory === 'string') {
              console.error('Private repair job:', report.runDirectory);
            }
            const patch = sha256(JSON.stringify(edits.map(({ offset, old, target }) => ({ offset, old, target }))));
            let testStatus = 'skipped';
            let testReason = 'No test explicitly allowed';
            if (edits.length && test) {
              testReason = 'Allowed script is not a repaired command';
              if (edits.some(e => e.target === test) && !signal) {
                testReason = 'Allowed npm script did not exit successfully or inputs changed';
                testStatus = 'fail';
                const run = await child('npm', ['--ignore-scripts', 'run', test], root);
                testExit = run.exit;
                try {
                  if (testExit === 0 && await revision(root) === rev && fingerprint(inputs(root)) === fingerprint(after)) {
                    testStatus = 'pass';
                    testReason = 'Allowed npm script exited zero with verified inputs unchanged';
                  }
                } catch { /* A lost post-test verification is not a pass. */ }
              } else if (signal) testReason = 'Run interrupted before test';
            }
            before.findings.forEach((f, i) => {
              const findingId = `finding-${i + 1}`;
              const target = decisions[i].target;
              findingIds.push(findingId);
              rows.push({ type: 'finding', ...base, findingId, file: 'AGENTS.md', line: f.line,
                command: `npm run ${f.script}`, evidence: `${scope}/${findingId}`,
                ...(target === undefined ? { decision: 'review', candidates: [], reason: 'Workflow found no proven replacement' }
                  : { decision: 'repair', replacement: `npm run ${target}`, patch,
                    reason: 'History-selected edit matched the observed bytes and independent re-scan',
                    repair: { status: 'verified', patch, evidence: `${scope}/repair` },
                    test: { status: testStatus, patch, evidence: `${scope}/test`, reason: testReason, exit: testExit, script: test } }),
              });
            });
            outcome = testStatus === 'fail' ? 'failed' : rows.length ? 'findings' : 'clean';
            reason = testStatus === 'fail' ? testReason : rows.length ? 'Local findings; no Sonar gate observed' : 'No stale references';
            if (outcome !== 'failed') previous = fingerprint(after);
          }
        } catch { /* Emit only the fixed stage reason, never an exception or raw subprocess output. */ }
        for (const row of rows) emit(row);
        emit({ type: 'cycle', ...base, outcome, reason, findingIds, evidence: scope, workflowExit });
        cycles++;
        if (outcome === 'failed') failures++;
        // Skip missed cadence slots; do not launch a backlog of cycles after slow work.
        next = Math.max(next + interval, Math.ceil(elapsed() / interval) * interval);
      }
      if (!signal && elapsed() < duration * 1000) await sleep(duration * 1000 - elapsed(), undefined, { signal: stop.signal });
    } finally {
      closeSync(fd);
      unlinkSync(lock);
    }
  } catch {
    if (!signal) runError = 'Cannot acquire checkout lock or verify repository identity, or run interrupted by an I/O error';
  } finally {
    emit({ type: 'run-end', at: at(), cycles, recoveries: 0, failures, signal, error: runError });
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
  process.exitCode = signal === 'SIGINT' ? 130 : signal ? 143 : runError ? 2 : failures ? 1 : 0;
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    console.error(error instanceof Error && [usage, finishUsage].includes(error.message) ? error.message : 'Cannot start or write the local run');
    process.exitCode = 2;
  }
}
