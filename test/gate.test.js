import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { FakeResolver, WhereConditions, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs, WhereConditions }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));

const { report, handler, adminHandler } = await import('../src/index.js');
const { badSignature, breakId, breakLabel, evaluate, parseReport, repoId, verifySignature } = await import('../src/gate.js');
const { normalRepo } = await import('../src/setup.js');

const SECRET = 'a'.repeat(64);
const priceBreak = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: ['CheckoutService', 'InvoiceService'] };
const run = (over = {}) => ({ repo: 'acme/payments', sha: 'b41a5b5', committedAt: '2026-11-29T06:00:00+08:00', pr: 42, branch: 'KAN-13-nullable-price', issueKeys: ['KAN-13'], breaks: [priceBreak], ...over });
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
    expect((await post(run({ repo: 'acme/other' }))).message).toBe(badSignature('acme/other'));
  });
  it('an unknown repo and a wrong secret get the same 401, so the trigger never says which repos are connected', async () => {
    const unknown = await post(run({ repo: 'acme/other' }));
    const wrong = await post(run(), sign(JSON.stringify(run()), undefined, 'b'.repeat(64)));
    expect([unknown.code, unknown.message]).toEqual([401, badSignature('acme/other')]); // names only the repo the request itself sent
    expect([wrong.code, wrong.message]).toEqual([401, badSignature('acme/payments')]);
  });
  it('repo names ignore case: a secret made for Acme/Payments signs reports from acme/payments, and runs and breaks match', async () => {
    reset();
    const { secret, repo } = await adminHandler('newSecret', { payload: { repo: 'Acme/Payments' } });
    expect(repo).toBe('acme/payments');
    const signed = async (over) => { const body = JSON.stringify(run(over)); return report({ body, headers: sign(body, undefined, secret) }); };
    expect((await signed({ repo: 'ACME/payments' })).statusCode).toBe(200);
    await ackFirstOpen('fine');
    const res = await signed({ repo: 'acme/Payments' });
    expect(JSON.parse(res.body).status).toBe('pass'); // same run, same break id
    expect(parseReport(run({ repo: 'Acme/Payments' })).report.repo).toBe('acme/payments');
    expect(repoId('Acme/Payments')).toBe(repoId('acme/payments'));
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
  it('an older commit\'s run never replaces a newer commit\'s, even when it arrives later', async () => {
    const now = Math.floor(Date.now() / 1000);
    const newer = run({ sha: 'eeeeeee', committedAt: '2026-11-29T07:00:00Z' });
    const older = run({ sha: 'aaaaaaa', committedAt: '2026-11-29T06:00:00Z' });
    expect((await post(newer, sign(JSON.stringify(newer), now - 60))).code).toBe(200);
    const late = await post(older, sign(JSON.stringify(older), now)); // sent after, committed before
    expect(late.code).toBe(409);
    expect((await panel('issueGates', {})).runs[0].sha).toBe('eeeeeee');
    expect((await post(newer)).code).toBe(200); // a re-run of the same commit still records
    expect(parseReport(run({ committedAt: 'yesterday' })).error).toMatch(/committedAt/);
  });
  it('refuses a report it would have to cut instead of passing on part of it', async () => {
    const many = Array.from({ length: 201 }, (_, i) => ({ ...priceBreak, schema: `Dto${i}` }));
    const cut = await post(run({ breaks: many }));
    expect(cut).toMatchObject({ code: 400, status: 'error' });
    expect(cut.message).toMatch(/201 breaking changes; Dotto checks up to 200/);
    expect((await post(run({ breaks: many.slice(0, 200), total: 250 }))).message).toMatch(/250 breaking changes/); // CI's count wins over what arrived
    expect((await post(run({ breaks: many.slice(0, 200), total: 200 }))).code).toBe(200);
  });
  it('refuses an over-long type instead of cutting it, and same-named types in different files are different breaks', async () => {
    const long = await post(run({ breaks: [{ ...priceBreak, to: `{ ${'a: string; '.repeat(30)}}` }] }));
    expect(long).toMatchObject({ code: 400 });
    expect(long.message).toMatch(/OrderDto\.price to is over 200 characters/);
    expect(breakId('acme/payments', { ...priceBreak, node: '1'.repeat(16) })).not.toBe(breakId('acme/payments', { ...priceBreak, node: '2'.repeat(16) }));
    expect(parseReport(run({ breaks: [{ ...priceBreak, node: 'src/OrderDto.ts:OrderDto' }] })).report.breaks[0].node).toBe(''); // a hash or nothing, never a path
  });
});

