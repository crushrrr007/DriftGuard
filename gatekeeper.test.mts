import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { checkGate, type GateBinding, type GateTarget } from './gatekeeper.mts';

const sha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);
const date = '2026-12-18T06:54:21Z';
const main = { kind: 'main', sha } as const;
const pr = { kind: 'pr', sha, number: 7 } as const;
const binding: GateBinding = { sonarProject: 'example:app', owner: 'Example-org', repository: 'my.app' };
const sonar = 'https://sonarcloud.io/api/';
const mainList = `${sonar}project_analyses/search?project=example%3Aapp&branch=main&ps=100`;
const prList = `${sonar}project_pull_requests/list?project=example%3Aapp`;
const gateUrl = `${sonar}qualitygates/project_status?analysisId=exact-id`;
const github = 'https://api.github.com/repos/Example-org/my.app/pulls/7';
const pull = (head = sha, base = 'main') => ({ head: { sha: head }, base: { ref: base } });
const sonarPull = (status: unknown, revision = sha, analysisDate = date) => ({
  pullRequests: [{ key: '7', commit: { sha: revision }, analysisDate, status: { qualityGateStatus: status } }],
});

function mockFetch(t: TestContext, ...responses: unknown[]) {
  const calls: Array<{ url: string; options?: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    const response = responses[calls.length];
    calls.push({ url, options });
    if (response instanceof Error) throw response;
    return response instanceof Response ? response : Response.json(response);
  });
  return calls;
}

test('main selects the exact revision, queries its analysis ID, and preserves the default project', async t => {
  const calls = mockFetch(t, { analyses: [{ revision: otherSha, key: 'wrong-id' }, { revision: sha, key: 'exact-id', date }] },
    { projectStatus: { status: 'OK' } });
  assert.deepEqual(await checkGate(main), {
    verdict: 'pass', evidence: { source: 'sonarcloud', sha, status: 'OK', analysisId: 'exact-id', analysisDate: date },
  });
  assert.deepEqual(calls.map(call => call.url), [
    `${sonar}project_analyses/search?project=crushrrr007_DriftGuard&branch=main&ps=100`, gateUrl,
  ]);
});

test('PR checks both bound services before accepting a pass or fail', async t => {
  for (const [status, verdict] of [['OK', 'pass'], ['ERROR', 'fail']] as const) {
    await t.test(status, async t => {
      const calls = mockFetch(t, sonarPull(status), pull());
      assert.deepEqual(await checkGate(pr, binding), {
        verdict, evidence: { source: 'sonarcloud', sha, status, sonarStatus: status, analysisDate: date },
      });
      assert.deepEqual(calls.map(call => call.url), [prList, github]);
      assert.deepEqual(calls[1].options?.headers, { Accept: 'application/vnd.github+json' });
      assert.equal(calls[1].options?.credentials, 'omit');
      assert.equal(calls[1].options?.redirect, 'error');
    });
  }
});

test('pending, invalid, unavailable and mismatched evidence block readiness', async t => {
  const cases: Array<[string, GateTarget, string, string[], unknown[]]> = [
    ['main wrong SHA', main, 'pending', [mainList], [{ analyses: [{ revision: otherSha, key: 'wrong-id' }] }]],
    ['main malformed list', main, 'invalid', [mainList], [{ analyses: {} }]],
    ['main malformed analysis ID', main, 'invalid', [mainList], [{ analyses: [{ revision: sha, key: 'bad\n' }] }]],
    ['main unavailable', main, 'unavailable', [mainList], [new Response(null, { status: 503 })]],
    ['PR missing analysis', pr, 'pending', [prList], [{ pullRequests: [] }]],
    ['PR stale Sonar SHA', pr, 'pending', [prList], [sonarPull('OK', otherSha)]],
    ['PR malformed date', pr, 'invalid', [prList], [sonarPull('OK', sha, 'yesterday')]],
    ['PR missing status', pr, 'invalid', [prList, github], [sonarPull(null), pull()]],
    ['PR GitHub head differs', pr, 'head-mismatch', [prList, github], [sonarPull('OK'), pull(otherSha)]],
    ['PR GitHub base differs', pr, 'base-mismatch', [prList, github], [sonarPull('OK'), pull(sha, 'dev')]],
    ['PR GitHub malformed', pr, 'invalid', [prList, github], [sonarPull('OK'), pull('bad')]],
    ['PR GitHub unavailable', pr, 'unavailable', [prList, github], [sonarPull('OK'), new Error('private detail')]],
  ];
  for (const [name, target, status, urls, responses] of cases) {
    await t.test(name, async t => {
      const calls = mockFetch(t, ...responses);
      const result = await checkGate(target, binding);
      assert.equal(result.verdict, 'blocked');
      assert.equal(result.evidence.status, status);
      assert.equal(result.evidence.sha, sha);
      assert.deepEqual(calls.map(call => call.url), urls);
      assert.doesNotMatch(JSON.stringify(result), /private detail/);
    });
  }
});

test('rejects invalid targets and bindings without fetching or falling back', async t => {
  const calls = mockFetch(t);
  for (const invalid of [null, {}, { ...binding, sonarProject: '' }, { ...binding, sonarProject: 'a&branch=dev' },
    { ...binding, sonarProject: 'abc\n' }, { ...binding, owner: 'org/name' }, { ...binding, owner: 'org\n' },
    { ...binding, repository: '..' }, { ...binding, repository: '%2fother' }]) {
    await assert.rejects(checkGate(main, invalid as GateBinding), /Invalid gate binding/);
  }
  await assert.rejects(checkGate({ ...main, sha: 'bad' }, binding), /Invalid gate target/);
  assert.deepEqual(calls, []);
});
