import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { FakeResolver, WhereConditions, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs, WhereConditions }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));

const { report, handler, adminHandler } = await import('../src/index.js');
const { breakId, breakLabel, evaluate, parseReport, repoId, verifySignature } = await import('../src/gate.js');

const SECRET = 'a'.repeat(64);
const priceBreak = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: ['CheckoutService', 'InvoiceService'] };
const run = (over = {}) => ({ repo: 'acme/payments', sha: 'b41a5b5', pr: 42, branch: 'KAN-13-nullable-price', issueKeys: ['KAN-13'], breaks: [priceBreak], ...over });
const sign = (body, ts = Math.floor(Date.now() / 1000), secret = SECRET) => ({ 'x-dotto-timestamp': [String(ts)], 'x-dotto-signature': [`sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`] });
const post = async (payload, headers) => { const body = JSON.stringify(payload); const res = await report({ body, headers: headers ?? sign(body) }); return { code: res.statusCode, ...JSON.parse(res.body) }; };
const ctx = (issueKey) => ({ extension: { issue: { key: issueKey } } });
const panel = (name, payload, issueKey = 'KAN-13') => handler(name, { payload, context: ctx(issueKey) });
const ackFirstOpen = async (reason, issueKey = 'KAN-13', pick = (r) => true) => {
  const view = await panel('issueGates', {}, issueKey);
  const r = view.runs.find(pick);
  const b = r.breaks.find((x) => !x.acknowledged);
  return panel('acknowledge', { runId: r.runId, breakId: b.id, reason }, issueKey);
};

beforeEach(() => { reset(); state.secrets[`ci-secret:${repoId('acme/payments')}`] = SECRET; });

describe('the signed report from CI', () => {
  it('refuses a wrong signature, an old timestamp, a repo with no secret, and a malformed signature without crashing', async () => {
    const body = JSON.stringify(run());
    expect((await post(run(), sign(body, undefined, 'b'.repeat(64)))).code).toBe(401);
    expect((await post(run(), sign(body, Math.floor(Date.now() / 1000) - 301))).message).toMatch(/5 minutes/);
    expect((await post(run(), { 'x-dotto-timestamp': [String(Math.floor(Date.now() / 1000))], 'x-dotto-signature': ['é'.repeat(64)] })).code).toBe(401);
    expect((await post(run({ repo: 'acme/other' }))).message).toMatch(/This repo has no CI secret/);
  });
  it('a repo can only report as itself: one secret per repo', async () => {
    const body = JSON.stringify(run({ repo: 'someone/else' }));
    state.secrets[`ci-secret:${repoId('someone/else')}`] = 'e'.repeat(64);
    expect((await report({ body, headers: sign(body) })).statusCode).toBe(401); // signed with acme/payments' secret
  });
  it('keeps names and types only, and keeps issue keys that are real, under the key Jira uses now', async () => {
    state.moved['OLD-3'] = 'KAN-14';
    const res = await post(run({ issueKeys: ['KAN-13', 'KAN-999', 'not a key', 'OLD-3'], breaks: [{ ...priceBreak, path: '/src/OrderDto.ts', code: 'secret' }] }));
    expect(res.issueKeys).toEqual(['KAN-13', 'KAN-14']);
    expect(Object.keys(res.breaks[0])).not.toContain('path');
  });
  it('refuses a body that is not a report', async () => {
    expect((await post({ repo: 'not a repo', sha: 'zz' })).code).toBe(400);
    expect(parseReport('{').error).toBe('Body is not JSON.');
  });
  it('a replayed older report never replaces a newer run', async () => {
    const now = Math.floor(Date.now() / 1000);
    await post(run({ sha: 'eeeeeee' }), sign(JSON.stringify(run({ sha: 'eeeeeee' })), now));
    const old = await post(run({ sha: 'aaaaaaa' }), sign(JSON.stringify(run({ sha: 'aaaaaaa' })), now - 60));
    expect(old.code).toBe(409);
    expect((await panel('issueGates', {})).runs[0].sha).toBe('eeeeeee');
  });
});

