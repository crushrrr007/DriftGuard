import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdtempSync,
  openSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { auditNpmScripts, findStaleNpmScriptReferences } from './audit.mts';

class Blocked extends Error {}
function requireProof(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Blocked(message);
}

// Keep the BOM in the decoded text so offsets and re-encoding include it.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function decode(bytes: Buffer, label: string) {
  try { return utf8.decode(bytes); } catch { throw new Blocked(`${label} is not valid UTF-8`); }
}

function snapshot(path: string, label: string) {
  try {
    requireProof(lstatSync(path).isFile(), `${label} must be a regular nonsymlink file`);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      requireProof(stat.isFile(), `${label} must be a regular nonsymlink file`);
      const bytes = readFileSync(fd);
      const after = lstatSync(path, { bigint: true });
      requireProof(after.isFile() && sameFile(stat, after), `${label} changed while being read`);
      return { stat, bytes };
    } finally { closeSync(fd); }
  } catch (error) {
    if (error instanceof Blocked) throw error;
    throw new Blocked(`Cannot read ${label} as a regular nonsymlink file`);
  }
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function scanRepository(directory: string) {
  let root: string;
  try { root = realpathSync(directory); } catch { throw new Blocked('Cannot resolve repository directory'); }
  const rootStat = lstatSync(root, { bigint: true });
  requireProof(rootStat.isDirectory(), 'Expected a repository directory');
  const agentsPath = join(root, 'AGENTS.md');
  const manifestPath = join(root, 'package.json');
  const agents = snapshot(agentsPath, 'AGENTS.md');
  const pkg = snapshot(manifestPath, 'package.json');
  const text = decode(agents.bytes, 'AGENTS.md');
  const manifestText = decode(pkg.bytes, 'package.json');
  let manifest: unknown;
  try { manifest = JSON.parse(manifestText.startsWith('\uFEFF') ? manifestText.slice(1) : manifestText); }
  catch { throw new Blocked('package.json is not valid JSON'); }
  const manifestObject = record(manifest);
  requireProof(manifestObject, 'Manifest must be an object');
  const scripts = record(Object.hasOwn(manifestObject, 'scripts') ? manifestObject.scripts : {});
  requireProof(scripts, 'Manifest scripts must be an object');
  const findings = findStaleNpmScriptReferences(text, manifest);
  return { root, rootStat, agentsPath, manifestPath, agents, pkg, text, manifest, scripts, findings };
}

type Scan = ReturnType<typeof scanRepository>;
const simple = /^(?!-)[A-Za-z0-9:_.-]+(?![\s\S])/;
function parseMappings(args: string[]) {
  const mappings = new Map<string, string>();
  for (const arg of args) {
    const [old, target, ...extra] = arg.split('=');
    requireProof(!extra.length && target !== undefined && simple.test(old) && simple.test(target),
      'Expected mappings of the form old=new with simple script names');
    requireProof(!mappings.has(old), 'Duplicate mapping for a script');
    mappings.set(old, target);
  }
  return mappings;
}

function modelRepair(names: string[], targets: string[]): string[] {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'driftguard-repo-'));
  const document = join(directory, 'scripts.json');
  try {
    writeFileSync(document, JSON.stringify(names), { flag: 'wx', mode: 0o600 });
    const approved = names.map((name, i) => [name, targets[i]]);
    const result = spawnSync(resolve(homedir(), '.local', 'bin', 'tirion'), [
      '--prompt', `Edit only scripts.json in the current directory. Never run commands. Preserve its JSON array structure and order. Replace each original string once using these approved [old,new] pairs: ${JSON.stringify(approved)}`,
      '--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask',
    ], { cwd: directory, shell: false, input: '', encoding: 'utf8', timeout: 120_000,
      killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, env: { ...process.env, PWD: directory } });
    let status: unknown;
    try { status = record(record(JSON.parse(result.stdout ?? ''))?.outcome)?.status; }
    catch { /* Never emit raw child output. */ }
    requireProof(!result.error && result.status === 0 && status === 'completed', 'Tirion did not complete successfully');
    const output = decode(snapshot(document, 'generated scripts.json').bytes, 'generated scripts.json');
    let values: unknown;
    try { values = JSON.parse(output); } catch { throw new Blocked('Tirion output file is not valid JSON'); }
    requireProof(Array.isArray(values) && values.length === targets.length
      && targets.every((target, i) => values[i] === target), 'Tirion output does not match approved replacements');
    return values;
  } finally {
    // Only remove our document; never recursively delete unexpected child output.
    try { unlinkSync(document); } catch { /* Already absent or not a file. */ }
    try { rmdirSync(directory); } catch { /* Leave unexpected entries untouched. */ }
  }
}

