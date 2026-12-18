import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { AgentWorkflowRunner, createOmega, defineWorkflow, inputStep, outputStep, toolStep, tool } from '@future-agi/omega-core';
import { auditNpmScripts } from './audit.mts';
import { checkGate, parseGateTarget, type GateTarget } from './gatekeeper.mts';

const staleScript = 'test:old';
const original = '# Fixture instructions\n\nRun `npm run test:old` before submitting changes.\nKeep changes small.\n';
const repaired = original.replace('npm run test:old', 'npm run test');
const manifest = '{"private":true,"scripts":{"test":"node smoke.cjs"}}\n';
const marker = 'driftguard fixture smoke passed';
const smoke = `console.log(${JSON.stringify(marker)});\n`;
const prefix = 'driftguard-day2-';
const tempRoot = realpathSync(tmpdir());
const files = ['AGENTS.md', 'package.json', 'smoke.cjs'];

function regular(path: string) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && stat.nlink === 1, 'Expected a private regular fixture or run file');
  return path;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const resuming = args.length === 2 && args[0] === 'resume';
  let gate: GateTarget | undefined;
  if (args[0] === 'gate') {
    if (args.length === 3 && args[1] === 'main') {
      gate = parseGateTarget({ kind: 'main', sha: args[2] });
    } else if (args.length === 4 && args[1] === 'pr' && /^[1-9][0-9]*$/.test(args[2]) && args[2] === args[2].trimEnd()) {
      gate = parseGateTarget({ kind: 'pr', sha: args[3], number: Number(args[2]) });
    }
  }
  if (args.length !== 0 && !resuming && !gate) {
    console.error('Usage: npm run day2 -- [resume <run-directory> | gate main <40-character-lowercase-sha> | gate pr <number> <40-character-lowercase-sha>]');
    throw new Error('Invalid workflow arguments');
  }
  const runDirectory = resuming ? resolve(args[1]) : mkdtempSync(join(tempRoot, prefix));
  assert.equal(dirname(runDirectory), tempRoot, 'Run directory must be directly under the system temp directory');
  assert.match(basename(runDirectory), /^driftguard-day2-[A-Za-z0-9]{6}$/);
  assert.ok(lstatSync(runDirectory).isDirectory() && realpathSync(runDirectory) === runDirectory);
  console.log(`Run directory: ${runDirectory}`);

  const fixture = join(runDirectory, 'fixture');
  const identityPath = join(runDirectory, 'run.json');
  const receiptPath = join(runDirectory, 'receipt.log');
  const checkpointPath = join(runDirectory, 'checkpoint.json');
  const savedIdentity = resuming ? readFileSync(regular(identityPath), 'utf8') : undefined;
  if (savedIdentity !== undefined) {
    const saved = record(JSON.parse(savedIdentity));
    if (saved && Object.hasOwn(saved, 'gate')) {
      gate = parseGateTarget(saved.gate);
      assert.ok(gate, 'Invalid gate target in run identity');
    }
  }
  const input = gate ? { runDirectory, gate } : { runDirectory };
  const identity = JSON.stringify({ format: 'driftguard-day2-v1', ...input });
  if (resuming) {
    assert.equal(savedIdentity, identity, 'Run identity mismatch');
    regular(receiptPath);
  } else {
    writeFileSync(identityPath, identity, { flag: 'wx', mode: 0o600 });
    writeFileSync(receiptPath, '', { flag: 'wx', mode: 0o600 });
    mkdirSync(fixture, { mode: 0o700 });
    for (const [name, content] of [['AGENTS.md', original], ['package.json', manifest], ['smoke.cjs', smoke]]) {
      writeFileSync(join(fixture, name), content, { flag: 'wx' });
    }
  }

  function log(message: string) {
    appendFileSync(regular(receiptPath), `${message}\n`);
    console.log(message);
  }

  function readFixture() {
    assert.ok(lstatSync(fixture).isDirectory() && realpathSync(fixture) === fixture, 'Invalid fixture directory');
    assert.deepEqual(readdirSync(fixture).sort(), files);
    const [instructions, pkg, test] = files.map(name => readFileSync(regular(join(fixture, name))));
    assert.ok(pkg.equals(Buffer.from(manifest)), 'Fixture package.json changed');
    assert.ok(test.equals(Buffer.from(smoke)), 'Fixture smoke.cjs changed');
    return instructions;
  }

  const scan = tool({
    name: 'scan', description: 'Find the fixture’s stale npm script reference',
    inputSchema: {},
    execute: () => {
      const instructions = readFixture();
      assert.ok(instructions.equals(Buffer.from(original)), 'Unexpected scan fixture instructions');
      const findings = auditNpmScripts(instructions.toString('utf8'), JSON.parse(manifest));
      assert.deepEqual(findings, [{ line: 3, script: staleScript }]);
      log(`Scan: line ${findings[0].line}, missing script ${findings[0].script}`);
      return findings[0].script;
    },
  });

  const repair = tool({
    name: 'repair', description: 'Ask Tirion to repair the single fixture instruction',
    inputSchema: { script: 'string' },
    execute: ({ script }: { script: string }) => {
      assert.equal(script, staleScript);
      const instructions = readFixture();
      if (resuming && instructions.equals(Buffer.from(repaired))) {
        log('Repair: requested bytes already present; skipped Tirion on resume');
        return 'ready';
      }
      assert.ok(instructions.equals(Buffer.from(original)), 'Unexpected repair fixture instructions');
      log('Repair: invoking Tirion');
      const result = spawnSync(resolve(homedir(), '.local', 'bin', 'tirion'), [
        '--prompt', 'In the current fixture directory, edit only AGENTS.md: replace the single backticked npm run test:old with npm run test. Preserve all other bytes. Do not change any other file and do not run commands.',
        '--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask',
      ], { cwd: fixture, shell: false, input: '', encoding: 'utf8', timeout: 120_000, maxBuffer: 1024 * 1024 });
      let report: Record<string, unknown> | undefined;
      try {
        report = record(JSON.parse(result.stdout ?? ''));
      } catch { /* Never log untrusted CLI output or parse errors. */ }
      const completed = record(report?.outcome)?.status === 'completed';
      const id = report?.session_id;
      const session_id = typeof id === 'string' && id.length === 21 && /^sess_[0-9a-f]{16}$/.test(id) ? id : undefined;
      const used = record(report?.tools);
      const tools = used && {
        calls: count(used.calls),
        successes: count(used.successes),
        errors: count(used.errors),
        denials: count(used.denials),
      };
      log(`Tirion: ${JSON.stringify({
        exit: result.status,
        outcome: { status: completed ? 'completed' : 'not completed' },
        session_id,
        tools,
        model_steps: count(report?.model_steps),
      })}`);
      assert.ok(!result.error && result.status === 0 && completed, 'Tirion did not complete successfully');
      return 'ready';
    },
  });

  const verify = tool({
    name: 'verify', description: 'Independently verify fixture bytes, audit and execute the test',
    inputSchema: { repair: 'string' },
    execute: ({ repair }: { repair: string }) => {
      assert.equal(repair, 'ready');
      const instructions = readFixture();
      assert.ok(instructions.equals(Buffer.from(repaired)), 'AGENTS.md differs from the exact expected repair');
      assert.deepEqual(auditNpmScripts(instructions.toString('utf8'), JSON.parse(manifest)), []);
      const npmExecPath = process.env.npm_execpath;
      assert.ok(npmExecPath && isAbsolute(npmExecPath), 'Expected an absolute npm_execpath from npm run day2');
      const npmCliPath = realpathSync(npmExecPath);
      assert.ok(basename(npmCliPath) === 'npm-cli.js' && lstatSync(npmCliPath).isFile(), 'Expected a regular npm-cli.js file');
      const path = [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter);
      const result = spawnSync(process.execPath, [npmCliPath, 'run', 'test'], {
        cwd: fixture, shell: false, input: '', encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
        env: { ...process.env, PATH: path },
      });
      const markerPresent = (result.stdout ?? '').split(/\r?\n/).includes(marker);
      log(`Verify: zero findings; npm exit=${result.status}; marker present=${markerPresent}`);
      assert.ok(!result.error && result.status === 0, 'Fixture test failed');
      assert.ok(markerPresent, 'Fixture test marker missing');
      return marker;
    },
  });

  const target = gate;
  const gatekeeper = target && tool({
    name: 'gatekeeper', description: 'Require a passing public quality gate for this exact commit',
    inputSchema: { receipt: 'string' },
    execute: async ({ receipt }: { receipt: string }) => {
      assert.equal(receipt, marker, 'Expected the verified smoke receipt');
      const result = await checkGate(target);
      log(`Gatekeeper: ${JSON.stringify({ target, ...result })}`);
      if (result.verdict !== 'pass') throw new Error(`Quality gate ${result.verdict}: ${result.evidence.status}`);
      return marker;
    },
  });

  const { workflow } = defineWorkflow({ name: gatekeeper ? 'driftguard-day3-gated' : 'driftguard-day2', steps: [
    inputStep(),
    toolStep('scan', scan, { arguments: {} }),
    toolStep('repair', repair, { arguments: { script: '{{nodes.scan.content}}' } }),
    toolStep('verify', verify, { arguments: { repair: '{{nodes.repair.content}}' } }),
    ...(gatekeeper ? [toolStep('gatekeeper', gatekeeper, { arguments: { receipt: '{{nodes.verify.content}}' } })] : []),
    outputStep('final', { inputFrom: gatekeeper ? 'nodes.gatekeeper.content' : 'nodes.verify.content' }),
  ] });
  const { runtime } = createOmega({ tools: gatekeeper ? [scan, repair, verify, gatekeeper] : [scan, repair, verify] });
  const runner = new AgentWorkflowRunner({ runtime, onEvent(event) {
    if (event.kind !== 'workflow.checkpointed') return;
    const scratch = mkdtempSync(join(runDirectory, '.checkpoint-'));
    const temporary = join(scratch, 'checkpoint.json');
    writeFileSync(temporary, JSON.stringify(event.checkpoint), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, checkpointPath);
    // The scratch directory is empty after publishing the checkpoint.
    rmdirSync(scratch);
  } });

  function finished(checkpoint: unknown) {
    const saved = record(checkpoint);
    const state = record(saved?.state);
    assert.ok(state, 'Invalid checkpoint state');
    assert.deepEqual(state.input, input, 'Checkpoint input does not match this generated run');
    const completed = saved?.completedNodeIds;
    return saved?.phase === 'finished'
      && Array.isArray(completed) && completed.includes('final')
      && (!gatekeeper || completed.includes('gatekeeper'))
      && record(state.nodes)?.final === marker;
  }

  try {
    let run;
    if (resuming) {
      const instructions = readFixture();
      const checkpoint = JSON.parse(readFileSync(regular(checkpointPath), 'utf8'));
      if (finished(checkpoint) && instructions.equals(Buffer.from(repaired))) {
        log('Final run status: succeeded');
        return;
      }
      run = await runner.resume(workflow, { input }, { checkpoint });
    } else {
      run = await runner.run(workflow, { input });
    }
    const succeeded = run.status === 'succeeded';
    const markerMatches = run.output === marker;
    if (succeeded && markerMatches) {
      if (gatekeeper) {
        const checkpoint = JSON.parse(readFileSync(regular(checkpointPath), 'utf8'));
        assert.ok(finished(checkpoint), 'Gated workflow did not finish with a final checkpoint');
      }
      log('Final run status: succeeded');
    } else {
      log(`Final run status: failed (runner succeeded=${succeeded}; marker matches=${markerMatches})`);
      process.exitCode = 1;
    }
  } catch (error) {
    appendFileSync(regular(receiptPath), 'Final run status: failed\n');
    throw error;
  }
}

try {
  await main();
} catch {
  // Do not dump child output, checkpoint content, assertion payloads or config.
  console.error('Final run status: failed');
  process.exitCode = 1;
}