describe('block or warn', () => {
  it('Block (the default) fails until each break is acknowledged on the issue, then the re-run passes, and the issue gets a comment', async () => {
    const first = await post(run());
    expect(first).toMatchObject({ status: 'fail', mode: 'block' });
    expect(first.message).toBe('1 breaking change not acknowledged · acknowledge on KAN-13');
    const view = await ackFirstOpen('Clients already handle null; release note in 2.4.1');
    expect(view.runs[0].breaks[0].acknowledged).toMatchObject({ by: 'Wei Jie', byId: 'weijie', reason: 'Clients already handle null; release note in 2.4.1' });
    expect(state.comments).toEqual([{ issueKey: 'KAN-13', text: 'Dotto · Wei Jie acknowledged OrderDto.price · number → number | null in acme/payments PR #42: Clients already handle null; release note in 2.4.1' }]);
    expect(await post(run())).toMatchObject({ status: 'pass', message: '1 breaking change, all acknowledged.' });
  });
  it('a different break on the same PR asks again: an acknowledgement covers the named change only', async () => {
    await post(run());
    await ackFirstOpen('fine');
    const second = await post(run({ breaks: [priceBreak, { schema: 'OrderDto', field: 'currency', kind: 'field_removed', from: 'string', to: '' }] }));
    expect(second.status).toBe('fail');
    expect(second.breaks.filter((b) => !b.acknowledged).map((b) => b.label)).toEqual(['OrderDto.currency · removed (was string)']);
  });
  it('an acknowledgement belongs to its PR: a later PR with the same break asks again', async () => {
    await post(run());
    await ackFirstOpen('fine for PR 42');
    expect((await post(run({ pr: 43 }))).status).toBe('fail');
  });
  it('two PRs on one issue keep their own runs, and each can be acknowledged', async () => {
    await post(run());
    await post(run({ pr: 43, breaks: [{ schema: 'CartDto', field: 'items', kind: 'field_removed', from: 'ItemDto[]', to: '' }] }));
    const view = await panel('issueGates', {});
    expect(view.runs.map((r) => r.pr).sort()).toEqual([42, 43]);
    await ackFirstOpen('ok', 'KAN-13', (r) => r.pr === 42);
    expect((await post(run())).status).toBe('pass');
    expect((await post(run({ pr: 43, breaks: [{ schema: 'CartDto', field: 'items', kind: 'field_removed', from: 'ItemDto[]', to: '' }] }))).status).toBe('fail');
  });
  it('a PR naming two issues: an acknowledgement on either shows on both', async () => {
    await post(run({ issueKeys: ['KAN-13', 'KAN-14'] }));
    await ackFirstOpen('ok', 'KAN-14');
    const on13 = await panel('issueGates', {}, 'KAN-13');
    expect(on13.runs[0].breaks[0].acknowledged).toMatchObject({ by: 'Wei Jie' });
    expect((await panel('acknowledge', { runId: on13.runs[0].runId, breakId: on13.runs[0].breaks[0].id, reason: 'again' })).error).toBe('Already acknowledged.');
  });
  it('Warn lists the breaks and never fails', async () => {
    await adminHandler('saveMode', { payload: { mode: 'warn' } });
    const res = await post(run());
    expect(res).toMatchObject({ status: 'warn', mode: 'warn' });
    expect(res.message).toMatch(/warn mode: not blocking$/);
  });
  it('a break the repo approved at its base in .dotto/exceptions.json counts, and says where', () => {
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
  it('needs a reason and edit permission on the issue, and two presses keep one', async () => {
    await post(run());
    const { runs: [r] } = await panel('issueGates', {});
    const b = r.breaks[0];
    expect((await panel('acknowledge', { runId: r.runId, breakId: b.id, reason: ' ' })).error).toMatch(/one line why/);
    state.canEdit = false;
    expect((await panel('acknowledge', { runId: r.runId, breakId: b.id, reason: 'ok' })).error).toMatch(/can edit this issue/);
    state.canEdit = true;
    const [a, z] = await Promise.all([panel('acknowledge', { runId: r.runId, breakId: b.id, reason: 'one' }), panel('acknowledge', { runId: r.runId, breakId: b.id, reason: 'two' })]);
    expect([a.error, z.error].filter(Boolean)).toEqual(['Already acknowledged.']);
    expect(Object.keys(state.plain).filter((k) => k.startsWith('ack:'))).toHaveLength(1);
  });
  it('the evidence CSV keeps an acknowledgement after its break leaves the latest run, with the account id, and no cell runs as a formula', async () => {
    await post(run());
    await ackFirstOpen('=HYPERLINK("x")');
    await post(run({ breaks: [] }));
    const { csv, name } = await panel('evidenceCsv');
    expect(name).toBe('dotto-KAN-13.csv');
    const [head, row] = csv.split('\r\n');
    expect(head).toBe('issue,repo,pr,commit,break,could affect,acknowledged by,account id,acknowledged at,reason,reported at,in latest run');
    expect(row).toMatch(/^KAN-13,acme\/payments,42,b41a5b5,OrderDto\.price · number → number \| null,CheckoutService; InvoiceService,Wei Jie,weijie,/);
    expect(row).toContain(`"'=HYPERLINK(""x"")"`);
    expect(row.endsWith(',no')).toBe(true);
  });
  it('the same change gets the same id on every run, and labels read as words', () => {
    expect(breakId('acme/payments', priceBreak)).toBe(breakId('acme/payments', { ...priceBreak, affects: [] }));
    expect(breakId('acme/payments', priceBreak)).not.toBe(breakId('acme/other', priceBreak));
    expect(breakLabel({ schema: 'OrderDto', field: '', kind: 'type_removed', from: 'OrderDto', to: '' })).toBe('OrderDto · type removed');
    expect(breakLabel({ schema: 'OrderDto', field: 'note', kind: 'field_required_changed', from: 'optional', to: 'required' })).toBe('OrderDto.note · optional → required');
  });
});

describe('settings', () => {
  it('only a Jira admin changes the mode or makes a secret; each secret is for one repo', async () => {
    state.admin = false;
    expect((await adminHandler('saveMode', { payload: { mode: 'warn' } })).error).toMatch(/Jira admin/);
    expect((await adminHandler('newSecret', { payload: { repo: 'acme/web' } })).error).toMatch(/Jira admin/);
    state.admin = true;
    expect((await adminHandler('newSecret', { payload: { repo: 'not a repo' } })).error).toMatch(/owner\/name/);
    const { secret, repo } = await adminHandler('newSecret', { payload: { repo: 'https://github.com/acme/web.git' } });
    expect(repo).toBe('acme/web');
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect((await adminHandler('settings', {})).repos.map((r) => r.repo)).toEqual(['acme/web']);
    expect(verifySignature({ body: '{}', timestamp: '1', signature: 'x', secret, now: 1000 })).toBe('Signature does not match this repo\'s CI secret.');
  });
});