describe('block or warn', () => {
  it('Block (the default) fails until each break is acknowledged on the issue, then the re-run passes, and the issue gets a comment', async () => {
    const first = await post(run());
    expect(first).toMatchObject({ status: 'fail', mode: 'block' });
    expect(first.message).toBe('1 breaking change not acknowledged · acknowledge on KAN-13 in the Contract changes panel (Dotto icon under the issue title)');
    const view = await ackFirstOpen('Clients already handle null; release note in 2.4.1');
    expect(view.runs[0].breaks[0].acknowledged).toMatchObject({ by: 'Wei Jie', byId: 'weijie', reason: 'Clients already handle null; release note in 2.4.1' });
    expect(state.comments.map(({ issueKey, text }) => ({ issueKey, text }))).toEqual([{ issueKey: 'KAN-13', text: 'Dotto · @Wei Jie acknowledged OrderDto.price · number → number | null in acme/payments PR #42 at b41a5b5\nClients already handle null; release note in 2.4.1' }]);
    // A reader can act on it: the acknowledger is a mention, the PR and commit are links, the change is code.
    const nodes = JSON.stringify(state.comments[0].body);
    expect(nodes).toContain('"type":"mention","attrs":{"id":"weijie"');
    expect(nodes).toContain('"href":"https://github.com/acme/payments/pull/42"');
    expect(nodes).toMatch(/"href":"https:\/\/github\.com\/acme\/payments\/commit\/b41a5b5/);
    expect(nodes).toContain('"type":"blockquote"');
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
    const again = await panel('acknowledge', { runId: on13.runs[0].runId, breakId: on13.runs[0].breaks[0].id, reason: 'again' });
    expect(again.error).toBe('Already acknowledged.');
    expect(again.runs[0].breaks[0].acknowledged).toMatchObject({ by: 'Wei Jie' }); // the second tab gets the current view, not a dead form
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
  it('a key that is not an issue on this site is named, not reported as missing', async () => {
    expect((await post(run({ issueKeys: ['ABC-99'] }))).message).toBe('1 breaking change not acknowledged · ABC-99 isn\'t an issue on this site. Check the project key, or name an issue that exists in a commit subject, then push');
    expect((await post(run({ issueKeys: ['ABC-99', 'ABC-100'] }))).message).toMatch(/ABC-99, ABC-100 aren't issues on this site/);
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
    expect(head).toBe('issue,repo,pr,commit,break,could affect,acknowledged by,account id,acknowledged at,acknowledged at commit,acknowledged on,reason,reported at,mode at run,in latest run,acknowledgement counts,agent named in commit trailers');
    expect(row).toMatch(/^KAN-13,acme\/payments,42,b41a5b5,OrderDto\.price · number → number \| null,"CheckoutService; InvoiceService",Wei Jie,weijie,[^,]+,b41a5b5,/);
    expect(row).toContain(`"'=HYPERLINK(""x"")"`);
    expect(row.endsWith(',no,no,not checked')).toBe(true);
  });
  it('the CSV names the commit a break was acknowledged at, not only the PR\'s latest commit', async () => {
    await post(run());
    await ackFirstOpen('fine at the first commit');
    await post(run({ sha: 'c0ffee1', committedAt: '2026-11-29T09:00:00+08:00' }));
    const [, row] = (await panel('evidenceCsv')).csv.split('\r\n');
    const cells = row.split(',');
    expect(cells[3]).toBe('c0ffee1'); // commit: the latest run
    expect(cells[9]).toBe('b41a5b5'); // acknowledged at commit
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
    await adminHandler('newSecret', { payload: { repo: 'https://github.com/Acme/Web' } });
    expect((await adminHandler('settings', {})).repos.map((r) => r.repo)).toEqual(['acme/web']); // one entry, not two
    expect(verifySignature({ repo: 'acme/web', body: '{}', timestamp: '1', signature: 'x', secret, now: 1000 })).toBe(badSignature('acme/web'));
  });
  it('the settings page names a repo exactly as the server does, so the replace guard sees URLs and other casing', () => {
    for (const input of ['acme/payments', ' Acme/Payments ', 'https://github.com/acme/payments', 'https://github.com/ACME/payments.git', 'https://github.com/acme/payments/']) expect(normalRepo(input)).toBe('acme/payments');
    for (const input of ['acme', 'https://gitlab.com/acme/payments', 'acme/pay ments', '']) expect(normalRepo(input)).toBe('');
  });
});
