// Round 13 (Marketplace listing, 2026-12-06): Forge personal data reporting, and the acknowledgement comment posted as the person.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeResolver, WhereConditions, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs, WhereConditions }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));
const { report, handler, adminHandler } = await import('../src/index.js');
const { FORMER_USER, reportAccounts } = await import('../src/privacy.js');
const { repoId } = await import('../src/gate.js');

const SECRET = 'a'.repeat(64);
const priceBreak = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: [] };
const run = { repo: 'acme/payments', sha: 'b41a5b5', committedAt: '2026-11-29T06:00:00+08:00', pr: 42, branch: 'KAN-13-nullable-price', issueKeys: ['KAN-13'], breaks: [priceBreak] };
const sign = (body, ts = Math.floor(Date.now() / 1000)) => ({ 'x-dotto-timestamp': [String(ts)], 'x-dotto-signature': [`sha256=${createHmac('sha256', SECRET).update(`${ts}.${body}`).digest('hex')}`] });
const post = async () => { const body = JSON.stringify(run); const res = await report({ body, headers: sign(body) }); return JSON.parse(res.body); };
const panel = (name, payload) => handler(name, { payload, context: { extension: { issue: { key: 'KAN-13' } } } });
const admin = (name, payload) => adminHandler(name, { payload, context: {} });
const acknowledge = async () => { const v = await panel('issueGates', {}); return panel('acknowledge', { runId: v.runs[0].runId, breakId: v.runs[0].breaks[0].id, reason: 'Clients handle null' }); };
const storedAck = () => Object.entries(state.plain).find(([k]) => k.startsWith('ack:'))[1];

// Wei Jie acknowledges a break; Mei saves settings and connects a repo.
async function seed() {
  await post();
  await acknowledge();
  state.me = { accountId: 'mei', displayName: 'Mei Tan' };
  await admin('saveMode', { mode: 'block' });
  await admin('newSecret', { repo: 'acme/payments' });
  state.secrets[`ci-secret:${repoId('acme/payments')}`] = SECRET; // newSecret made a fresh one; CI keeps signing with the test's
}

beforeEach(() => { reset(); state.secrets[`ci-secret:${repoId('acme/payments')}`] = SECRET; });

describe('round 13 · the acknowledgement comment', () => {
  it('is posted as the person who acknowledged, not as the app', async () => {
    await post();
    await acknowledge();
    expect(state.comments.map((c) => c.as)).toEqual(['user']);
  });
});

describe('round 13 · personal data reporting', () => {
  it('stores the account id next to every stored name, and reports each account once', async () => {
    await seed();
    expect(state.plain.settings).toMatchObject({ savedBy: 'Mei Tan', savedById: 'mei' });
    expect(state.plain.repos[0]).toMatchObject({ createdBy: 'Mei Tan', createdById: 'mei' });
    await reportAccounts();
    expect(state.reports).toHaveLength(1);
    expect(state.reports[0].map((a) => a.accountId).sort()).toEqual(['mei', 'weijie']);
    expect(state.reports[0].find((a) => a.accountId === 'mei').updatedAt).toBe(state.plain.settings.savedAt); // the earlier of Mei's two reads
  });

  it('a closed account loses its name and id everywhere, and its acknowledgement still counts', async () => {
    await seed();
    state.accountUpdates = [{ accountId: 'weijie', status: 'closed' }, { accountId: 'mei', status: 'closed' }];
    await reportAccounts();
    expect(storedAck().by).toBe(FORMER_USER);
    expect(storedAck()).not.toHaveProperty('byId');
    expect(state.plain.settings).toMatchObject({ savedBy: FORMER_USER, mode: 'block' });
    expect(state.plain.settings).not.toHaveProperty('savedById');
    expect(state.plain.repos[0]).toMatchObject({ repo: 'acme/payments', createdBy: FORMER_USER });
    expect(state.plain.repos[0]).not.toHaveProperty('createdById');
    expect(JSON.stringify(state.plain)).not.toMatch(/weijie|Wei Jie|Mei Tan|"mei"/);
    expect((await post()).status).toBe('pass');
    expect((await panel('issueGates', {})).runs[0].breaks[0].acknowledged).toMatchObject({ by: FORMER_USER, reason: 'Clients handle null' });
  });

  it('an updated account gets its name read again, and is next reported from that time', async () => {
    await seed();
    state.users = { weijie: 'Wei Jie Lim' };
    state.accountUpdates = [{ accountId: 'weijie', status: 'updated' }];
    await reportAccounts();
    expect(storedAck()).toMatchObject({ by: 'Wei Jie Lim', byId: 'weijie' });
    expect(storedAck().byRefreshedAt).toBeTruthy();
    state.accountUpdates = [];
    await reportAccounts();
    expect(state.reports[1].find((a) => a.accountId === 'weijie').updatedAt).toBe(storedAck().byRefreshedAt);
  });

  it('keeps the old name when Jira does not give the new one, so next week asks again', async () => {
    await seed();
    state.accountUpdates = [{ accountId: 'weijie', status: 'updated' }]; // no entry in state.users: the lookup 404s
    await reportAccounts();
    expect(storedAck()).toMatchObject({ by: 'Wei Jie', byId: 'weijie' });
    expect(storedAck()).not.toHaveProperty('byRefreshedAt');
  });

  it('sends nothing and writes nothing when nobody is stored', async () => {
    await reportAccounts();
    expect(state.reports).toEqual([[]]);
    expect(state.plain).toEqual({});
  });

  it('the manifest asks for report:personal-data and runs the report weekly', () => {
    const manifest = readFileSync(join(import.meta.dirname, '..', 'manifest.yml'), 'utf8');
    expect(manifest).toContain('- report:personal-data');
    expect(manifest).toMatch(/scheduledTrigger:\n\s+- key: dotto-report-accounts\n\s+function: reportAccounts\n\s+interval: week/);
    expect(manifest).toMatch(/- key: reportAccounts\n\s+handler: privacy\.reportAccounts/);
  });
});