function verifiedPatch(scan: Scan, replacements: Map<string, string>, approved: Map<string, string>) {
  const { text, findings, agents, manifest } = scan;
  const chunks: string[] = [];
  let cursor = 0;
  for (const { start, end, script } of findings) {
    const replacement = replacements.get(script);
    requireProof(replacement !== undefined && start >= cursor && text.slice(start, end) === script,
      'Invalid replacement or token range');
    chunks.push(text.slice(cursor, start), replacement);
    cursor = end;
  }
  chunks.push(text.slice(cursor));
  const candidate = Buffer.from(chunks.join(''), 'utf8');

  // Independently prove the result against the original bytes and the CLI mapping.
  const expected: Buffer[] = [];
  let byteCursor = 0;
  cursor = 0;
  for (const { start, end, script } of findings) {
    const tokenStart = byteCursor + Buffer.byteLength(text.slice(cursor, start));
    const token = Buffer.from(script);
    const tokenEnd = tokenStart + token.length;
    requireProof(agents.bytes.subarray(tokenStart, tokenEnd).equals(token), 'Original token bytes do not match');
    expected.push(agents.bytes.subarray(byteCursor, tokenStart), Buffer.from(approved.get(script)!));
    byteCursor = tokenEnd;
    cursor = end;
  }
  expected.push(agents.bytes.subarray(byteCursor));
  requireProof(candidate.equals(Buffer.concat(expected)), 'Patch differs from the exact approved byte edits');
  requireProof(auditNpmScripts(decode(candidate, 'candidate AGENTS.md'), manifest).length === 0,
    'Candidate still has stale npm script references');
  return candidate;
}

function applyPatch(scan: Scan, candidate: Buffer) {
  const lockPath = join(scan.root, '.driftguard-repair.lock');
  let lock: number;
  try { lock = openSync(lockPath, 'wx', 0o600); }
  catch { throw new Blocked('Cannot acquire repository repair lock'); }
  try {
    const temporary = join(scan.root, `.driftguard-${randomUUID()}.tmp`);
    const fd = openSync(temporary, 'wx', 0o600);
    let renamed = false;
    try {
      try {
        writeFileSync(fd, candidate);
        fchmodSync(fd, Number(scan.agents.stat.mode & 0o7777n));
      } finally { closeSync(fd); }

      const root = lstatSync(scan.root, { bigint: true });
      requireProof(root.isDirectory() && root.dev === scan.rootStat.dev && root.ino === scan.rootStat.ino
        && realpathSync(scan.root) === scan.root, 'Repository directory changed during repair');
      for (const [path, label, original] of [
        [scan.manifestPath, 'package.json', scan.pkg], [scan.agentsPath, 'AGENTS.md', scan.agents],
      ] as const) {
        const current = snapshot(path, label);
        requireProof(sameFile(original.stat, current.stat) && original.bytes.equals(current.bytes),
          `${label} changed during repair`);
      }
      renameSync(temporary, scan.agentsPath);
      renamed = true;
    } finally {
      if (!renamed) unlinkSync(temporary);
    }
  } finally {
    try { closeSync(lock); } finally { unlinkSync(lockPath); }
  }
}

