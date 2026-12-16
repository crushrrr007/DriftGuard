import { readFileSync } from 'node:fs';

interface Finding {
  line: number;
  script: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function auditNpmScripts(instructions: string, manifest: unknown): Finding[] {
  if (!isRecord(manifest)) throw new Error('Manifest must be an object');

  const scripts = Object.hasOwn(manifest, 'scripts') ? manifest.scripts : {};
  if (!isRecord(scripts)) throw new Error('Manifest scripts must be an object');

  const findings: Finding[] = [];
  // Match whole simple tokens only; backticks can delimit Markdown code spans.
  const reference = /(?:^|[\s`])npm[ \t]+run[ \t]+(?:'([A-Za-z0-9:_.-]+)'|"([A-Za-z0-9:_.-]+)"|([A-Za-z0-9:_.-]+))(?=$|\s|`+(?=$|[\s.,;:!?)}\]]))/g;
  for (const [index, line] of instructions.split(/\r?\n/).entries()) {
    for (const match of line.matchAll(reference)) {
      const script = match[1] ?? match[2] ?? match[3];
      if (script.startsWith('-')) continue;
      if (!Object.hasOwn(scripts, script) || typeof scripts[script] !== 'string') {
        findings.push({ line: index + 1, script });
      }
    }
  }
  return findings;
}

if (import.meta.main) {
  try {
    const [instructionsPath, manifestPath, ...extra] = process.argv.slice(2);
    if (!instructionsPath || !manifestPath || extra.length) {
      throw new Error('Usage: node audit.mts <instructions> <package.json>');
    }
    const instructions = readFileSync(instructionsPath, 'utf8');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
    const findings = auditNpmScripts(instructions, manifest);
    console.log(JSON.stringify(findings));
    process.exitCode = findings.length ? 1 : 0;
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    process.exitCode = 2;
  }
}
