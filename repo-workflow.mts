import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdtempSync,
  openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findStaleNpmScriptReferences, parseFenceMarker } from './audit.mts';
import { checkGate, parseBinding, parseGateTarget } from './gatekeeper.mts';
import { decideRename, git, headRevision, readRenameHistory, simpleScript } from './rename-history.mts';
import { record, runTirion, saveJson, syncDirectory } from './workflow-support.mts';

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
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function parseMappings(args: string[]) {
  const mappings = new Map<string, string>();
  for (const arg of args) {
    const [old, target, ...extra] = arg.split('=');
    requireProof(!extra.length && target !== undefined && simpleScript.test(old) && simpleScript.test(target),
      'Expected mappings of the form old=new with simple script names');
    requireProof(!mappings.has(old), 'Duplicate mapping for a script');
    mappings.set(old, target);
  }
  return mappings;
}

type Edit = { offset: number; old: string; target: string };

function patch(bytes: Buffer, edits: Edit[], reverse = false) {
  const chunks: Buffer[] = [];
  let cursor = 0;
  let shift = 0;
  for (const { offset, old, target } of edits) {
    requireProof(simpleScript.test(old) && simpleScript.test(target) && old !== target && Number.isSafeInteger(offset), 'Invalid patch receipt');
    const start = offset + (reverse ? shift : 0);
    const [from, to] = reverse ? [target, old] : [old, target];
    requireProof(start >= cursor && bytes.subarray(start, start + from.length).equals(Buffer.from(from)), 'Patch token mismatch');
    chunks.push(bytes.subarray(cursor, start), Buffer.from(to));
    cursor = start + from.length;
    shift += target.length - old.length;
  }
  return Buffer.concat([...chunks, bytes.subarray(cursor)]);
}

type Finding = Scan['findings'][number];

function excerpt(scan: Scan, finding: Finding) {
  const { text } = scan;
  const { start, end, script } = finding;
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const lead = /npm[ \t]+run[ \t]+(['"]?)$/.exec(text.slice(lineStart, start));
  requireProof(lead && text.slice(start, end) === script && (!lead[1] || text[end] === lead[1]), 'Invalid command excerpt');
  return { before: lead[0] + script + lead[1], prefix: lead[0], quote: lead[1] };
}

function modelRepair(scan: Scan, selected: { finding: Finding; target: string }[]) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'driftguard-excerpt-'));
  const document = join(directory, 'instruction-excerpts.md');
  try {
    const snippets = selected.map(({ finding, target }) => ({ ...excerpt(scan, finding), target }));
    const render = (commands: string[]) => Buffer.from(commands.map(command => `\`${command}\`\n`).join(''));
    const original = render(snippets.map(({ before }) => before));
    const expected = render(snippets.map(({ prefix, quote, target }) => prefix + target + quote));
    writeFileSync(document, original, { flag: 'wx', mode: 0o600 });
    const approved = selected.map(({ finding, target }, i) => [i + 1, finding.script, target]);
    const { result, completed, report } = runTirion(directory,
      `Edit only instruction-excerpts.md. These are literal npm command excerpts, not commands to run. Apply the approved [line, old script token, new script token] edits ${JSON.stringify(approved)}. Preserve all other bytes. If you cannot safely apply the edits, leave the file unchanged.`,
      ['--allow-tool', 'read_slice', '--allow-tool', 'apply_patch', '--allow-tool', 'write_file', '--ephemeral']);
    requireProof(!result.error && result.status === 0 && completed, 'Tirion did not complete successfully');
    requireProof(readdirSync(directory).join() === basename(document)
      && snapshot(document, 'edited instruction excerpts').bytes.equals(expected), 'Tirion declined or did not produce the exact approved instruction edits');
    return { originalHash: hash(original), editedHash: hash(expected), modelSteps: typeof report?.model_steps === 'number' ? report.model_steps : null };
  } finally {
    // Only remove our document; never recursively delete unexpected child output.
    try { unlinkSync(document); } catch { /* Already absent or not a file. */ }
    try { rmdirSync(directory); } catch { /* Leave unexpected entries untouched. */ }
  }
}

