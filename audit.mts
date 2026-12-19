import { readFileSync } from 'node:fs';

interface Finding {
  line: number;
  script: string;
}

interface ReferenceFinding extends Finding {
  start: number;
  end: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Treat these local prose cues as reasons to abstain, not as a full Markdown or natural-language parser.
const clauseBoundary = /[.!?;](?=[ \t]|$)/;
const nonInstructionLead = /\b(?:do not|don['’]t|never|avoid|warning|not to|no longer|deprecated|obsolete|histor(?:y|ical(?:ly)?)|previous(?:ly)?|formerly|used to|old command)\b/i;
const nonInstructionTail = /^[ \t]+(?:(?:was|were|used to be)\b|(?:is|are)\s+(?:deprecated|obsolete|no longer\b|(?:the\s+)?(?:old|previous|legacy)\b)|(?:should|must)\s+not\b)/i;

export function parseFenceMarker(line: string) {
  const trimmed = line.trimStart();
  const marker = /^(?:`{3,}|~{3,})/.exec(trimmed)?.[0];
  if (!marker) return undefined;
  const trailing = trimmed.slice(marker.length);
  if (/[\r\n\u2028\u2029]/.test(trailing)) return undefined;
  return { marker, trailing };
}

export function findStaleNpmScriptReferences(instructions: string, manifest: unknown): ReferenceFinding[] {
  if (!isRecord(manifest)) throw new Error('Manifest must be an object');

  const scripts = Object.hasOwn(manifest, 'scripts') ? manifest.scripts : {};
  if (!isRecord(scripts)) throw new Error('Manifest scripts must be an object');

  const findings: ReferenceFinding[] = [];
  let offset = 0;
  let fence: string | undefined;
  // Match whole simple tokens only. Leave trailing punctuation outside quoted captures.
  const reference = /(?<![^\s`])npm[ \t]+run[ \t]+(?:'([A-Za-z0-9:_.-]+)'|"([A-Za-z0-9:_.-]+)"|([A-Za-z0-9:_.-]+))(?=$|\s|[.,;](?=$|\s)|`+(?=$|[\s.,;:!?)}\]]))/dg;
  for (const [index, line] of instructions.split(/\r?\n/).entries()) {
    const parsed = parseFenceMarker(line);
    if (parsed && (!fence || (parsed.marker[0] === fence[0] && parsed.marker.length >= fence.length && !parsed.trailing.trim()))) {
      fence = fence ? undefined : parsed.marker;
    } else {
      for (const match of line.matchAll(reference)) {
        let script = match[1] ?? match[2] ?? match[3];
        if (script.startsWith('-') || Object.hasOwn(scripts, script) && typeof scripts[script] === 'string') continue;
        const prefix = line.slice(0, match.index);
        const after = line.slice(match.index + match[0].length);
        const inlineCode = after.startsWith('`') || (prefix.match(/`+/g)?.length ?? 0) % 2 === 1;
        let [start, end] = (match.indices![1] ?? match.indices![2] ?? match.indices![3])!;
        if (!fence) {
          const lead = prefix.split(clauseBoundary).at(-1)!;
          const tail = after.replace(/^`+/, '').split(clauseBoundary, 1)[0];
          if (nonInstructionLead.test(lead) || nonInstructionTail.test(tail)) continue;
          // An exact manifest key wins. Otherwise only unwrap a single prose period.
          if (!inlineCode && match[3] && script.endsWith('.')) {
            if (!/[A-Za-z0-9_-]\.$/.test(script) || (after && !/^\s/.test(after))) continue;
            script = script.slice(0, -1);
            end--;
            if (Object.hasOwn(scripts, script) && typeof scripts[script] === 'string') continue;
          }
        }
        findings.push({ line: index + 1, script, start: offset + start, end: offset + end });
      }
    }
    offset += line.length;
    offset += instructions.startsWith('\r\n', offset) ? 2 : 1;
  }
  return findings;
}

export function auditNpmScripts(instructions: string, manifest: unknown): Finding[] {
  return findStaleNpmScriptReferences(instructions, manifest).map(({ line, script }) => ({ line, script }));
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
