// Round 5 regression: an issue the PR stopped naming can't acknowledge it; "bugfix_kan-13" names KAN-13.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { FakeResolver, WhereConditions, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs, WhereConditions }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));
const { report, handler } = await import('../src/index.js');
const { repoId } = await import('../src/gate.js');
const { issueKeysFrom, replyOf } = await import('../action/post.mjs');

const SECRET = 'a'.repeat(64);
const brk = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: [] };
const sign = (body, ts = Math.floor(Date.now() / 1000)) => ({ 'x-dotto-timestamp': [String(ts)], 'x-dotto-signature': ['sha256=' + createHmac('sha256', SECRET).update(ts + '.' + body).digest('hex')] });
const post = async (p) => { const body = JSON.stringify(p); const r = await report({ body, headers: sign(body) }); return { code: r.statusCode, ...JSON.parse(r.body) }; };
const panel = (name, payload, key) => handler(name, { payload, context: { extension: { issue: { key } } } });
beforeEach(() => { reset(); state.secrets['ci-secret:' + repoId('acme/payments')] = SECRET; state.issues.add('PAY-5'); });

describe('a run on an issue the PR no longer names', () => {
  const base = { repo: 'acme/payments', sha: 'b41a5b5', pr: 42, branch: 'x', breaks: [brk] };
  it('leaves that issue\'s panel and cannot acknowledge the PR', async () => {
    await post({ ...base, committedAt: '2026-11-29T06:00:00Z', issueKeys: ['KAN-13'] });
    const kanRunId = (await panel('issueGates', {}, 'KAN-13')).runs[0].runId;
    await post({ ...base, sha: 'c41a5b5', committedAt: '2026-11-29T07:00:00Z', issueKeys: ['PAY-5'] });
    expect((await panel('issueGates', {}, 'KAN-13')).runs).toEqual([]);
    state.cannotEdit = ['PAY-5'];
    expect((await panel('acknowledge', { runId: kanRunId, breakId: 'any', reason: 'fine' }, 'KAN-13')).error).toBeTruthy();
    const r3 = await post({ ...base, sha: 'd41a5b5', committedAt: '2026-11-29T08:00:00Z', issueKeys: ['PAY-5'] });
    expect(r3.status).toBe('fail');
    expect(kanRunId).toBeTruthy();
  });
});

describe('branch-type prefix joined by "_"', () => {
  it('names the issue, and a real underscore project key stays whole', () => {
    expect(issueKeysFrom('bugfix_kan-13-null-price', [])).toEqual(['BUGFIX_KAN-13', 'KAN-13']); // round 28: Jira keeps the one that exists
    expect(issueKeysFrom('feature_KAN-13', [])).toEqual(['FEATURE_KAN-13', 'KAN-13']);
    expect(issueKeysFrom('MY_PROJ-7', [])).toEqual(['MY_PROJ-7']);
  });
});

describe('the Action reads only a real Dotto answer', () => {
  it('a 500 or an empty 200 fails; a 200 pass passes', () => {
    expect(replyOf(false, 500, { message: 'Internal_server_error' })).toMatchObject({ status: 'error', message: 'Jira answered 500: Internal_server_error' });
    expect(replyOf(true, 200, {}).status).toBe('error');
    expect(replyOf(true, 200, { status: 'pass', message: 'ok' }).status).toBe('pass');
    expect(replyOf(false, 409, { status: 'error', message: 'A run for a newer commit…' })).toEqual({ status: 'error', message: 'A run for a newer commit…' });
    expect(replyOf(false, 500, { status: 'pass' }).status).toBe('error'); // a pass on a failed request never passes
  });
});
