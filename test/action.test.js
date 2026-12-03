// The Action end to end: a real git repo, Dotto's own drift.json and graph.json, run.mjs posting to a local
// stand-in for the web trigger that runs the real handler. Exit code 1 until acknowledged, then 0.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeResolver, WhereConditions, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs, WhereConditions }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));
const { report, handler, adminHandler } = await import('../src/index.js');
const { breaksFrom, dependentsOf, issueKeysFrom, nodeHash, prOfRun } = await import('../action/post.mjs');
const { repoId } = await import('../src/gate.js');
const { WORKFLOW } = await import('../src/setup.js');

const ACTION = join(import.meta.dirname, '../action');
const RUN = join(ACTION, 'run.mjs');
const ORDER = nodeHash('src/OrderDto.ts:OrderDto');
const drift = { diffs: [{ nodeId: 'src/OrderDto.ts:OrderDto', name: 'OrderDto', breaking: true, changes: [{ type: 'field_type_changed', path: 'price', oldValue: 'number', newValue: 'number | null', breaking: true }, { type: 'field_added', path: 'note', breaking: false }] }] };
const graph = { edges: {
  a: { source: 'src/OrderDto.ts:OrderDto', target: 'src/CheckoutDto.ts:CheckoutRequest' },
  b: { source: 'src/OrderDto.ts:OrderDto:price', target: 'src/CheckoutDto.ts:CheckoutRequest:order.price' },
  c: { source: 'src/CheckoutDto.ts:CheckoutRequest', target: 'src/CartDto.ts:Cart' },
} };

