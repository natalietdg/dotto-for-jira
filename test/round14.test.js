// Round 14 (paid listing, 2026-12-06): a lapsed licence (`active: false`) stops acknowledgements and settings writes, and
// never blocks a merge. No licence at all (development, staging, install links for judges) works as before.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeResolver, WhereConditions, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs, WhereConditions }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));
const { report, handler, adminHandler, LICENSE_LAPSED } = await import('../src/index.js');
const { repoId } = await import('../src/gate.js');
const { jobSummary, replyOf } = await import('../action/post.mjs');

const ROOT = join(import.meta.dirname, '..');
const SECRET = 'a'.repeat(64);
const priceBreak = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: [] };
const run = { repo: 'acme/payments', sha: 'b41a5b5', committedAt: '2026-11-29T06:00:00+08:00', pr: 42, branch: 'KAN-13-nullable-price', issueKeys: ['KAN-13'], breaks: [priceBreak] };
const sign = (body, ts = Math.floor(Date.now() / 1000)) => ({ 'x-dotto-timestamp': [String(ts)], 'x-dotto-signature': [`sha256=${createHmac('sha256', SECRET).update(`${ts}.${body}`).digest('hex')}`] });
const post = async () => { const body = JSON.stringify(run); const res = await report({ body, headers: sign(body) }); return { code: res.statusCode, ...JSON.parse(res.body) }; };
const panel = (name, payload, license) => handler(name, { payload, context: { extension: { issue: { key: 'KAN-13' } }, license } });
const admin = (name, payload, license) => adminHandler(name, { payload, context: { license } });
const acknowledge = async (license) => { const v = await panel('issueGates', {}, license); return panel('acknowledge', { runId: v.runs[0].runId, breakId: v.runs[0].breaks[0].id, reason: 'Clients handle null' }, license); };
const ACTIVE = { active: true };
const LAPSED = { active: false };

beforeEach(() => { reset(); state.secrets[`ci-secret:${repoId('acme/payments')}`] = SECRET; });

describe('round 14 · licence', () => {
  it.each([['active', ACTIVE], ['no licence (dev, sharing link)', undefined]])('%s: CI fails on an open break, and it can be acknowledged and settings saved', async (_, license) => {
    state.license = license;
    expect(await post()).toMatchObject({ code: 200, status: 'fail' });
    const view = await panel('issueGates', {}, license);
    expect(view).toMatchObject({ canAcknowledge: true });
    expect(view).not.toHaveProperty('licenseLapsed');
    expect((await acknowledge(license)).runs[0].breaks[0].acknowledged).toMatchObject({ reason: 'Clients handle null' });
    expect(await admin('saveMode', { mode: 'warn' }, license)).toMatchObject({ mode: 'warn' });
    expect(await admin('saveProjects', { projects: 'KAN' }, license)).toEqual({ projects: ['KAN'] });
    expect(await admin('newSecret', { repo: 'acme/web' }, license)).toHaveProperty('secret');
  });

  it('lapsed: CI passes with a warning that carries the line, and records nothing', async () => {
    state.license = LAPSED;
    const { code, ...reply } = await post();
    expect([code, reply]).toEqual([200, { status: 'warn', message: LICENSE_LAPSED, breaks: [] }]);
    expect(replyOf(true, code, reply).status).toBe('warn'); // the Action exits 0 on warn
    expect(jobSummary(reply)).toBe(`### Dotto · ${LICENSE_LAPSED}\n`);
    expect(Object.keys(state.plain).filter((k) => k.startsWith('run:'))).toEqual([]);
  });

  it('lapsed: the panel shows the line instead of Acknowledge, and acknowledging is refused', async () => {
    await post(); // recorded while licensed
    const view = await panel('issueGates', {}, LAPSED);
    expect(view).toMatchObject({ canAcknowledge: false, licenseLapsed: LICENSE_LAPSED });
    expect(view.runs).toHaveLength(1); // what was recorded stays readable
    expect(await acknowledge(LAPSED)).toEqual({ error: LICENSE_LAPSED });
    expect(Object.keys(state.plain).filter((k) => k.startsWith('ack:'))).toEqual([]);
    expect(state.comments).toEqual([]);
  });

  it('lapsed: settings writes are refused; reading settings and disconnecting a repo still work', async () => {
    await admin('newSecret', { repo: 'acme/payments' });
    for (const [name, payload] of [['saveMode', { mode: 'warn' }], ['saveProjects', { projects: 'KAN' }], ['newSecret', { repo: 'acme/web' }]]) {
      expect(await admin(name, payload, LAPSED)).toEqual({ error: LICENSE_LAPSED });
    }
    expect(state.plain.settings).toBeUndefined();
    expect(state.plain.projects).toBeUndefined();
    expect((await admin('settings', {}, LAPSED)).repos.map((r) => r.repo)).toEqual(['acme/payments']);
    expect((await admin('removeRepo', { repo: 'acme/payments' }, LAPSED)).repos).toEqual([]); // cutting a repo's access is never paywalled
  });

  it('the panel draws the line in place of the form, and the manifest turns licensing on', () => {
    const main = readFileSync(join(ROOT, 'static/panel/src/main.ts'), 'utf8');
    expect(main).toMatch(/\} else if \(v\.licenseLapsed\) \{\n\s+row\.append\(trail\(b, run\), el\('p', 'note', v\.licenseLapsed\)\);[^\n]*\n\s+\} else if \(v\.canAcknowledge\) \{/);
    expect(readFileSync(join(ROOT, 'manifest.yml'), 'utf8')).toMatch(/\n {2}licensing:\n {4}enabled: true/);
  });
});