async function runRepair(directory: string, approved: Map<string, string>) {
  const { AgentWorkflowRunner, createOmega, defineWorkflow, inputStep, outputStep, toolStep, tool } =
    await import('@future-agi/omega-core');
  let failure: string | undefined;
  let initial: Scan | undefined;
  let names: string[] = [];
  let targets: string[] = [];
  let replacements: Map<string, string> | undefined;
  function step<T>(fallback: string, execute: () => T): T {
    try { return execute(); } catch (error) {
      failure = error instanceof Blocked ? error.message : fallback;
      throw new Blocked(failure);
    }
  }
  const scan = tool({ name: 'scan', description: 'Scan the repository and validate the explicit mapping', inputSchema: {},
    execute: () => step('Repository scan failed', () => {
      const scanned = scanRepository(directory);
      initial = scanned;
      names = [...new Set(scanned.findings.map(({ script }) => script))];
      if (!names.length) return 'no-op';
      requireProof(approved.size === names.length && names.every(name => approved.has(name)),
        'Provide exactly one mapping for each distinct stale script');
      targets = names.map(name => approved.get(name)!);
      requireProof(targets.every(target => Object.hasOwn(scanned.scripts, target) && typeof scanned.scripts[target] === 'string'),
        'Each replacement must be an own string-valued script in package.json');
      return 'scan-ready';
    }),
  });
  const repair = tool({ name: 'repair', description: 'Request approved script names in an isolated document',
    inputSchema: { scan: 'string' }, execute: ({ scan }: { scan: string }) => step('Tirion repair failed', () => {
      if (scan === 'no-op' && initial?.findings.length === 0) return 'no-op';
      requireProof(scan === 'scan-ready' && initial && names.length, 'Missing scan receipt');
      const values = modelRepair(names, targets);
      replacements = new Map(names.map((name, i) => [name, values[i]]));
      return 'repair-ready';
    }),
  });
  const verify = tool({ name: 'verify-and-apply', description: 'Prove and atomically apply only approved token edits',
    inputSchema: { repair: 'string' }, execute: ({ repair }: { repair: string }) => step('Could not apply AGENTS.md repair', () => {
      if (repair === 'no-op' && initial?.findings.length === 0) return 'no-op';
      requireProof(repair === 'repair-ready' && initial && replacements, 'Missing verified model replacements');
      applyPatch(initial, verifiedPatch(initial, replacements, approved));
      return 'applied';
    }),
  });
  const { workflow } = defineWorkflow({ name: 'driftguard-repository-repair', steps: [
    inputStep(),
    toolStep('scan', scan, { arguments: {} }),
    toolStep('repair', repair, { arguments: { scan: '{{nodes.scan.content}}' } }),
    toolStep('verify', verify, { arguments: { repair: '{{nodes.repair.content}}' } }),
    outputStep('final', { inputFrom: 'nodes.verify.content' }),
  ] });
  const { runtime } = createOmega({ tools: [scan, repair, verify] });
  const runner = new AgentWorkflowRunner({ runtime });
  let run;
  try { run = await runner.run(workflow, { input: {} }); }
  catch { throw new Blocked(failure ?? 'Repository repair workflow failed'); }
  requireProof(initial && run.status === 'succeeded' && run.output === (initial.findings.length ? 'applied' : 'no-op'),
    failure ?? 'Repository repair workflow did not finish');
  return { status: run.output, findings: initial.findings };
}

async function main() {
  const [command, directory, ...args] = process.argv.slice(2);
  requireProof(directory && (command === 'repair' || (command === 'scan' && !args.length)),
    'Usage: node repo-workflow.mts scan <npm-repo-directory> | repair <npm-repo-directory> <old=new> [...]');
  const mappings = command === 'repair' ? parseMappings(args) : undefined;
  if (!mappings) {
    const { findings } = scanRepository(directory);
    console.log(JSON.stringify({ status: findings.length ? 'stale' : 'clean', findings }));
    process.exitCode = findings.length ? 1 : 0;
  } else {
    console.log(JSON.stringify(await runRepair(directory, mappings)));
  }
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    console.log(JSON.stringify({ status: 'blocked', error: error instanceof Blocked ? error.message : 'Repository workflow failed' }));
    process.exitCode = 2;
  }
}
