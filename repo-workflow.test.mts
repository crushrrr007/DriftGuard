import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { decideRename, headRevision, readRenameHistory } from './rename-history.mts';
import { finalize } from './run-unattended.mts';
import { structuredMorningReport } from './reporter.mts';
import { gateRepair } from './repo-workflow.mts';

const script = new URL('./repo-workflow.mts', import.meta.url);
const body = 'node --test sum.test.mjs';
const oldScripts = { 'test:unit': body, lint: 'node --check sum.mjs && node --check sum.test.mjs' };
const newScripts = { 'test:fast': body, 'lint:source': 'node --check sum.mjs', 'lint:tests': 'node --check sum.test.mjs' };

function fixture(t: TestContext, doc: string, before = oldScripts, after = newScripts) {
  const base = mkdtempSync(join(tmpdir(), 'driftguard-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  const home = join(base, 'home');
  const bin = join(home, '.local', 'bin');
  const calls = join(home, 'calls');
  mkdirSync(repo);
  mkdirSync(bin, { recursive: true });
  const double = join(bin, 'tirion');
  // Test double implements just the headless protocol. Production has no test-mode switch.
  writeFileSync(double, `#!${process.execPath}
const fs = require('node:fs');
if (fs.existsSync(${JSON.stringify(join(home, 'interrupt'))})) {
  fs.unlinkSync(${JSON.stringify(join(home, 'interrupt'))});
  process.kill(process.ppid, 'SIGKILL');
  process.exit(0);
}
const prompt = process.argv[process.argv.indexOf('--prompt') + 1];
const edits = JSON.parse(prompt.match(/edits (\\[.*\\])\\. Preserve/)[1]);
const file = 'instruction-excerpts.md';
const original = fs.readFileSync(file, 'utf8');
const lines = original.split('\\n');
for (const [line, old, target] of edits) lines[line - 1] = lines[line - 1].replace(old, target);
fs.appendFileSync(${JSON.stringify(calls)}, original + '---\\n');
fs.writeFileSync(file, lines.join('\\n') + (process.env.DRIFTGUARD_BAD_PATCH ? 'extra\\n' : ''));
console.log(JSON.stringify({ outcome: { status: 'completed' }, model_steps: 1 }));
`);
  chmodSync(double, 0o700);
  const agents = join(repo, 'AGENTS.md');
  const manifest = join(repo, 'package.json');
  function git(...args: string[]) {
    const result = spawnSync('git', ['-c', 'user.name=DriftGuard Test', '-c', 'user.email=test@example.invalid',
      '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  git('init', '-q');
  writeFileSync(agents, doc);
  writeFileSync(manifest, JSON.stringify({ scripts: before }));
  writeFileSync(join(repo, 'sum.test.mjs'), "import assert from 'node:assert/strict'; assert.equal(2 + 3, 5);\n");
  git('add', 'AGENTS.md', 'package.json', 'sum.test.mjs');
  git('commit', '-qm', 'Add scripts and instructions');
  writeFileSync(manifest, JSON.stringify({ scripts: after }));
  git('commit', '--allow-empty', '-qam', 'Change scripts');
  function run(args: string[], env: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(process.execPath, [script.pathname, ...args], {
      encoding: 'utf8', timeout: 15_000, env: { ...process.env, HOME: home, ...env },
    });
    assert.ifError(result.error);
    const dir = result.stderr.match(/^Run directory: (.+)$/m)?.[1];
    if (dir) t.after(() => rmSync(dir, { recursive: true, force: true }));
    if (result.signal === 'SIGKILL' && dir) return { code: null, report: { status: 'killed', runDirectory: dir } };
    return { code: result.status, report: JSON.parse(result.stdout) };
  }
  function interrupt(...mappings: string[]) {
    writeFileSync(join(home, 'interrupt'), '');
    const killed = run(['repair', repo, ...mappings]);
    assert.equal(killed.report.status, 'killed');
    const job = killed.report.runDirectory;
    const saved = JSON.parse(readFileSync(join(job, 'checkpoint.json'), 'utf8'));
    assert.deepEqual(saved.completedNodeIds, ['input', 'scan']);
    assert.deepEqual(saved.nextNodeIds, ['repair']);
    assert.ok(!existsSync(join(job, 'patch.json')));
    return job as string;
  }
  return { repo, agents, manifest, calls, run, git, interrupt };
}

test('uses the unique rename, leaves the lint split alone, and resumes after apply in a fresh process', t => {
  const doc = '\uFEFF# Unicode 🦉\r\nRun `npm run "test:unit"` before submitting changes.\r\nRun `npm run lint` before opening a PR.\r\n';
  const { repo, agents, run, calls } = fixture(t, doc);
  const paused = run(['repair', repo, '--stop-after-apply']);
  assert.equal(paused.code, 75, JSON.stringify(paused.report));
  assert.equal(paused.report.status, 'paused');
  assert.match(paused.report.decisions[1].reason, /No identical/);
  const job = paused.report.runDirectory;
  const checkpoint = () => JSON.parse(readFileSync(join(job, 'checkpoint.json'), 'utf8'));
  const effect = () => readFileSync(join(job, 'applied.json'), 'utf8');
  assert.ok(checkpoint().completedNodeIds.includes('apply'));
  assert.ok(!checkpoint().completedNodeIds.includes('verify'));
  assert.equal(readFileSync(agents, 'utf8'), doc.replace('test:unit', 'test:fast'));
  assert.equal(readFileSync(calls, 'utf8'), '`npm run "test:unit"`\n---\n');
  const applied = effect();
  const after = lstatSync(agents, { bigint: true });
  const resumed = run(['resume', job]);
  assert.equal(resumed.report.status, 'applied', JSON.stringify(resumed));
  assert.equal(checkpoint().phase, 'finished');
  assert.ok(checkpoint().completedNodeIds.includes('verify'));
  assert.equal(run(['resume', job]).code, 0);
  assert.equal(run(['repair', repo]).report.status, 'needs-review');
  assert.equal(effect(), applied);
  assert.equal(lstatSync(agents, { bigint: true }).ino, after.ino);
  assert.equal(lstatSync(agents, { bigint: true }).mtimeNs, after.mtimeNs);
  assert.equal(readFileSync(calls, 'utf8'), '`npm run "test:unit"`\n---\n');
  writeFileSync(agents, 'Unexpected edit\n');
  assert.equal(run(['resume', job]).report.status, 'blocked');
  assert.equal(readFileSync(agents, 'utf8'), 'Unexpected edit\n');
});

test('clean and unsafe inputs never call Tirion', t => {
  const clean = fixture(t, 'Run `npm run test:fast`.\n');
  assert.equal(clean.run(['repair', clean.repo]).report.status, 'no-op');
  assert.ok(!existsSync(clean.calls));
  const unsafe = fixture(t, 'Run `npm run test:unit` in another workspace.\n');
  assert.equal(unsafe.run(['repair', unsafe.repo]).report.status, 'needs-review');
  assert.ok(!existsSync(unsafe.calls));
  const swapped = fixture(t, 'Run `npm run test:unit`.\n');
  rmSync(swapped.agents);
  symlinkSync(swapped.manifest, swapped.agents);
  assert.equal(swapped.run(['repair', swapped.repo]).report.status, 'blocked');
  assert.ok(!existsSync(swapped.calls));
});

test('explicit mappings still work and a non-exact Tirion patch is never installed', t => {
  const doc = 'Run npm run lint.\n';
  const { repo, agents, run } = fixture(t, doc);
  assert.equal(run(['repair', repo, 'lint=lint:source'], { DRIFTGUARD_BAD_PATCH: '1' }).report.status, 'blocked');
  assert.equal(readFileSync(agents, 'utf8'), doc);
  assert.equal(run(['repair', repo, 'lint=lint:source']).report.status, 'applied');
  assert.equal(readFileSync(agents, 'utf8'), 'Run npm run lint:source.\n');
});

test('gate uses only the exact verified child and never queries for unrelated commits', async t => {
  const { repo, agents, manifest, run, git } = fixture(t, 'Run `npm run test:unit`.\nRun `npm run lint`.\n');
  const source = headRevision(repo)!;
  const binding = { owner: 'Example', repository: 'demo', sonarProject: 'example:demo' };
  const paused = run(['repair', repo, '--stop-after-apply']);
  const job = paused.report.runDirectory;
  const target = (sha = headRevision(repo)!) => ({ kind: 'pr', number: 7, sha });
  let published: string;
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === 'https://sonarcloud.io/api/project_pull_requests/list?project=example%3Ademo') {
      return Response.json({ pullRequests: [{ key: '7', commit: { sha: published },
        analysisDate: '2026-12-18T00:00:00Z', status: { qualityGateStatus: 'OK' } }] });
    }
    assert.equal(url, 'https://api.github.com/repos/Example/demo/pulls/7');
    return Response.json({ head: { sha: published }, base: { ref: 'main' } });
  });
  await assert.rejects(gateRepair(job, target(), binding), /finished/);
  assert.equal(run(['resume', job]).code, 0);
  const approved = readFileSync(agents);
  git('checkout', '-qb', 'extra');
  writeFileSync(join(repo, 'extra.txt'), 'unrelated\n');
  git('add', 'AGENTS.md', 'extra.txt');
  git('commit', '-qm', 'Unrelated addition');
  await assert.rejects(gateRepair(job, target(), binding), /outside/);
  git('checkout', '-qb', 'wrong-bytes', source);
  writeFileSync(agents, Buffer.concat([approved, Buffer.from('unapproved\n')]));
  git('commit', '-qam', 'Wrong instructions');
  await assert.rejects(gateRepair(job, target(), binding), /bytes or manifest/);
  git('checkout', '-qb', 'manifest-change', source);
  writeFileSync(agents, approved);
  writeFileSync(manifest, '{}\n');
  git('commit', '-qam', 'Changes manifest');
  await assert.rejects(gateRepair(job, target(), binding), /outside/);
  git('checkout', '-qb', 'exact', source);
  writeFileSync(agents, approved);
  git('commit', '-qam', 'Exact repair');
  published = headRevision(repo)!;
  git('commit', '--allow-empty', '-qm', 'Grandchild');
  await assert.rejects(gateRepair(job, target(), binding), /direct/);
  await assert.rejects(gateRepair(job, target(published), { ...binding, owner: 'bad/owner' }), /binding/);
  assert.equal(fetch.mock.callCount(), 0);
  const head = headRevision(repo);
  writeFileSync(agents, 'Uncommitted working file\n');
  assert.equal((await gateRepair(job, target(published), binding)).gate.verdict, 'pass');
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(headRevision(repo), head);
  assert.equal(readFileSync(agents, 'utf8'), 'Uncommitted working file\n');
  const cli = spawnSync(process.execPath, [script.pathname, 'gate', job, '--authorized-published',
    binding.owner, binding.repository, binding.sonarProject, 'pr', head!, '7'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(cli.status, 2);
  assert.match(JSON.parse(cli.stdout).error, /direct/);
});

test('disposable sample reproduces the rename, abstention and before/after test', t => {
  const generated = spawnSync(process.execPath, [new URL('./make-disposable-sample.mts', import.meta.url).pathname],
    { encoding: 'utf8', timeout: 5000 });
  assert.equal(generated.status, 0, generated.stderr);
  const repo = generated.stdout.trim();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' }).stdout.trim();
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
  assert.equal(git('status', '--porcelain'), '');
  const history = readRenameHistory(repo, readFileSync(join(repo, 'package.json')), readFileSync(join(repo, 'AGENTS.md')));
  assert.equal(decideRename(history, 'test:unit').target, 'test:fast');
  assert.match(decideRename(history, 'lint').reason!, /No identical/);
  // Let the nested Node test runner emit its normal standalone output.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const npm = (name: string) => spawnSync('npm', ['--ignore-scripts', 'run', name],
    { cwd: repo, env, encoding: 'utf8', timeout: 5000 });
  assert.match(npm('test:unit').stderr, /Missing script/);
  const result = npm('test:fast');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /adds two numbers/);
});

test('history requires exact bodies, matching lifecycle hooks and no aliases in either revision', () => {
  const decide = (before: Record<string, string>, after: Record<string, string>) =>
    decideRename({ oldScripts: before, newScripts: after, revision: 'head', parent: 'parent' }, 'old');
  const hook = 'node prepare.mjs';
  assert.equal(decide({ old: body, preold: hook, postold: hook }, { next: body, prenext: hook, postnext: hook }).target, 'next');
  assert.match(decide({ old: body, preold: hook }, { next: body }).reason!, /Lifecycle/);
  assert.match(decide({ old: body }, { next: body, postnext: hook }).reason!, /Lifecycle/);
  assert.match(decide({ old: body, alias: body }, { next: body }).reason!, /aliases/);
  assert.match(decide({ old: body }, { next: body, rival: body }).reason!, /aliases/);
  assert.match(decide({ old: body }, { next: body + ' ' }).reason!, /No identical/);
  assert.match(decide({ old: 'echo $npm_lifecycle_event' }, { next: 'echo $npm_lifecycle_event' }).reason!, /Unsafe/);
});

test('SIGKILL before patch preserves explicit approvals and rejects changed inputs before retry', t => {
  const doc = 'Run npm run lint.\n';
  const f = fixture(t, doc);
  const job = f.interrupt('lint=lint:source');
  writeFileSync(f.agents, doc + 'manual change\n');
  assert.equal(f.run(['resume', job]).code, 2);
  assert.ok(!existsSync(f.calls));
  writeFileSync(f.agents, doc);
  const resumed = f.run(['resume', job]);
  assert.equal(resumed.code, 0, JSON.stringify(resumed));
  assert.equal(readFileSync(f.agents, 'utf8'), 'Run npm run lint:source.\n');
});

test('missing patch after completed repair cannot trigger a second model call', t => {
  const f = fixture(t, 'Run `npm run test:unit`.\n');
  const job = f.run(['repair', f.repo, '--stop-after-apply']).report.runDirectory;
  const proof = join(job, 'patch.json');
  assert.ok(JSON.parse(readFileSync(proof, 'utf8')).tirion);
  rmSync(proof);
  assert.equal(f.run(['resume', job]).code, 2);
  assert.equal(readFileSync(f.calls, 'utf8'), '`npm run test:unit`\n---\n');
});

test('SIGKILL → Omega resume → exact commit → npm → simulated Sonar → morning report', async t => {
  const f = fixture(t, 'Run `npm run test:unit`.\nRun `npm run lint`.\n',
    { ...oldScripts, 'test:unit': 'node sum.test.mjs' },
    { ...newScripts, 'test:fast': 'node sum.test.mjs' });
  const job = f.interrupt();
  const path = join(job, 'checkpoint.json');
  const scanCheckpoint = readFileSync(path);
  const resumed = f.run(['resume', job]);
  assert.equal(resumed.code, 0, JSON.stringify(resumed));
  // A durable patch and effect can be ahead of Omega's last saved checkpoint.
  const finished = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(finished.phase, 'finished');
  writeFileSync(path, scanCheckpoint);
  const inode = lstatSync(f.agents).ino;
  assert.equal(f.run(['resume', job]).code, 0);
  assert.equal(lstatSync(f.agents).ino, inode);
  assert.equal(readFileSync(f.calls, 'utf8'), '`npm run test:unit`\n---\n');
  assert.equal(readFileSync(f.agents, 'utf8'), 'Run `npm run test:fast`.\nRun `npm run lint`.\n');
  f.git('commit', '-qm', 'Only verified instructions', '--', 'AGENTS.md');
  const sha = headRevision(f.repo)!;
  let status = 'OK';
  const requests = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (status === 'offline') throw new Error('offline');
    if (url === 'https://sonarcloud.io/api/project_analyses/search?project=sample&branch=main&ps=100') {
      return Response.json({ analyses: [{ revision: status === 'stale' ? '0'.repeat(40) : sha, key: 'test-analysis' }] });
    }
    assert.equal(url, 'https://sonarcloud.io/api/qualitygates/project_status?analysisId=test-analysis');
    return Response.json({ projectStatus: { status } });
  });
  const args = [job, '--authorized', f.repo, '--allow-test', 'test:fast', '--authorized-published',
    'Example', 'demo', 'sample', 'main', sha];
  for (const [response, expected, queries] of [['OK', 0, 2], ['ERROR', 1, 2], ['stale', 2, 1], ['offline', 2, 1]] as const) {
    status = response;
    const count = requests.mock.callCount();
    let log = '';
    const code = await finalize(args, event => {
      log += JSON.stringify({ v: 1, runId: 'local-test', ...event }) + '\n';
    });
    assert.equal(code, expected, log);
    assert.equal(requests.mock.callCount() - count, queries);
    const report = structuredMorningReport(log);
    assert.ok(report.includes(sha));
    assert.match(report, /Needs-review findings: 1/);
    assert.match(report, /Verified repairs: 1; verified test passes: 1/);
    assert.equal(report.includes('verified gate passes: 1'), expected === 0);
    assert.equal(report.includes('None verified.'), expected !== 0);
    assert.ok(!log.includes(f.repo) && !log.includes(job));
  }
  writeFileSync(f.agents, 'changed\n');
  await assert.rejects(finalize(args, () => {}), /clean/);
});

test('a failing repaired command prevents all Sonar requests', async t => {
  const f = fixture(t, 'Run `npm run test:unit`.\n', { 'test:unit': 'node missing.mjs' }, { 'test:fast': 'node missing.mjs' });
  const job = f.run(['repair', f.repo]).report.runDirectory;
  f.git('commit', '-qm', 'Exact repair', '--', 'AGENTS.md');
  const requests = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network'); });
  let log = '';
  const code = await finalize([job, '--authorized', f.repo, '--allow-test', 'test:fast', '--authorized-published',
    'Example', 'demo', 'sample', 'main', headRevision(f.repo)!], event => {
    log += JSON.stringify({ v: 1, runId: 'fail-test', ...event }) + '\n';
  });
  assert.equal(code, 1);
  assert.equal(requests.mock.callCount(), 0);
  assert.match(structuredMorningReport(log), /verified test passes: 0; verified gate passes: 0/);
});
