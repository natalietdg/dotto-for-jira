import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { FakeResolver, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));

const { report, handler, adminHandler } = await import('../src/index.js');
const { breakId, evaluate, evidenceCsv, parseReport, verifySignature } = await import('../src/gate.js');

const SECRET = 'a'.repeat(64);
const priceBreak = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: ['CheckoutService', 'InvoiceService'] };
const run = (over = {}) => ({ repo: 'acme/payments', sha: 'b41a5b5', pr: 42, branch: 'KAN-13-nullable-price', issueKeys: ['KAN-13'], breaks: [priceBreak], ...over });
const sign = (body, ts = Math.floor(Date.now() / 1000), secret = SECRET) => ({ 'x-dotto-timestamp': [String(ts)], 'x-dotto-signature': [`sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`] });
const post = async (payload, headers) => { const body = JSON.stringify(payload); const res = await report({ body, headers: headers ?? sign(body) }); return { code: res.statusCode, ...JSON.parse(res.body) }; };
const panel = (name, payload, issueKey = 'KAN-13') => handler(name, { payload, context: { extension: { issue: { key: issueKey } } } });

beforeEach(() => { reset(); state.secrets['ci-secret'] = SECRET; });

describe('the signed report from CI', () => {
  it('refuses a wrong signature, an old timestamp, and a site with no secret', async () => {
    const body = JSON.stringify(run());
    expect((await post(run(), sign(body, undefined, 'b'.repeat(64)))).code).toBe(401);
    expect((await post(run(), sign(body, Math.floor(Date.now() / 1000) - 301))).message).toMatch(/5 minutes/);
    delete state.secrets['ci-secret'];
    expect((await post(run())).message).toMatch(/no CI secret/);
  });
  it('keeps names and types only, and drops issue keys that are not real issues', async () => {
    const res = await post(run({ issueKeys: ['KAN-13', 'KAN-999', 'not a key'], breaks: [{ ...priceBreak, path: '/src/OrderDto.ts', code: 'secret' }] }));
    expect(res.issueKeys).toEqual(['KAN-13']);
    expect(Object.keys(res.breaks[0])).not.toContain('path');
    expect(state.plain['reports:KAN-999']).toBeUndefined();
  });
  it('refuses a body that is not a report', async () => {
    expect((await post({ repo: 'not a repo', sha: 'zz' })).code).toBe(400);
    expect(parseReport('{').error).toBe('Body is not JSON.');
  });
});

describe('block or warn', () => {
  it('Block (the default) fails until each break is acknowledged on the issue, then the re-run passes', async () => {
    const first = await post(run());
    expect(first).toMatchObject({ status: 'fail', mode: 'block' });
    expect(first.message).toBe('1 breaking change not acknowledged · acknowledge on KAN-13');
    const view = await panel('acknowledge', { breakId: first.breaks[0].id, reason: 'Clients already handle null; release note in 2.4.1' });
    expect(view.runs[0].breaks[0].acknowledged).toMatchObject({ by: 'Wei Jie', reason: 'Clients already handle null; release note in 2.4.1' });
    expect(await post(run())).toMatchObject({ status: 'pass', message: '1 breaking change, all acknowledged.' });
  });
  it('a different break on the same PR asks again: an acknowledgement covers the named change only', async () => {
    const first = await post(run());
    await panel('acknowledge', { breakId: first.breaks[0].id, reason: 'fine' });
    const second = await post(run({ breaks: [priceBreak, { schema: 'OrderDto', field: 'currency', kind: 'field_removed', from: 'string', to: '' }] }));
    expect(second.status).toBe('fail');
    expect(second.breaks.filter((b) => !b.acknowledged).map((b) => b.label)).toEqual(['OrderDto.currency · field removed']);
  });
  it('Warn lists the breaks and never fails', async () => {
    await adminHandler('saveMode', { payload: { mode: 'warn' } });
    expect(await post(run())).toMatchObject({ status: 'warn', mode: 'warn' });
    expect((await post(run())).message).toMatch(/warn mode: not blocking$/);
  });
  it('a break the repo already approved in .dotto/exceptions.json counts, and says where', () => {
    const res = evaluate(run({ breaks: [{ ...priceBreak, inRepo: 'Planned in v3 migration' }] }));
    expect(res.status).toBe('pass');
    expect(res.breaks[0].acknowledged).toEqual({ inRepo: true, reason: 'Planned in v3 migration' });
  });
  it('a break with no issue key says there is nowhere to acknowledge it', async () => {
    expect((await post(run({ issueKeys: [] }))).message).toMatch(/no Jira issue key in the branch or commit names/);
  });
  it('no breaking change passes in either mode', async () => {
    expect(await post(run({ breaks: [] }))).toMatchObject({ status: 'pass', message: 'No breaking contract changes.' });
  });
});

describe('who acknowledges, and the record', () => {
  it('needs a reason and edit permission on the issue, and can not acknowledge twice', async () => {
    const { breaks: [b] } = await post(run());
    expect((await panel('acknowledge', { breakId: b.id, reason: ' ' })).error).toMatch(/one line why/);
    state.canEdit = false;
    expect((await panel('acknowledge', { breakId: b.id, reason: 'ok' })).error).toMatch(/can edit this issue/);
    state.canEdit = true;
    await panel('acknowledge', { breakId: b.id, reason: 'ok' });
    expect((await panel('acknowledge', { breakId: b.id, reason: 'again' })).error).toBe('Already acknowledged.');
    expect(state.plain['acks:KAN-13']).toHaveLength(1);
  });
  it('the evidence CSV has one row per break, with who, when and why, and no cell runs as a formula', async () => {
    const { breaks: [b] } = await post(run());
    await panel('acknowledge', { breakId: b.id, reason: '=HYPERLINK("x")' });
    const { csv, name } = await panel('evidenceCsv');
    expect(name).toBe('dotto-KAN-13.csv');
    const [head, row] = csv.split('\r\n');
    expect(head).toBe('issue,repo,commit,pr,break,could affect,acknowledged by,acknowledged at,reason,reported at');
    expect(row).toMatch(/^KAN-13,acme\/payments,b41a5b5,42,OrderDto\.price · number → number \| null,CheckoutService; InvoiceService,Wei Jie,/);
    expect(row).toContain(`"'=HYPERLINK(""x"")"`);
    expect(evidenceCsv([])).toBe(head);
  });
  it('the same change gets the same id on every run', () => {
    expect(breakId('acme/payments', priceBreak)).toBe(breakId('acme/payments', { ...priceBreak, affects: [] }));
    expect(breakId('acme/payments', priceBreak)).not.toBe(breakId('acme/other', priceBreak));
  });
});

describe('settings', () => {
  it('only a Jira admin changes the mode or the secret', async () => {
    state.admin = false;
    expect((await adminHandler('saveMode', { payload: { mode: 'warn' } })).error).toMatch(/Jira admin/);
    expect((await adminHandler('newSecret', {})).error).toMatch(/Jira admin/);
    state.admin = true;
    const { secret } = await adminHandler('newSecret', {});
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(await adminHandler('settings', {})).toMatchObject({ mode: 'block', hasSecret: true });
    expect(verifySignature({ body: '{}', timestamp: '1', signature: 'x', secret, now: 1000 })).toBe('Signature does not match this site\'s CI secret.');
  });
});
