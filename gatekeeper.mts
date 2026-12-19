export type GateTarget = { kind: 'main'; sha: string } | { kind: 'pr'; sha: string; number: number };

export type GateBinding = { sonarProject: string; owner: string; repository: string };

type GateStatus = 'OK' | 'ERROR' | 'NONE' | 'unknown' | 'pending' | 'unavailable' | 'invalid' | 'head-mismatch' | 'base-mismatch';

type Evidence = {
  source: 'sonarcloud' | 'github';
  sha: string;
  status: GateStatus;
  analysisId?: string;
  analysisDate?: string;
  sonarStatus?: GateStatus;
};

export type GateResult = {
  verdict: 'pass' | 'fail' | 'blocked';
  evidence: Evidence;
};

const sonar = 'https://sonarcloud.io/api/';
const defaultBinding: GateBinding = {
  sonarProject: 'crushrrr007_DriftGuard', owner: 'crushrrr007', repository: 'DriftGuard',
};

export function parseBinding(value: unknown): GateBinding | undefined {
  const binding = record(value);
  if (!binding) return undefined;
  const { sonarProject, owner, repository } = binding;
  if (typeof sonarProject !== 'string' || !/^[A-Za-z0-9_.:-]+$/.test(sonarProject)
    || !/[A-Za-z_.:-]/.test(sonarProject) || sonarProject !== sonarProject.trimEnd()
    || typeof owner !== 'string' || !/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(owner)
    || owner.length > 39 || owner !== owner.trimEnd()
    || typeof repository !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(repository)
    || repository !== repository.trimEnd() || repository === '.' || repository === '..') return undefined;
  return { sonarProject, owner, repository };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isSha(value: unknown): value is string {
  return typeof value === 'string' && value.length === 40 && /^[0-9a-f]+$/.test(value);
}

export function parseGateTarget(value: unknown): GateTarget | undefined {
  const target = record(value);
  if (!target || !isSha(target.sha)) return undefined;
  if (target.kind === 'main') return { kind: 'main', sha: target.sha };
  if (target.kind === 'pr' && typeof target.number === 'number'
    && Number.isSafeInteger(target.number) && target.number > 0) {
    return { kind: 'pr', sha: target.sha, number: target.number };
  }
  return undefined;
}

async function get(url: string, accept = 'application/json'): Promise<unknown> {
  const response = await fetch(url, {
    method: 'GET', headers: { Accept: accept }, credentials: 'omit', redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('Public evidence request failed');
  return response.json();
}

function qualityStatus(value: unknown): GateStatus {
  if (value === 'OK' || value === 'ERROR' || value === 'NONE') return value;
  return typeof value === 'string' && value.length > 0 ? 'unknown' : 'invalid';
}

function analysisDate(value: unknown): string | undefined {
  return typeof value === 'string' && value === value.trimEnd()
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value)) ? value : undefined;
}

export async function checkGate(input: GateTarget, binding: GateBinding = defaultBinding): Promise<GateResult> {
  const target = parseGateTarget(input);
  if (!target) throw new Error('Invalid gate target');
  const parsed = parseBinding(binding);
  if (!parsed) throw new Error('Invalid gate binding');
  const project = encodeURIComponent(parsed.sonarProject);
  const github = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repository)}/pulls/`;
  const { sha } = target;
  let source: Evidence['source'] = 'sonarcloud';
  const analysis: Pick<Evidence, 'analysisId' | 'analysisDate' | 'sonarStatus'> = {};
  const result = (status: GateStatus): GateResult => ({
    verdict: status === 'OK' ? 'pass' : status === 'ERROR' ? 'fail' : 'blocked',
    evidence: { source, sha, status, ...analysis },
  });

  try {
    if (target.kind === 'main') {
      const list = record(await get(`${sonar}project_analyses/search?project=${project}&branch=main&ps=100`));
      if (!Array.isArray(list?.analyses)) return result('invalid');
      const match = record(list.analyses.find(item => record(item)?.revision === sha));
      if (!match) return result('pending');
      const id = match.key;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || id !== id.trimEnd()) {
        return result('invalid');
      }
      analysis.analysisId = id;
      const date = analysisDate(match.date);
      if (date) analysis.analysisDate = date;
      const gate = record(await get(`${sonar}qualitygates/project_status?analysisId=${encodeURIComponent(id)}`));
      return result(qualityStatus(record(gate?.projectStatus)?.status));
    }

    const list = record(await get(`${sonar}project_pull_requests/list?project=${project}`));
    if (!Array.isArray(list?.pullRequests)) return result('invalid');
    const match = record(list.pullRequests.find(item => record(item)?.key === String(target.number)));
    if (!match || record(match.commit)?.sha !== sha) return result('pending');
    const date = analysisDate(match.analysisDate);
    if (!date) return result('invalid');
    analysis.analysisDate = date;
    const status = qualityStatus(record(match.status)?.qualityGateStatus);
    analysis.sonarStatus = status;

    source = 'github';
    const pull = record(await get(`${github}${target.number}`, 'application/vnd.github+json'));
    const head = record(pull?.head)?.sha;
    const base = record(pull?.base)?.ref;
    if (!isSha(head) || typeof base !== 'string' || !base) return result('invalid');
    if (head !== sha) return result('head-mismatch');
    if (base !== 'main') return result('base-mismatch');
    source = 'sonarcloud';
    return result(status);
  } catch {
    // Do not expose response bodies, URLs from errors, or fetch internals.
    return result('unavailable');
  }
}
