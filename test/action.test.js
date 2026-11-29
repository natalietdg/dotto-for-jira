// The Action end to end: a real git repo, Dotto's own drift.json and graph.json, post.mjs posting to a local
// stand-in for the web trigger that runs the real handler. Exit code 1 until acknowledged, then 0.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeResolver, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));
const { report, handler, adminHandler } = await import('../src/index.js');
const { breaksFrom, dependentsOf, issueKeysFrom } = await import('../action/post.mjs');

const POST = join(import.meta.dirname, '../action/post.mjs');
const drift = { diffs: [{ nodeId: 'src/OrderDto.ts:OrderDto', name: 'OrderDto', breaking: true, changes: [{ type: 'field_type_changed', path: 'price', oldValue: 'number', newValue: 'number | null', breaking: true }, { type: 'field_added', path: 'note', breaking: false }] }] };
const graph = { edges: {
  a: { source: 'src/OrderDto.ts:OrderDto', target: 'src/CheckoutDto.ts:CheckoutRequest' },
  b: { source: 'src/OrderDto.ts:OrderDto:price', target: 'src/CheckoutDto.ts:CheckoutRequest:order.price' },
  c: { source: 'src/CheckoutDto.ts:CheckoutRequest', target: 'src/CartDto.ts:Cart' },
} };

describe('what the Action sends', () => {
  it('issue keys from the branch and commit subjects only', () => {
    expect(issueKeysFrom('KAN-13-nullable-price', ['KAN-13 make price nullable', 'fix typo (KAN-14)', 'no key'])).toEqual(['KAN-13', 'KAN-14']);
  });
  it('breaking changes only, with dependents up to three hops, by type name', () => {
    expect(dependentsOf('src/OrderDto.ts:OrderDto', graph.edges)).toEqual(['CheckoutRequest', 'Cart']);
    expect(breaksFrom(drift, graph)).toEqual([{ schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: ['CheckoutRequest', 'Cart'] }]);
  });
  it('a change listed in .dotto/exceptions.json carries its reason', () => {
    expect(breaksFrom(drift, graph, [{ schema: 'OrderDto', field: 'price', reason: 'v3 migration' }])[0].inRepo).toBe('v3 migration');
  });
});

describe('the check, end to end', () => {
  let url;
  let repo;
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
    writeFileSync(join(repo, 'drift.json'), JSON.stringify(drift)); writeFileSync(join(repo, 'graph.json'), JSON.stringify(graph));
  });
  beforeEach(() => { reset(); state.secrets['ci-secret'] = secret; });
  const runAction = () => new Promise((resolve) => execFile('node', [POST], { cwd: repo, env: { ...process.env, DOTTO_URL: url, DOTTO_SECRET: secret, DOTTO_BASE: 'main', GITHUB_REPOSITORY: 'acme/payments', GITHUB_HEAD_REF: 'KAN-13-nullable-price', GITHUB_EVENT_PATH: '' } }, (err, stdout) => resolve({ code: err ? err.code : 0, out: stdout })));

  it('fails, then passes once the break is acknowledged on KAN-13; Warn passes with a warning', async () => {
    const first = await runAction();
    expect(first.code).toBe(1);
    expect(first.out).toContain('✗ OrderDto.price · number → number | null · could affect CheckoutRequest, Cart');
    expect(first.out).toContain('::error::Dotto · 1 breaking change not acknowledged · acknowledge on KAN-13');
    const [run] = (await handler('issueGates', { context: { extension: { issue: { key: 'KAN-13' } } } })).runs;
    await handler('acknowledge', { payload: { breakId: run.breaks[0].id, reason: 'Clients handle null since 2.3' }, context: { extension: { issue: { key: 'KAN-13' } } } });
    const second = await runAction();
    expect(second.code).toBe(0);
    expect(second.out).toContain('✓ OrderDto.price · number → number | null · could affect CheckoutRequest, Cart · acknowledged by Wei Jie: Clients handle null since 2.3');
    reset(); state.secrets['ci-secret'] = secret;
    await adminHandler('saveMode', { payload: { mode: 'warn' } });
    const warned = await runAction();
    expect(warned.code).toBe(0);
    expect(warned.out).toContain('::warning::Dotto · 1 breaking change not acknowledged');
  });
  it('a wrong secret fails the check instead of passing it', async () => {
    state.secrets['ci-secret'] = 'd'.repeat(64);
    const res = await runAction();
    expect(res.code).toBe(1);
    expect(res.out).toContain('::error::Dotto · Signature does not match');
  });
  it('the repo exceptions file counts without Jira', async () => {
    mkdirSync(join(repo, '.dotto'), { recursive: true });
    writeFileSync(join(repo, '.dotto/exceptions.json'), JSON.stringify([{ schema: 'OrderDto', field: 'price', reason: 'v3 migration' }]));
    const res = await runAction();
    expect(res.code).toBe(0);
    expect(res.out).toContain('approved in the repo: v3 migration');
    writeFileSync(join(repo, '.dotto/exceptions.json'), '[]');
  });
});
