// Round 3 (security reviewer, auditor): an acknowledgement needs edit on every issue the PR names; big runs are recorded, not crashed.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { FakeResolver, WhereConditions, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs, WhereConditions }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));

const { report, handler } = await import('../src/index.js');
const { repoId } = await import('../src/gate.js');
const { evidenceCsv } = await import('../src/csv.js');

const SECRET = 'a'.repeat(64);
const priceBreak = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: ['CheckoutService'] };
const run = (over = {}) => ({ repo: 'acme/payments', sha: 'b41a5b5', committedAt: '2026-11-29T06:00:00+08:00', pr: 42, branch: 'KAN-13-x', issueKeys: ['KAN-13', 'KAN-14'], breaks: [priceBreak], ...over });
const sign = (body, ts = Math.floor(Date.now() / 1000)) => ({ 'x-dotto-timestamp': [String(ts)], 'x-dotto-signature': [`sha256=${createHmac('sha256', SECRET).update(`${ts}.${body}`).digest('hex')}`] });
const post = async (payload) => { const body = JSON.stringify(payload); const res = await report({ body, headers: sign(body) }); return { code: res.statusCode, ...JSON.parse(res.body) }; };
const panel = (name, payload, issueKey = 'KAN-13') => handler(name, { payload, context: { extension: { issue: { key: issueKey } } } });
const ack = async (issueKey) => { const v = await panel('issueGates', {}, issueKey); const r = v.runs[0]; return panel('acknowledge', { runId: r.runId, breakId: r.breaks[0].id, reason: 'planned' }, issueKey); };

beforeEach(() => { reset(); state.secrets[`ci-secret:${repoId('acme/payments')}`] = SECRET; });

describe('1 · an acknowledgement needs edit on every issue the PR names', () => {
  it('refuses when one named issue is not editable, and the check stays red', async () => {
    await post(run());
    state.cannotEdit = ['KAN-13'];
    expect((await ack('KAN-14')).error).toMatch(/also names KAN-13/);
    expect((await post(run())).status).toBe('fail');
  });
  it('an issue deleted after the report does not hold the acknowledgement back', async () => {
    await post(run());
    state.issues.delete('KAN-14');
    state.cannotEdit = ['KAN-14'];
    expect((await ack('KAN-13')).error).toBeUndefined();
    expect((await post(run({ issueKeys: ['KAN-13'] }))).status).toBe('pass');
  });
  it('comments on every named issue and records where it was given', async () => {
    await post(run());
    await ack('KAN-14');
    expect(state.comments.map((c) => c.issueKey).sort()).toEqual(['KAN-13', 'KAN-14']);
    const csv = (await panel('evidenceCsv', {}, 'KAN-13')).csv;
    expect(csv.split('\r\n')[0]).toContain('acknowledged on');
    expect(csv).toContain(',KAN-14,');
  });
});

describe('3 · a large run is recorded with its affects cut, not crashed', () => {
  it('stores 200 breaks with 50 affects each under the size limit', async () => {
    const breaks = Array.from({ length: 200 }, (_, i) => ({ ...priceBreak, field: `f${i}`, affects: Array.from({ length: 50 }, (_, j) => `SomeLongDependentTypeName${j}`) }));
    const res = await post(run({ breaks, total: 200 }));
    expect(res.code).toBe(200);
    const stored = Object.entries(state.plain).find(([k]) => k.startsWith('run:KAN-13:'))[1];
    expect(Buffer.byteLength(JSON.stringify(stored))).toBeLessThan(240 * 1024);
    expect(stored.breaks[0].affects.at(-1)).toBe('+45 more');
  });
});

describe('7 · a semicolon never starts a formula cell in ;-locale Excel', () => {
  it('keeps "x;=1+1" in one cell', () => {
    expect(evidenceCsv([{ issueKey: 'KAN-13', repo: 'a/b', label: 'x;=1+1', affects: [] }])).toContain(`"x;'=1+1"`);
  });
});
