// Round 8 (persona round 29): a slow run frees only its own hold; DOCS_PORTAL-12 wins over PORTAL-12 when it exists;
// over 20 issue keys is refused; an older Action's queue run never records; a queue run's subject keys aren't called
// missing; the CSV keeps an acknowledgement that stopped counting.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { FakeResolver, WhereConditions, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs, WhereConditions }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));
const { report, handler } = await import('../src/index.js');
const { repoId, runId, parseReport } = await import('../src/gate.js');

const SECRET = 'a'.repeat(64);
const brk = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: [] };
const sign = (body, ts = Math.floor(Date.now() / 1000)) => ({ 'x-dotto-timestamp': [String(ts)], 'x-dotto-signature': ['sha256=' + createHmac('sha256', SECRET).update(ts + '.' + body).digest('hex')] });
const post = async (p) => { const body = JSON.stringify(p); const r = await report({ body, headers: sign(body) }); return { code: r.statusCode, ...JSON.parse(r.body) }; };
const panel = (name, payload, key) => handler(name, { payload, context: { extension: { issue: { key } } } });
const base = { repo: 'acme/payments', sha: 'b41a5b5', pr: 42, branch: 'kan-13-x', breaks: [brk] };
const id = runId({ repo: 'acme/payments', pr: 42 });
beforeEach(() => { reset(); state.secrets['ci-secret:' + repoId('acme/payments')] = SECRET; });

describe('a run slower than its one-minute hold', () => {
  it('leaves the hold another run took in the meantime', async () => {
    const set = kvs.set;
    kvs.set = async (key, ...rest) => { await set(key, ...rest); if (key.startsWith('run:')) state.plain[`recording:${id}`] = 'another run'; };
    try { await post({ ...base, committedAt: '2026-11-29T06:00:00Z', runOrder: 100, issueKeys: ['KAN-13'] }); } finally { kvs.set = set; }
    expect(state.plain[`recording:${id}`]).toBe('another run');
  });
});

describe('a branch key sent whole and stripped', () => {
  it('keeps only DOCS_PORTAL-12 when both are issues', async () => {
    state.issues.add('DOCS_PORTAL-12'); state.issues.add('PORTAL-12');
    await post({ ...base, committedAt: '2026-11-29T06:00:00Z', runOrder: 100, issueKeys: ['DOCS_PORTAL-12', 'PORTAL-12'] });
    expect(state.plain[`latest:${id}`].issueKeys).toEqual(['DOCS_PORTAL-12']);
  });
  it('keeps PORTAL-12 when the whole key is no issue', async () => {
    state.issues.add('PORTAL-12');
    await post({ ...base, committedAt: '2026-11-29T06:00:00Z', runOrder: 100, issueKeys: ['DOCS_PORTAL-12', 'PORTAL-12'] });
    expect(state.plain[`latest:${id}`].issueKeys).toEqual(['PORTAL-12']);
  });
});

describe('more than 20 issue keys', () => {
  it('is refused, not cut', () => {
    const issueKeys = Array.from({ length: 21 }, (_, i) => `KAN-${i + 1}`);
    expect(parseReport({ ...base, committedAt: '2026-11-29T06:00:00Z', issueKeys }).error).toMatch(/21 issue keys.*up to 20/);
  });
});

describe('a merge queue run from an Action older than 2.11', () => {
  it('never replaces the PR\'s record', async () => {
    await post({ ...base, committedAt: '2026-11-29T06:00:00Z', runOrder: 100, issueKeys: ['KAN-13'] });
    await post({ ...base, sha: 'f00d001', committedAt: '2026-11-29T09:00:00Z', branch: 'gh-readonly-queue/main/pr-42-f00d001', issueKeys: ['KAN-14'] });
    expect(state.plain[`latest:${id}`].issueKeys).toEqual(['KAN-13']);
  });
});

describe('a merge queue run whose PR named no issue', () => {
  it('doesn\'t call a commit subject\'s real issue missing from the site', async () => {
    await post({ ...base, branch: 'no-key', committedAt: '2026-11-29T06:00:00Z', runOrder: 100, issueKeys: [] });
    const queued = await post({ ...base, sha: 'f00d001', committedAt: '2026-11-29T09:00:00Z', runOrder: 300, queue: true, issueKeys: ['KAN-14'] });
    expect(queued.message).not.toMatch(/isn't an issue on this site/);
  });
});

describe('the record (CSV) after the PR names one more issue', () => {
  it('still lists the acknowledgement that stopped counting', async () => {
    await post({ ...base, committedAt: '2026-11-29T06:00:00Z', runOrder: 100, issueKeys: ['KAN-13'] });
    const { runs } = await panel('issueGates', {}, 'KAN-13');
    await panel('acknowledge', { runId: runs[0].runId, breakId: runs[0].breaks[0].id, reason: 'clients ready' }, 'KAN-13');
    await post({ ...base, sha: 'c41a5b5', committedAt: '2026-11-29T07:00:00Z', runOrder: 200, issueKeys: ['KAN-13', 'KAN-14'] });
    const { csv } = await panel('evidenceCsv', {}, 'KAN-13');
    expect(csv).toContain('clients ready');
  });
});
