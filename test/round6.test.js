// Round 6 regression: a late older run never replaces a newer one; an acknowledgement counts only for the issues it
// was given with; a re-acknowledgement after an issue is added works; stacked branch-type prefixes are stripped.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { FakeResolver, WhereConditions, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs, WhereConditions }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));
const { report, handler } = await import('../src/index.js');
const { repoId } = await import('../src/gate.js');
const { issueKeysFrom } = await import('../action/post.mjs');

const SECRET = 'a'.repeat(64);
const brk = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: [] };
const sign = (body, ts = Math.floor(Date.now() / 1000)) => ({ 'x-dotto-timestamp': [String(ts)], 'x-dotto-signature': ['sha256=' + createHmac('sha256', SECRET).update(ts + '.' + body).digest('hex')] });
const post = async (p) => { const body = JSON.stringify(p); const r = await report({ body, headers: sign(body) }); return { code: r.statusCode, ...JSON.parse(r.body) }; };
const panel = (name, payload, key) => handler(name, { payload, context: { extension: { issue: { key } } } });
const base = { repo: 'acme/payments', sha: 'b41a5b5', pr: 42, branch: 'x', breaks: [brk] };
beforeEach(() => { reset(); state.secrets['ci-secret:' + repoId('acme/payments')] = SECRET; state.issues.add('PAY-5'); });

describe('a late run from an older commit', () => {
  it('is refused even when it names other issues', async () => {
    await post({ ...base, sha: 'c41a5b5', committedAt: '2026-11-29T07:00:00Z', issueKeys: ['PAY-5'] });
    const late = await post({ ...base, committedAt: '2026-11-29T06:00:00Z', issueKeys: ['KAN-13'] });
    expect(late.code).toBe(409);
    expect((await panel('issueGates', {}, 'PAY-5')).runs).toHaveLength(1);
  });
});

describe('an acknowledgement and the issues it was given with', () => {
  it('stops counting once the PR names an issue it was not given with, and can be given again', async () => {
    await post({ ...base, committedAt: '2026-11-29T06:00:00Z', issueKeys: ['KAN-13'] });
    const run = (await panel('issueGates', {}, 'KAN-13')).runs[0];
    expect((await panel('acknowledge', { runId: run.runId, breakId: run.breaks[0].id, reason: 'fine' }, 'KAN-13')).error).toBeUndefined();
    const widened = await post({ ...base, sha: 'c41a5b5', committedAt: '2026-11-29T07:00:00Z', issueKeys: ['KAN-13', 'KAN-14'] });
    expect(widened.status).toBe('fail');
    const again = (await panel('issueGates', {}, 'KAN-14')).runs[0];
    expect((await panel('acknowledge', { runId: again.runId, breakId: again.breaks[0].id, reason: 'fine for both' }, 'KAN-14')).error).toBeUndefined();
    expect((await post({ ...base, sha: 'd41a5b5', committedAt: '2026-11-29T08:00:00Z', issueKeys: ['KAN-13', 'KAN-14'] })).status).toBe('pass');
  });
  it('given on KAN-13, then the PR names only PAY-5: it no longer passes', async () => {
    await post({ ...base, committedAt: '2026-11-29T06:00:00Z', issueKeys: ['KAN-13'] });
    const run = (await panel('issueGates', {}, 'KAN-13')).runs[0];
    await panel('acknowledge', { runId: run.runId, breakId: run.breaks[0].id, reason: 'fine' }, 'KAN-13');
    expect((await post({ ...base, sha: 'c41a5b5', committedAt: '2026-11-29T07:00:00Z', issueKeys: ['PAY-5'] })).status).toBe('fail');
  });
});

describe('stacked branch-type prefixes', () => {
  it('feature_bugfix_kan-1 names KAN-1', () => {
    expect(issueKeysFrom('feature_bugfix_kan-1', [])).toContain('KAN-1');
  });
});