function applyPatch(scan: Scan, candidate: Buffer, revision: string | null) {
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
        fchmodSync(fd, Number(scan.agents.stat.mode & 0o777n));
        fsyncSync(fd);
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
      requireProof(!revision || headRevision(scan.root) === revision, 'Git revision changed during repair');
      renameSync(temporary, scan.agentsPath);
      renamed = true;
      syncDirectory(scan.root);
    } finally {
      if (!renamed) unlinkSync(temporary);
    }
  } finally {
    try { closeSync(lock); } finally { unlinkSync(lockPath); }
  }
}

function fencedLines(text: string) {
  const lines = new Set<number>();
  let fence: string | undefined;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (fence) lines.add(index + 1);
    const parsed = parseFenceMarker(line);
    if (!parsed) continue;
    const { marker, trailing } = parsed;
    if (!fence) fence = marker;
    else if (marker[0] === fence[0] && marker.length >= fence.length && !trailing.trim()) fence = undefined;
  }
  return lines;
}

function planRepair(scan: Scan, approved: Map<string, string>) {
  const names = [...new Set(scan.findings.map(({ script }) => script))];
  if (approved.size && names.length) {
    requireProof(approved.size === names.length && names.every(name => approved.has(name)),
      'Provide exactly one mapping for each distinct stale script');
    requireProof([...approved.values()].every(target => Object.hasOwn(scan.scripts, target) && typeof scan.scripts[target] === 'string'),
      'Each replacement must be an own string-valued script in package.json');
  }
  const history = !approved.size && names.length ? readRenameHistory(scan.root, scan.pkg.bytes, scan.agents.bytes) : undefined;
  const fenced = fencedLines(scan.text);
  const decisions = scan.findings.map(finding => {
    if (approved.size) return { ...finding, target: approved.get(finding.script)! };
    const snippet = excerpt(scan, finding).before;
    const start = scan.text.lastIndexOf('\n', finding.start - 1) + 1;
    const end = scan.text.indexOf('\n', finding.end);
    const line = scan.text.slice(start, end < 0 ? undefined : end).trim();
    const command = `Run \`${snippet}\``;
    const tail = line.slice(command.length);
    if (fenced.has(finding.line) || !line.startsWith(command) || !/^(?:\.?| before [A-Za-z ]+\.?)$/.test(tail)
      || /\b(?:in|from|inside|under|within|directory|workspace|package)\b/i.test(tail)) {
      return { ...finding, reason: 'Instruction is not a simple root-scoped Run command' };
    }
    return { ...finding, ...decideRename(history!, finding.script) };
  });
  const selected = decisions.flatMap((decision, i) => decision.target
    ? [{ finding: scan.findings[i], target: decision.target }] : []);
  const edits = selected.map(({ finding, target }) => ({
    offset: Buffer.byteLength(scan.text.slice(0, finding.start)), old: finding.script, target,
  }));
  const revision = history && 'revision' in history ? history.revision : null;
  return { decisions, selected, edits, revision };
}

function identityOf(scan: Scan) {
  return { root: scan.root, device: String(scan.rootStat.dev), inode: String(scan.rootStat.ino),
    mode: String(scan.agents.stat.mode), manifestHash: hash(scan.pkg.bytes) };
}

function assertFindings(before: Buffer, after: Buffer, manifest: unknown, edits: Edit[]) {
  const text = decode(before, 'original instructions');
  const originals = findStaleNpmScriptReferences(text, manifest);
  const pending = originals.filter(finding => !edits.some(edit => edit.old === finding.script
    && edit.offset === Buffer.byteLength(text.slice(0, finding.start))));
  const remaining = findStaleNpmScriptReferences(decode(after, 'proposed instructions'), manifest);
  requireProof(edits.length === originals.length - pending.length && remaining.length === pending.length
    && remaining.every((finding, i) => finding.line === pending[i].line && finding.script === pending[i].script),
  'Patch did not repair exactly the approved references');
}

function privateJob(directory: string) {
  const runDirectory = resolve(directory);
  const stat = lstatSync(runDirectory);
  requireProof(dirname(runDirectory) === realpathSync(tmpdir()) && /^driftguard-job-[A-Za-z0-9]{6}$/.test(basename(runDirectory))
    && stat.isDirectory() && (stat.mode & 0o777) === 0o700 && stat.uid === process.getuid?.()
    && realpathSync(runDirectory) === runDirectory, 'Invalid private run directory');
  return runDirectory;
}

function jobInput(directory: string) {
  return { job: basename(directory), format: 'driftguard-repository-v1' };
}

function readJson(path: string) {
  return JSON.parse(decode(snapshot(path, basename(path)).bytes, basename(path)));
}

