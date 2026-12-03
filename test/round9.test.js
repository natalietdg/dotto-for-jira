// Round 9: agent names from commit trailers. Self-reported, per file, shown as such; they never change the check
// or a break's identity, so an acknowledgement still counts when the trailers change.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeResolver, WhereConditions, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs, WhereConditions }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));
const { report, handler } = await import('../src/index.js');
const { repoId, parseReport } = await import('../src/gate.js');
const { agentsInMessage, agentsByFile, breaksFrom } = await import('../action/post.mjs');

describe('agent names in a commit message', () => {
  it('keeps known agents from Co-Authored-By by short name; Assisted-by / Generated-by only when they name a known agent (round 31 QA #3)', () => {
    expect(agentsInMessage('Fix\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>')).toEqual(['Claude']);
    expect(agentsInMessage('Fix\n\nco-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>\nCo-authored-by: Mei Tan <mei@acme.com>')).toEqual(['Copilot']);
    expect(agentsInMessage('Fix\n\nAssisted-by: AcmeBot 2\nGenerated-by: in-house agent')).toEqual([]);
    expect(agentsInMessage('Fix: the claude config\n\nNo trailers here')).toEqual([]);
  });
});

describe('which breaks the trailers belong to', () => {
  it('a trailered commit marks breaks in the files it changed, with its short sha, and no other file', () => {
    const repo = mkdtempSync(join(tmpdir(), 'dotto-agents-'));
    const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' }).trim();
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'src/order.dto.ts'), '1'); writeFileSync(join(repo, 'src/user.dto.ts'), '1');
    g('init', '-q', '-b', 'main'); g('add', '.'); g('commit', '-qm', 'base'); g('checkout', '-qb', 'kan-13-price');
    writeFileSync(join(repo, 'src/order.dto.ts'), '2'); g('commit', '-qam', 'KAN-13 nullable price\n\nCo-Authored-By: Claude <noreply@anthropic.com>');
    const sha = g('rev-parse', '--short=7', 'HEAD');
    writeFileSync(join(repo, 'src/user.dto.ts'), '2'); g('commit', '-qam', 'KAN-13 rename by hand');
    const cwd = process.cwd();
    let byFile;
    try { process.chdir(repo); byFile = agentsByFile('main'); } finally { process.chdir(cwd); }
    const drift = { diffs: [
      { nodeId: 'src/order.dto.ts:OrderDto', name: 'OrderDto', breaking: true, changes: [{ type: 'field_type_changed', path: 'price', oldValue: 'number', newValue: 'number | null', breaking: true }] },
      { nodeId: 'src/user.dto.ts:UserDto', name: 'UserDto', breaking: true, changes: [{ type: 'field_removed', path: 'email', oldValue: 'string', breaking: true }] },
    ] };
    const [order, user] = breaksFrom(drift, { edges: {} }, [], byFile);
    expect(order).toMatchObject({ agents: ['Claude'], agentCommit: sha });
    expect(user.agents).toBeUndefined(); // nothing declared: no label at all
  });
});

const SECRET = 'a'.repeat(64);
const brk = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: [] };
const sign = (body, ts = Math.floor(Date.now() / 1000)) => ({ 'x-dotto-timestamp': [String(ts)], 'x-dotto-signature': ['sha256=' + createHmac('sha256', SECRET).update(ts + '.' + body).digest('hex')] });
const post = async (p) => { const body = JSON.stringify(p); const r = await report({ body, headers: sign(body) }); return { code: r.statusCode, ...JSON.parse(r.body) }; };
const panel = (name, payload, key) => handler(name, { payload, context: { extension: { issue: { key } } } });
const base = { repo: 'acme/payments', sha: 'b41a5b5', pr: 42, branch: 'kan-13-x', issueKeys: ['KAN-13'] };
beforeEach(() => { reset(); state.secrets['ci-secret:' + repoId('acme/payments')] = SECRET; });

describe('agent names in Jira', () => {
  it('are capped and cleaned, and a bad commit is dropped', () => {
    const { report: r } = parseReport({ ...base, committedAt: '2026-12-01T06:00:00Z', breaks: [{ ...brk, agents: ['Claude', 'Claude', '', 'a'.repeat(99), 'B', 'C', 'D', 'E'], agentCommit: 'not a sha' }] });
    expect(r.breaks[0].agents).toEqual(['Claude', 'a'.repeat(60), 'B', 'C', 'D']);
    expect(r.breaks[0].agentCommit).toBe('');
  });
  it('show on the break, and an acknowledgement still counts when a later run names no agent', async () => {
    await post({ ...base, committedAt: '2026-12-01T06:00:00Z', runOrder: 1, breaks: [{ ...brk, agents: ['Claude'], agentCommit: 'b41a5b5' }] });
    const { runs } = await panel('issueGates', {}, 'KAN-13');
    expect(runs[0].breaks[0]).toMatchObject({ agents: ['Claude'], agentCommit: 'b41a5b5' });
    await panel('acknowledge', { runId: runs[0].runId, breakId: runs[0].breaks[0].id, reason: 'clients ready' }, 'KAN-13');
    expect(state.comments.at(-1).body ?? JSON.stringify(state.comments.at(-1))).not.toMatch(/Claude/); // the comment names the person only
    const later = await post({ ...base, sha: 'c41a5b5', committedAt: '2026-12-01T07:00:00Z', runOrder: 2, breaks: [brk] });
    expect(later.status).toBe('pass');
  });
  it('the CSV says "none declared", never blank or "human"', async () => {
    await post({ ...base, committedAt: '2026-12-01T06:00:00Z', runOrder: 1, trailersRead: true, breaks: [brk, { ...brk, field: 'currency', agents: ['Copilot'], agentCommit: 'b41a5b5' }] });
    const { csv } = await panel('evidenceCsv', {}, 'KAN-13');
    const [head, ...rows] = csv.split('\r\n');
    expect(head.endsWith('agent named in commit trailers')).toBe(true);
    expect(rows.map((r) => r.split(',').at(-1)).sort()).toEqual(['Copilot', 'none declared']);
  });
});