describe('what the Action sends', () => {
  it('issue keys from the branch and commit subjects only', () => {
    expect(issueKeysFrom('KAN-13-nullable-price', ['KAN-13 make price nullable', 'fix typo (KAN-14)', 'no key'])).toEqual(['KAN-13', 'KAN-14']);
    expect(issueKeysFrom('feature/kan-13-x', ['KAN-14_fix', 'MY_PROJ-7 done', 'use UTF-8 and SHA-256'])).toEqual(['KAN-13', 'KAN-14', 'MY_PROJ-7']);
  });
  it('breaking changes only, with dependents up to three hops, by type name', () => {
    expect(dependentsOf('src/OrderDto.ts:OrderDto', graph.edges)).toEqual(['CheckoutRequest', 'Cart']);
    expect(breaksFrom(drift, graph)).toEqual([{ schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', node: ORDER, affects: ['CheckoutRequest', 'Cart'] }]);
    expect(ORDER).toMatch(/^[0-9a-f]{16}$/); // a hash of the node id, never the path
  });
  it('an exceptions entry approves one exact change: schema, field, kind and to must match, from only if given', () => {
    const exact = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', to: 'number | null', reason: 'v3 migration' };
    expect(breaksFrom(drift, graph, [exact])[0].inRepo).toBe('v3 migration');
    expect(breaksFrom(drift, graph, [{ ...exact, from: 'number' }])[0].inRepo).toBe('v3 migration');
    expect(breaksFrom(drift, graph, [{ ...exact, from: 'string' }])[0].inRepo).toBeUndefined();
    expect(breaksFrom(drift, graph, [{ ...exact, to: 'string' }])[0].inRepo).toBeUndefined(); // a later, different change asks again
    expect(breaksFrom(drift, graph, [{ schema: 'OrderDto', field: 'price', reason: 'any change, forever' }])[0].inRepo).toBeUndefined();
    expect(breaksFrom(drift, graph, [{ schema: 'OrderDto', reason: 'everything' }])[0].inRepo).toBeUndefined();
  });
  it('a merge queue run belongs to its PR; its ref is not read as an issue key', () => {
    expect(prOfRun({ pull_request: { number: 42 } }, 'x')).toBe(42);
    expect(prOfRun({ merge_group: { head_sha: 'a' } }, 'gh-readonly-queue/main/pr-42-0123abcd')).toBe(42);
    expect(prOfRun({}, 'gh-readonly-queue/main/pr-42-0123abcd')).toBe(null);
  });
  it('a deleted, renamed or moved type is one break, and old/new values are always text', () => {
    const removed = { diffs: [{ nodeId: 'src/OrderDto.ts:OrderDto', name: 'OrderDto', changeType: 'removed', breaking: true, changes: [] }] };
    expect(breaksFrom(removed, graph)).toEqual([{ schema: 'OrderDto', field: '', kind: 'type_removed', from: 'OrderDto', to: '', node: ORDER, affects: ['CheckoutRequest', 'Cart'] }]);
    const objectValue = { diffs: [{ nodeId: 'x:A', name: 'A', breaking: true, changes: [{ type: 'field_removed', path: 'b', oldValue: { name: 'b', type: 'string', required: true }, breaking: true }] }] };
    expect(breaksFrom(objectValue, graph)[0].from).toBe('string');
  });
});

describe('the Action as shipped', () => {
  it('runs run.mjs, pins the scanner inside the Action, and the README shows the same workflow as the settings page', () => {
    const yml = readFileSync(join(ACTION, 'action.yml'), 'utf8');
    expect(yml).toContain('run: node "$GITHUB_ACTION_PATH/run.mjs"');
    expect(yml).not.toMatch(/^ {2}dotto:/m); // no input to swap the scanner
    expect(yml).toContain("DOTTO_PKG: '@natalietdg/dotto@1.1.5'");
    expect(yml).toContain('github.event.merge_group.base_sha');
    expect(WORKFLOW).not.toMatch(/push:/);
    expect(WORKFLOW).toMatch(/pull_request:\n {2}merge_group:/);
    expect(readFileSync(join(import.meta.dirname, '../README.md'), 'utf8')).toContain(WORKFLOW.replace(/\\\$/g, '$'));
  });
});

describe('the check, end to end', () => {
  let url;
  let repo;
  let head;
  const secret = 'c'.repeat(64);
  beforeAll(async () => {
    const server = createServer((req, res) => { let body = ''; req.on('data', (d) => { body += d; }); req.on('end', async () => {
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, [v]]));
      const out = await report({ body, headers });
      res.writeHead(out.statusCode, { 'Content-Type': 'application/json' }); res.end(out.body);
    }); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${server.address().port}/`;
    repo = mkdtempSync(join(tmpdir(), 'dotto-action-'));
    const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
    g('init', '-q', '-b', 'main'); writeFileSync(join(repo, 'a.txt'), '1'); g('add', '.'); g('commit', '-qm', 'base');
    g('checkout', '-qb', 'KAN-13-nullable-price'); writeFileSync(join(repo, 'a.txt'), '2'); g('commit', '-qam', 'KAN-13 price can be null');
    head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    writeFileSync(join(repo, 'graph.json'), JSON.stringify(graph));
  });
  const writeDrift = (headCommit = head) => writeFileSync(join(repo, 'drift.json'), JSON.stringify({ ...drift, headCommit }));
  beforeEach(() => { reset(); state.secrets[`ci-secret:${repoId('acme/payments')}`] = secret; writeDrift(); });
  const runAction = (extra = {}, entry = RUN) => new Promise((resolve) => execFile('node', [entry], { cwd: repo, env: { ...process.env, DOTTO_URL: url, DOTTO_SECRET: secret, DOTTO_BASE: 'main', DOTTO_SCAN_EXIT: '1', GITHUB_REPOSITORY: 'acme/payments', GITHUB_HEAD_REF: 'KAN-13-nullable-price', GITHUB_EVENT_PATH: '', ...extra } }, (err, stdout) => resolve({ code: err ? err.code : 0, out: stdout })));

  it('fails, then passes once the break is acknowledged on KAN-13; Warn passes with a warning', async () => {
    const first = await runAction();
    expect(first.code).toBe(1);
    expect(first.out).toContain('✗ OrderDto.price · number → number | null · could affect CheckoutRequest, Cart');
    expect(first.out).toContain('::error title=Dotto contract check::Dotto · 1 breaking change not acknowledged · acknowledge on KAN-13');
    const [run] = (await handler('issueGates', { context: { extension: { issue: { key: 'KAN-13' } } } })).runs;
    await handler('acknowledge', { payload: { runId: run.runId, breakId: run.breaks[0].id, reason: 'Clients handle null since 2.3' }, context: { extension: { issue: { key: 'KAN-13' } } } });
    const second = await runAction();
    expect(second.code).toBe(0);
    expect(second.out).toContain('✓ OrderDto.price · number → number | null · could affect CheckoutRequest, Cart · acknowledged by Wei Jie: Clients handle null since 2.3');
    reset(); state.secrets[`ci-secret:${repoId('acme/payments')}`] = secret;
    await adminHandler('saveMode', { payload: { mode: 'warn' } });
    const warned = await runAction();
    expect(warned.code).toBe(0);
    expect(warned.out).toContain('::warning title=Dotto contract check::Dotto · 1 breaking change not acknowledged');
  });
  it('runs from a path with a space, through a symlink: it never exits 0 having sent nothing', async () => {
    const odd = join(mkdtempSync(join(tmpdir(), 'dotto path ')), 'linked action');
    symlinkSync(ACTION, odd);
    const res = await runAction({}, join(odd, 'run.mjs'));
    expect(res.code).toBe(1);
    expect(res.out).toContain('::error title=Dotto contract check::Dotto · 1 breaking change not acknowledged · acknowledge on KAN-13');
  });
  it('sends the head commit\'s time, so Jira orders runs by commit, not arrival', async () => {
    await runAction();
    const [run] = Object.entries(state.plain).filter(([k]) => k.startsWith('run:')).map(([, v]) => v);
    expect(run.committedAt).toBe(execFileSync('git', ['-C', repo, 'show', '-s', '--format=%cI', 'HEAD'], { encoding: 'utf8' }).trim());
  });
  it('a merge queue run sees the acknowledgements given on its PR', async () => {
    const event = (body) => { const file = join(repo, '..', `event-${Math.random()}.json`); writeFileSync(file, JSON.stringify(body)); return file; };
    expect((await runAction({ GITHUB_EVENT_PATH: event({ pull_request: { number: 42, head: { sha: head } } }) })).code).toBe(1);
    const [run] = (await handler('issueGates', { context: { extension: { issue: { key: 'KAN-13' } } } })).runs;
    await handler('acknowledge', { payload: { runId: run.runId, breakId: run.breaks[0].id, reason: 'ok' }, context: { extension: { issue: { key: 'KAN-13' } } } });
    const queued = await runAction({ GITHUB_HEAD_REF: '', GITHUB_REF_NAME: `gh-readonly-queue/main/pr-42-${head}`, GITHUB_EVENT_PATH: event({ merge_group: { head_sha: head, base_sha: 'x' } }) });
    expect(queued.code).toBe(0);
    expect(queued.out).not.toContain('PR-42');
  });
  it('a PR with more breaks than Jira keeps fails with the count instead of passing on part of them', async () => {
    const many = { diffs: Array.from({ length: 201 }, (_, i) => ({ nodeId: `src/D${i}.ts:D${i}`, name: `D${i}`, breaking: true, changes: [{ type: 'field_removed', path: 'x', oldValue: 'string', breaking: true }] })) };
    writeFileSync(join(repo, 'drift.json'), JSON.stringify({ ...many, headCommit: head }));
    const res = await runAction();
    expect(res.code).toBe(1);
    expect(res.out).toContain('::error title=Dotto contract check::Dotto · This PR has 201 breaking changes; Dotto checks up to 200');
  });
  it('a Dependabot PR with no secrets fails with how to fix it; anyone else without secrets fails', async () => {
    const bot = await runAction({ DOTTO_SECRET: '', GITHUB_ACTOR: 'dependabot[bot]' });
    expect(bot.code).toBe(1);
    expect(bot.out).toContain('::error title=Dotto contract check::Dotto · not checked: GitHub gives Dependabot pull requests no Actions secrets');
    const person = await runAction({ DOTTO_SECRET: '', GITHUB_ACTOR: 'mei' });
    expect(person.code).toBe(1);
    expect(person.out).toContain('::error title=Dotto contract check::Dotto · Set DOTTO_URL and DOTTO_SECRET');
  });
  it('a crashed, missing or stale scan fails the check instead of passing it', async () => {
    expect((await runAction({ DOTTO_SCAN_EXIT: '2' })).out).toContain('::error title=Dotto contract check::Dotto · dotto scan failed');
    writeDrift('0'.repeat(40));
    const stale = await runAction();
    expect(stale.code).toBe(1);
    expect(stale.out).toContain('wrote no result for this commit');
    writeDrift();
    expect((await runAction({ DOTTO_BASE: '' })).out).toContain('No base commit');
    expect((await runAction({ DOTTO_BASE: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' })).out).toContain('fetch-depth: 0');
  });
  it('a fork PR with no secrets fails, so a required check never shows green unchecked', async () => {
    writeFileSync(join(repo, '..', 'fork-event.json'), JSON.stringify({ pull_request: { number: 7, head: { repo: { fork: true } } } }));
    const res = await runAction({ DOTTO_SECRET: '', GITHUB_EVENT_PATH: join(repo, '..', 'fork-event.json') });
    expect(res.code).toBe(1);
    expect(res.out).toContain('::error title=Dotto contract check::Dotto · not checked: GitHub gives no secrets to pull requests from forks');
  });
  it('a wrong secret fails the check instead of passing it', async () => {
    state.secrets[`ci-secret:${repoId('acme/payments')}`] = 'd'.repeat(64);
    const res = await runAction();
    expect(res.code).toBe(1);
    expect(res.out).toContain('::error title=Dotto contract check::Dotto · No CI secret matches acme/payments');
  });
  it('the exceptions file counts only as it is at the PR base: a PR cannot approve its own break', async () => {
    mkdirSync(join(repo, '.dotto'), { recursive: true });
    const exceptions = JSON.stringify([{ schema: 'OrderDto', field: 'price', kind: 'field_type_changed', to: 'number | null', reason: 'v3 migration' }]);
    writeFileSync(join(repo, '.dotto/exceptions.json'), exceptions);
    expect((await runAction()).code).toBe(1); // added in the PR's working tree, not at main
    const base = commitExceptionsOnMain(exceptions);
    const res = await runAction({ DOTTO_BASE: base });
    expect(res.code).toBe(0);
    expect(res.out).toContain('approved in the repo: v3 migration');
    expect(res.out).not.toContain('::warning');
  });
  it('warns when the exceptions file at the base is not JSON or not a list, and applies none', async () => {
    const broken = await runAction({ DOTTO_BASE: commitExceptionsOnMain('{ not json') });
    expect(broken.code).toBe(1);
    expect(broken.out).toMatch(/::warning::Dotto · \.dotto\/exceptions\.json at [0-9a-f]{12} is not valid JSON/);
    const notList = await runAction({ DOTTO_BASE: commitExceptionsOnMain(JSON.stringify({ schema: 'OrderDto', field: 'price', kind: 'field_type_changed', to: 'number | null' })) });
    expect(notList.code).toBe(1);
    expect(notList.out).toContain('is not a list, so no exceptions apply');
  });
  // Commits .dotto/exceptions.json with `content` on main and returns that commit, the PR's new base.
  function commitExceptionsOnMain(content) {
    const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
    const file = join(repo, '.dotto/exceptions.json');
    rmSync(file, { force: true }); // an untracked copy on the branch would block the checkout
    g('checkout', '-q', 'main'); mkdirSync(join(repo, '.dotto'), { recursive: true }); writeFileSync(file, content);
    g('add', '.dotto/exceptions.json'); g('commit', '-qm', 'exceptions'); const base = g('rev-parse', 'HEAD').trim(); g('checkout', '-q', 'KAN-13-nullable-price');
    return base;
  }
});