export function verifiedCommit(directory: string, targetInput: unknown, bindingInput: unknown) {
  const target = parseGateTarget(targetInput);
  const binding = parseBinding(bindingInput);
  requireProof(target && binding, 'Invalid gate target or binding');
  const job = privateJob(directory);
  const saved = snapshot(join(job, 'patch.json'), 'patch receipt').bytes;
  const proposal = JSON.parse(decode(saved, 'patch receipt'));
  const digest = hash(saved);
  const effect = readJson(join(job, 'applied.json'));
  const checkpoint = readJson(join(job, 'checkpoint.json'));
  const nodes = checkpoint.state?.nodes;
  requireProof(proposal.job === basename(job) && Array.isArray(proposal.edits) && proposal.edits.length > 0
    && proposal.tirion && parseGateTarget({ kind: 'main', sha: proposal.revision })
    && effect.patchHash === digest && effect.afterHash === proposal.afterHash && typeof effect.appliedAt === 'string'
    && checkpoint.phase === 'finished' && Array.isArray(checkpoint.completedNodeIds)
    && JSON.stringify(checkpoint.state?.input) === JSON.stringify(jobInput(job))
    && ['scan', 'repair', 'apply', 'verify'].every(stage => checkpoint.completedNodeIds.includes(stage)
      && nodes?.[stage]?.content === (stage === 'scan' ? (proposal.scanHash ?? proposal.beforeHash) : digest))
    && nodes?.final === digest, 'Expected a finished, verified repair with a saved source revision');

  const root = lstatSync(proposal.root, { bigint: true });
  requireProof(root.isDirectory() && realpathSync(proposal.root) === proposal.root
    && String(root.dev) === proposal.device && String(root.ino) === proposal.inode,
  'Repository identity changed since repair');
  const source = proposal.revision;
  const commit = git(proposal.root, 'cat-file', 'commit', target.sha);
  const parents = commit?.toString().split('\n\n', 1)[0].split('\n').filter(line => line.startsWith('parent '));
  requireProof(parents?.length === 1 && parents[0] === `parent ${source}`, 'Published revision is not a direct, single-parent child of the saved source');

  // Compare root tree records (including mode and subtree object IDs), not working files or a text diff.
  function tree(revision: string) {
    const raw = git(proposal.root, 'ls-tree', '-z', revision);
    requireProof(raw, 'Cannot read commit tree');
    const entries = raw.toString('latin1').split('\0');
    const instructions = entries.find(entry => entry.slice(entry.indexOf('\t') + 1) === 'AGENTS.md');
    requireProof(entries.some(entry => /^100(?:644|755) blob [a-f0-9]{40}\tpackage\.json$/.test(entry)),
      'Expected regular committed package.json');
    requireProof(instructions && /^100(?:644|755) blob [a-f0-9]{40}\tAGENTS\.md$/.test(instructions),
      'Expected regular committed AGENTS.md');
    return { mode: instructions.slice(0, 6), rest: entries.filter(entry => entry !== instructions).join('\0') };
  }
  const beforeTree = tree(source);
  const afterTree = tree(target.sha);
  requireProof(beforeTree.mode === afterTree.mode && beforeTree.rest === afterTree.rest,
    'Published commit has changes outside the approved instruction bytes');
  const before = git(proposal.root, 'cat-file', 'blob', `${source}:AGENTS.md`);
  const after = git(proposal.root, 'cat-file', 'blob', `${target.sha}:AGENTS.md`);
  const manifest = git(proposal.root, 'cat-file', 'blob', `${target.sha}:package.json`);
  requireProof(before && after && manifest && hash(before) === proposal.beforeHash
    && hash(after) === proposal.afterHash && hash(manifest) === proposal.manifestHash
    && patch(before, proposal.edits).equals(after), 'Published instruction bytes or manifest do not match the verified repair');
  assertFindings(before, after, JSON.parse(decode(manifest, 'package.json').replace(/^\uFEFF/, '')), proposal.edits);
  const findings = findStaleNpmScriptReferences(decode(before, 'AGENTS.md'), JSON.parse(decode(manifest, 'package.json').replace(/^\uFEFF/, '')));
  return { sourceRevision: source, target, binding, root: proposal.root as string, digest, findings,
    edits: proposal.edits as Edit[], text: decode(before, 'AGENTS.md'), after, manifest };
}

