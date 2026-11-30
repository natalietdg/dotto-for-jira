// Regression retest: a busy Jira never lets an acknowledgement skip an issue's edit check, and never passes CI.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { FakeResolver, WhereConditions, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs, WhereConditions }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));
const { report, handler } = await import('../src/index.js');
const { repoId } = await import('../src/gate.js');

const SECRET = 'a'.repeat(64);
const brk = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: [] };
const run = { repo: 'acme/payments', sha: 'b41a5b5', committedAt: '2026-11-29T06:00:00+08:00', pr: 42, branch: 'x', issueKeys: ['KAN-13', 'KAN-14'], breaks: [brk] };
const sign = (body, ts = Math.floor(Date.now() / 1000)) => ({ 'x-dotto-timestamp': [String(ts)], 'x-dotto-signature': ['sha256=' + createHmac('sha256', SECRET).update(ts + '.' + body).digest('hex')] });
const post = async (p) => { const body = JSON.stringify(p); const r = await report({ body, headers: sign(body) }); return { code: r.statusCode, ...JSON.parse(r.body) }; };
const panel = (name, payload, key) => handler(name, { payload, context: { extension: { issue: { key } } } });
beforeEach(() => { reset(); state.secrets['ci-secret:' + repoId('acme/payments')] = SECRET; });

describe('D1 · a busy Jira fails closed', () => {
  it('acknowledge is refused while Jira rate-limits a named issue the user cannot edit', async () => {
    await post(run);
    state.cannotEdit = ['KAN-14']; state.busyIssues = ['KAN-14'];
    const v = await panel('issueGates', {}, 'KAN-13');
    const res = await panel('acknowledge', { runId: v.runs[0].runId, breakId: v.runs[0].breaks[0].id, reason: 'fine' }, 'KAN-13');
    expect(res.error).toBe("Jira didn't answer for KAN-14. Try again in a minute.");
    expect(state.comments).toEqual([]);
  });
  it('the CI report errors instead of dropping a rate-limited issue', async () => {
    state.busyIssues = ['KAN-14'];
    const r = await post(run);
    expect(r.status).toBe('error');
    expect(r.message).toMatch(/KAN-14.*Re-run the check/);
  });
  it('a 403 names an admin, not "try again"', async () => {
    state.refusedIssues = ['KAN-14'];
    const r = await post(run);
    expect(r.status).toBe('error');
    expect(r.message).toBe("Jira refused Dotto access to KAN-14. A Jira admin checks the app's access.");
  });
  it('a deleted issue (404) still drops out, so it never holds an acknowledgement back', async () => {
    await post(run);
    state.issues.delete('KAN-14');
    const v = await panel('issueGates', {}, 'KAN-13');
    const res = await panel('acknowledge', { runId: v.runs[0].runId, breakId: v.runs[0].breaks[0].id, reason: 'fine' }, 'KAN-13');
    expect(res.error).toBeUndefined();
  });
});
