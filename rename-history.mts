import { spawnSync } from 'node:child_process';
import { record } from './workflow-support.mts';

export const simpleScript = /^(?!-)[A-Za-z0-9:_.-]+(?![\s\S])/;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function git(root: string, ...args: string[]) {
  // Do not let caller Git overrides silently turn another repository into this package's history.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const result = spawnSync('/usr/bin/git', ['--no-replace-objects', '--no-lazy-fetch', ...args], {
    cwd: root, env, timeout: 5000, maxBuffer: 2 * 1024 * 1024, input: '',
  });
  return !result.error && result.status === 0 ? result.stdout : undefined;
}

export function headRevision(root: string) {
  if (git(root, 'rev-parse', '--show-toplevel')?.toString() !== `${root}\n`) return undefined;
  const head = git(root, 'rev-parse', '--verify', 'HEAD^{commit}')?.toString().trim();
  return head && oid.test(head) ? head : undefined;
}

export function readRenameHistory(root: string, manifestBytes: Buffer, instructions: Buffer) {
  const revision = headRevision(root);
  if (!revision) return { reason: 'No Git history for this root package' } as const;
  const commit = git(root, 'cat-file', 'commit', revision);
  const parents = commit?.toString().split('\n\n', 1)[0].split('\n')
    .filter(line => line.startsWith('parent ')).map(line => line.slice(7));
  if (parents?.length !== 1 || !oid.test(parents[0])) return { reason: 'HEAD has no unique parent' } as const;
  const [parent] = parents;
  const current = git(root, 'cat-file', 'blob', `${revision}:package.json`);
  const previous = git(root, 'cat-file', 'blob', `${parent}:package.json`);
  const currentDoc = git(root, 'cat-file', 'blob', `${revision}:AGENTS.md`);
  const previousDoc = git(root, 'cat-file', 'blob', `${parent}:AGENTS.md`);
  if (!current?.equals(manifestBytes) || !previous || !currentDoc?.equals(instructions)
    || !previousDoc?.equals(instructions)) {
    return { reason: 'The committed manifest or pre-existing instructions could not be matched to the checkout' } as const;
  }
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const before = record(JSON.parse(decoder.decode(previous)));
    const after = record(JSON.parse(decoder.decode(current)));
    const oldScripts = record(before?.scripts);
    const newScripts = record(after?.scripts);
    if (!before || !after || before.name !== after.name || Object.hasOwn(before, 'workspaces')
      || Object.hasOwn(after, 'workspaces') || !oldScripts || !newScripts
      || [...Object.values(oldScripts), ...Object.values(newScripts)].some(value => typeof value !== 'string')) {
      return { reason: 'Package identity, workspace scope or scripts are not supported' } as const;
    }
    return { revision, parent, oldScripts, newScripts } as const;
  } catch {
    return { reason: 'Invalid historical manifest' } as const;
  }
}

// Deliberately narrow: no shell expansion, control operators, interpreters' inline code, or indirect npm runs.
// Identical text is evidence, not a guarantee that an executable ignores its environment.
function comparable(body: unknown, old: string, target: string) {
  if (typeof body !== 'string' || !/^[A-Za-z0-9_./-]+(?: [A-Za-z0-9_./:-]+)*(?![\s\S])/.test(body)) return false;
  const [command, ...args] = body.split(' ');
  return !/^(?:npm|npx|yarn|pnpm|bun|env|eval|(?:ba|da|z|k|fi)?sh)$/.test(command.split('/').at(-1)!)
    && !args.some(arg => /^-(?:[cep]|-[a-z-]*(?:eval|print|command))$/.test(arg)
      || arg === old || arg === target || arg.includes('npm_lifecycle_event'));
}

export function decideRename(history: ReturnType<typeof readRenameHistory>, script: string) {
  if ('reason' in history) return { reason: history.reason };
  const { oldScripts, newScripts, revision, parent } = history;
  const body = Object.hasOwn(oldScripts, script) ? oldScripts[script] : undefined;
  if (typeof body !== 'string' || Object.hasOwn(newScripts, script)) return { reason: 'Script was not removed at HEAD' };
  const matching = (scripts: Record<string, unknown>) => Object.keys(scripts).filter(key => scripts[key] === body);
  const before = matching(oldScripts);
  const after = matching(newScripts);
  if (!after.length) return { reason: 'No identical replacement body (possibly a split or behavior change)' };
  if (before.length !== 1 || after.length !== 1 || Object.hasOwn(oldScripts, after[0])) {
    return { reason: 'Competing or pre-existing aliases for the script body' };
  }
  const [target] = after;
  if (!simpleScript.test(script) || !simpleScript.test(target) || !comparable(body, script, target)) {
    return { reason: 'Unsafe script name or body for autonomous repair' };
  }
  const own = (scripts: Record<string, unknown>, key: string) => Object.hasOwn(scripts, key) ? scripts[key] : undefined;
  // A hook is not a standalone rename candidate when npm still invokes it for an existing base script.
  for (const prefix of ['pre', 'post']) {
    if ((script.startsWith(prefix) && Object.hasOwn(oldScripts, script.slice(prefix.length)))
      || (target.startsWith(prefix) && Object.hasOwn(newScripts, target.slice(prefix.length)))) {
      return { reason: 'Script participates in another script’s lifecycle' };
    }
    const oldHook = own(oldScripts, prefix + script);
    const newHook = own(newScripts, prefix + target);
    if (oldHook !== newHook || (oldHook !== undefined && !comparable(oldHook, script, target))) {
      return { reason: 'Lifecycle hooks differ or cannot be safely compared' };
    }
  }
  return { target, revision, parent, evidence: 'Identical script body and equivalent pre/post hooks' };
}