export async function gateRepair(directory: string, targetInput: unknown, bindingInput: unknown) {
  const { sourceRevision, target, binding } = verifiedCommit(directory, targetInput, bindingInput);
  return { sourceRevision, target, binding, tests: 'not-run', gate: await checkGate(target, binding) };
}

async function runRepair(directory: string, approved: Map<string, string>, stop: boolean, resuming: boolean) {
  const { AgentWorkflowRunner, createOmega, defineWorkflow, inputStep, outputStep, toolStep, tool } =
    await import('@future-agi/omega-core');
  type Checkpoint = import('@future-agi/omega-core').AgentWorkflowCheckpoint;
  const temp = realpathSync(tmpdir());
  const runDirectory = privateJob(resuming ? directory : mkdtempSync(join(temp, 'driftguard-job-')));
  if (!resuming) console.error(`Run directory: ${runDirectory}`);
  const scanPath = join(runDirectory, 'scan.json');
  const proposalPath = join(runDirectory, 'patch.json');
  const effectPath = join(runDirectory, 'applied.json');
  const checkpointPath = join(runDirectory, 'checkpoint.json');
  const input = jobInput(runDirectory);
  let failure: string | undefined;
  let initial: Scan | undefined;
  let plan: ReturnType<typeof planRepair> | undefined;
  type Proposal = ReturnType<typeof identityOf> & {
    job: string; scanHash?: string; edits: Edit[]; revision: string | null; beforeHash: string; afterHash: string;
    findings: Finding[]; decisions: ReturnType<typeof planRepair>['decisions'];
    tirion: ReturnType<typeof modelRepair> | null; preparedAt: string;
  };
  let proposal: Proposal;
  let digest: string;
  function scanReceipt(current: Scan, mappings: Map<string, string>) {
    const planned = planRepair(current, mappings);
    const receipt = { ...identityOf(current), job: input.job, beforeHash: hash(current.agents.bytes),
      head: headRevision(current.root) ?? null, mappings: [...mappings].map(([a,b]) => a + '=' + b),
      edits: planned.edits, revision: planned.revision };
    return { receipt, planned };
  }
  function loadProposal() {
    const saved = snapshot(proposalPath, 'patch receipt').bytes;
    proposal = JSON.parse(decode(saved, 'patch receipt'));
    requireProof(proposal.job === input.job && Array.isArray(proposal.edits) && Array.isArray(proposal.findings)
      && Array.isArray(proposal.decisions) && (proposal.edits.length > 0) === !!proposal.tirion, 'Invalid patch receipt');
    digest = hash(saved);
  }
  function effect() {
    const saved = readJson(effectPath);
    requireProof(saved.patchHash === digest && saved.afterHash === proposal.afterHash && typeof saved.appliedAt === 'string',
      'Mutation receipt does not match patch');
  }
  function reconcile() {
    const current = scanRepository(proposal.root);
    const identity = identityOf(current);
    requireProof(Object.entries(identity).every(([key, value]) => proposal[key as keyof Proposal] === value)
      && (!proposal.edits.length || current.agents.stat.nlink === 1n)
      && (!proposal.revision || headRevision(current.root) === proposal.revision), 'Repository identity, manifest, mode, or revision changed');
    const observed = hash(current.agents.bytes);
    requireProof(observed === proposal.beforeHash || observed === proposal.afterHash, 'Unexpected AGENTS.md bytes; not applying or verifying');
    const atAfter = observed === proposal.afterHash;
    const before = atAfter ? patch(current.agents.bytes, proposal.edits, true) : current.agents.bytes;
    const after = atAfter ? current.agents.bytes : patch(before, proposal.edits);
    requireProof(hash(before) === proposal.beforeHash && hash(after) === proposal.afterHash, 'Patch hash mismatch');
    assertFindings(before, after, current.manifest, proposal.edits);
    return { current, after, atAfter };
  }
  function verifyEffect() {
    requireProof(reconcile().atAfter, 'Expected applied instructions are absent');
    if (proposal.edits.length) effect();
    return digest;
  }
  function step(fallback: string, execute: () => string) {
    try { return execute(); } catch (error) {
      failure = error instanceof Blocked ? error.message : fallback;
      throw new Blocked(failure);
    }
  }
  const scan = tool({ name: 'scan', description: 'Read root instructions and decide from Git or explicit mappings', inputSchema: {},
    execute: () => step('Repository scan failed', () => {
      initial = scanRepository(directory);
      const { receipt, planned } = scanReceipt(initial, approved);
      plan = planned;
      saveJson(scanPath, receipt);
      return hash(Buffer.from(JSON.stringify(receipt)));
    }),
  });
  const repair = tool({ name: 'repair', description: 'Save a byte-proven isolated Tirion proposal', inputSchema: { scan: 'string' },
    execute: ({ scan }: { scan: string }) => step('Tirion proposal failed', () => {
      if (resuming && !initial) {
        requireProof(scan === (proposal.scanHash ?? proposal.beforeHash), 'Checkpoint scan does not match patch receipt');
        return digest;
      }
      requireProof(initial && plan && scan === hash(snapshot(scanPath, 'scan receipt').bytes), 'Missing scan proof');
      const after = patch(initial.agents.bytes, plan.edits);
      assertFindings(initial.agents.bytes, after, initial.manifest, plan.edits);
      requireProof(!plan.edits.length || (initial.agents.stat.nlink === 1n && !(initial.agents.stat.mode & 0o7000n)),
        'Refusing to replace hard-linked or special-mode instructions');
      const tirion = plan.edits.length ? modelRepair(initial, plan.selected) : null;
      saveJson(proposalPath, { ...identityOf(initial), job: input.job, edits: plan.edits,
        revision: plan.revision, findings: initial.findings, decisions: plan.decisions,
        beforeHash: hash(initial.agents.bytes), scanHash: scan, afterHash: hash(after), tirion, preparedAt: new Date().toISOString() } satisfies Proposal);
      loadProposal();
      return digest;
    }),
  });
  const apply = tool({ name: 'apply', description: 'Reconcile and atomically install the approved patch', inputSchema: { repair: 'string' },
    execute: ({ repair }: { repair: string }) => step('Could not apply AGENTS.md repair', () => {
      requireProof(repair === digest, 'Checkpoint repair does not match patch receipt');
      const { current, after, atAfter } = reconcile();
      if (!proposal.edits.length) return digest;
      if (existsSync(effectPath)) {
        effect();
        requireProof(atAfter, 'Previously applied instructions are absent');
      } else {
        if (!atAfter) {
          if (initial) {
            requireProof(sameFile(initial.agents.stat, current.agents.stat) && sameFile(initial.pkg.stat, current.pkg.stat),
              'Inputs changed since scan');
          }
          applyPatch(current, after, proposal.revision);
        }
        saveJson(effectPath, { patchHash: digest, afterHash: proposal.afterHash,
          appliedAt: new Date().toISOString(), reconciled: atAfter });
      }
      return digest;
    }),
  });
  const verify = tool({ name: 'verify', description: 'Check the applied hash, manifest, and remaining findings', inputSchema: { apply: 'string' },
    execute: ({ apply }: { apply: string }) => step('Repository verification failed', () => {
      requireProof(apply === digest, 'Checkpoint apply does not match patch receipt');
      return verifyEffect();
    }),
  });
  const { workflow } = defineWorkflow({ name: 'driftguard-repository-repair', steps: [
    inputStep(),
    toolStep('scan', scan, { arguments: {} }),
    toolStep('repair', repair, { arguments: { scan: '{{nodes.scan.content}}' } }),
    toolStep('apply', apply, { arguments: { repair: '{{nodes.repair.content}}' } }),
    toolStep('verify', verify, { arguments: { apply: '{{nodes.apply.content}}' } }),
    outputStep('final', { inputFrom: 'nodes.verify.content' }),
  ] });
  const { runtime } = createOmega({ tools: [scan, repair, apply, verify] });
  const runner = new AgentWorkflowRunner({ runtime, breakpoints: stop ? { before: ['verify'] } : undefined,
    onCheckpoint: checkpoint => saveJson(checkpointPath, checkpoint) });
  function report(paused = false) {
    const status = paused ? 'paused' : proposal.edits.length ? 'applied' : proposal.findings.length ? 'needs-review' : 'no-op';
    return { status, runDirectory, findings: proposal.findings, decisions: proposal.decisions, tests: 'not-run', gate: 'not-run' };
  }
  let checkpoint: Checkpoint | undefined;
  if (resuming) {
    checkpoint = readJson(checkpointPath) as Checkpoint;
    const nodes = checkpoint.state?.nodes;
    requireProof(checkpoint.state?.input && JSON.stringify(checkpoint.state.input) === JSON.stringify(input)
      && checkpoint.phase !== 'failed' && checkpoint.completedNodeIds.includes('scan')
      && typeof record(nodes?.scan)?.content === 'string', 'Invalid scan checkpoint');
    const scanHash = record(nodes.scan)?.content;
    if (existsSync(proposalPath)) {
      loadProposal();
      requireProof(scanHash === (proposal.scanHash ?? proposal.beforeHash), 'Scan and patch receipt differ');
    } else {
      requireProof(checkpoint.phase === 'after_superstep' && checkpoint.completedNodeIds.join() === 'input,scan'
        && checkpoint.nextNodeIds.join() === 'repair' && !existsSync(effectPath), 'Missing completed patch receipt');
      const bytes = snapshot(scanPath, 'scan receipt').bytes;
      requireProof(hash(bytes) === scanHash, 'Scan receipt differs from checkpoint');
      const saved = JSON.parse(decode(bytes, 'scan receipt'));
      initial = scanRepository(saved.root);
      const { receipt, planned } = scanReceipt(initial, parseMappings(saved.mappings));
      requireProof(JSON.stringify(receipt) === JSON.stringify(saved), 'Repository or plan changed since scan');
      plan = planned;
    }
    for (const stage of ['repair', 'apply', 'verify']) {
      if (checkpoint.completedNodeIds.includes(stage)) {
        requireProof(record(nodes?.[stage])?.content === digest, 'Checkpoint and patch receipt differ');
      }
    }
    if (checkpoint.phase === 'finished') {
      requireProof(checkpoint.completedNodeIds.includes('verify') && nodes?.final === digest, 'Invalid final checkpoint');
      verifyEffect();
      return report();
    }
  }
  let run;
  try { run = checkpoint ? await runner.resume(workflow, { input }, { checkpoint }) : await runner.run(workflow, { input }); }
  catch { throw new Blocked(failure ?? 'Repository repair workflow failed'); }
  const saved = readJson(checkpointPath) as Checkpoint;
  if (stop && run.status === 'waiting' && saved.completedNodeIds.includes('apply') && !saved.completedNodeIds.includes('verify')) {
    return report(true);
  }
  requireProof(run.status === 'succeeded' && run.output === digest && saved.phase === 'finished' && saved.state.nodes.final === digest,
    failure ?? 'Repository repair workflow did not finish');
  return report();
}

