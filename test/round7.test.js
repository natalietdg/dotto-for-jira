// Round 7 (persona round 28): a queue run never changes the PR's record; two runs at once keep the newer; a force-push
// back to an older commit records; DOCS_PORTAL-12 stays whole; an ack from before 2.10 covers only its own issue.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { FakeResolver, WhereConditions, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs, WhereConditions }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));
const { report, handler } = await import('../src/index.js');
const { repoId, runId } = await import('../src/gate.js');
const { issueKeysFrom } = await import('../action/post.mjs');

const SECRET = 'a'.repeat(64);
const brk = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: [] };
const sign = (body, ts = Math.floor(Date.now() / 1000)) => ({ 'x-dotto-timestamp': [String(ts)], 'x-dotto-signature': ['sha256=' + createHmac('sha256', SECRET).update(ts + '.' + body).digest('hex')] });
const post = async (p) => { const body = JSON.stringify(p); const r = await report({ body, headers: sign(body) }); return { code: r.statusCode, ...JSON.parse(r.body) }; };
const panel = (name, payload, key) => handler(name, { payload, context: { extension: { issue: { key } } } });
const base = { repo: 'acme/payments', sha: 'b41a5b5', pr: 42, branch: 'kan-13-x', breaks: [brk] };
const id = runId({ repo: 'acme/payments', pr: 42 });
beforeEach(() => { reset(); state.secrets['ci-secret:' + repoId('acme/payments')] = SECRET; state.issues.add('PAY-5'); });

async function acknowledgedOnKan13() {
  await post({ ...base, committedAt: '2026-11-29T06:00:00Z', runOrder: 100, issueKeys: ['KAN-13'] });
  const { runs } = await panel('issueGates', {}, 'KAN-13');
  await panel('acknowledge', { runId: runs[0].runId, breakId: runs[0].breaks[0].id, reason: 'clients ready' }, 'KAN-13');
}

describe('a merge queue run', () => {
  it('passes on the PR\'s acknowledgement and leaves the PR\'s record alone', async () => {
    await acknowledgedOnKan13();
    const queued = await post({ ...base, sha: 'f00d001', committedAt: '2026-11-29T09:00:00Z', runOrder: 300, queue: true, issueKeys: [] });
    expect(queued.status).toBe('pass');
    expect((await panel('issueGates', {}, 'KAN-13')).runs).toHaveLength(1);
    expect(state.plain[`latest:${id}`].issueKeys).toEqual(['KAN-13']);
    expect((await post({ ...base, committedAt: '2026-11-29T06:00:00Z', runOrder: 100, issueKeys: ['KAN-13'] })).code).toBe(200); // the PR re-run still records
  });
});

describe('two runs of one PR at once', () => {
  it('the newer push stays the latest, whichever finishes last', async () => {
    await Promise.all([
      post({ ...base, sha: 'c41a5b5', committedAt: '2026-11-29T07:00:00Z', runOrder: 200, issueKeys: ['PAY-5'] }),
      post({ ...base, committedAt: '2026-11-29T06:00:00Z', runOrder: 100, issueKeys: ['KAN-13'] }),
    ]);
    expect(state.plain[`latest:${id}`]).toMatchObject({ issueKeys: ['PAY-5'], runOrder: 200 });
    expect(state.plain[`recording:${id}`]).toBeUndefined();
  });
});

describe('a force-push back to an older commit', () => {
  it('records, because its workflow run is newer', async () => {
    await post({ ...base, sha: 'c41a5b5', committedAt: '2026-11-29T07:00:00Z', runOrder: 200, issueKeys: ['PAY-5'] });
    const back = await post({ ...base, committedAt: '2026-11-29T06:00:00Z', runOrder: 300, issueKeys: ['KAN-13'] });
    expect(back.code).toBe(200);
    expect(state.plain[`latest:${id}`].issueKeys).toEqual(['KAN-13']);
  });
});

describe('a project key holding a branch-type word', () => {
  it('stays whole in a commit subject and is sent whole from a branch', () => {
    expect(issueKeysFrom('x', ['DOCS_PORTAL-12 fix', 'TEST_AUTO-3'])).toEqual(['DOCS_PORTAL-12', 'TEST_AUTO-3']);
    expect(issueKeysFrom('docs_portal-12-fix', [])).toContain('DOCS_PORTAL-12');
  });
});

describe('an acknowledgement saved before 2.10', () => {
  it('covers only the issue it was given on', async () => {
    await post({ ...base, committedAt: '2026-11-29T06:00:00Z', runOrder: 100, issueKeys: ['KAN-13'] });
    const { runs } = await panel('issueGates', {}, 'KAN-13');
    state.plain[`ack:${id}:${runs[0].breaks[0].id}`] = { breakId: runs[0].breaks[0].id, issueKey: 'KAN-13', by: 'Wei Jie', reason: 'old' };
    expect((await post({ ...base, sha: 'c41a5b5', committedAt: '2026-11-29T07:00:00Z', runOrder: 200, issueKeys: ['PAY-5'] })).status).toBe('fail');
    expect((await post({ ...base, sha: 'd41a5b5', committedAt: '2026-11-29T08:00:00Z', runOrder: 300, issueKeys: ['KAN-13'] })).status).toBe('pass');
  });
});
