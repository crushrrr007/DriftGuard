import { spawnSync } from 'node:child_process';
import { closeSync, fsyncSync, mkdtempSync, openSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function syncDirectory(path: string) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function saveJson(path: string, value: unknown) {
  const directory = dirname(path);
  const scratch = mkdtempSync(join(directory, '.checkpoint-'));
  const temporary = join(scratch, 'checkpoint.json');
  try {
    writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temporary, path);
    rmdirSync(scratch);
    syncDirectory(directory);
  } catch (error) {
    // Preserve any unpublished scratch file for diagnosis; never remove unknown entries.
    throw error;
  }
}

export function runTirion(directory: string, prompt: string, restrictions: string[] = []) {
  const result = spawnSync(resolve(homedir(), '.local', 'bin', 'tirion'), [
    '--prompt', prompt, '--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask', ...restrictions,
  ], { cwd: directory, shell: false, input: '', encoding: 'utf8', timeout: 120_000,
    killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, env: { ...process.env, PWD: directory } });
  let report: Record<string, unknown> | undefined;
  try { report = record(JSON.parse(result.stdout ?? '')); } catch { /* Never emit raw child output. */ }
  return { result, report, completed: record(report?.outcome)?.status === 'completed' };
}