async function main() {
  const [command, directory, ...args] = process.argv.slice(2);
  if (command === 'gate') {
    const [authorization, owner, repository, sonarProject, kind, sha, number] = args;
    requireProof(directory && authorization === '--authorized-published'
      && ((kind === 'main' && args.length === 6)
        || (kind === 'pr' && args.length === 7 && /^[1-9][0-9]*$/.test(number))),
    'Usage: node repo-workflow.mts gate <run-directory> --authorized-published <owner> <repository> <sonar-project> main <sha> | pr <sha> <number>');
    const report = await gateRepair(directory, { kind, sha, number: Number(number) }, { owner, repository, sonarProject });
    console.log(JSON.stringify(report));
    process.exitCode = report.gate.verdict === 'pass' ? 0 : report.gate.verdict === 'fail' ? 1 : 2;
    return;
  }
  requireProof(directory && (command === 'repair' || ((command === 'scan' || command === 'resume') && !args.length)),
    'Usage: node repo-workflow.mts scan <repo> | repair <repo> [--stop-after-apply | --wait-after-apply] [old=new ...] | resume <run-directory>');
  if (command === 'scan') {
    const { findings } = scanRepository(directory);
    console.log(JSON.stringify({ status: findings.length ? 'stale' : 'clean', findings }));
    process.exitCode = findings.length ? 1 : 0;
  } else {
    const wait = args[0] === '--wait-after-apply';
    const pause = wait || args[0] === '--stop-after-apply';
    const report = await runRepair(directory, parseMappings(pause ? args.slice(1) : args), pause, command === 'resume');
    console.log(JSON.stringify(report));
    if (report.status === 'paused') {
      process.exitCode = 75;
      // The checkpoint is durable and applyPatch released the target lock before returning.
      if (wait) await delay(120_000);
    }
    if (report.status === 'needs-review') process.exitCode = 1;
  }
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    console.log(JSON.stringify({ status: 'blocked', error: error instanceof Blocked ? error.message : 'Repository workflow failed' }));
    process.exitCode = 2;
  }
}
