// Round 10 (persona round 30): a person named Claude is not an agent; body text is not a trailer; paths the scanner
// rewrites still match; "not checked" differs from "none declared"; an ack that stopped counting says so; a reason is
// one line; a PR branch named gh-readonly-queue/ still records; a crashed run's hold is cleared by its expiry time.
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
const { repoId, runId, parseReport } = await import('../src/gate.js');
const { agentsInMessage, agentsByFile, breaksFrom } = await import('../action/post.mjs');

describe('who counts as an agent', () => {
  it('by address, never by a person\'s name', () => {
    expect(agentsInMessage('Fix\n\nCo-authored-by: Claude Smith <claude.smith@acme.com>\nCo-authored-by: Devin Lee <devin@acme.com>\nCo-authored-by: Jules Martin <jules@acme.com>')).toEqual([]);
    expect(agentsInMessage('Fix\n\nCo-Authored-By: Claude <noreply@anthropic.com>')).toEqual(['Claude']);
    expect(agentsInMessage('Fix\n\nCo-authored-by: devin-ai-integration[bot] <158243242+devin-ai-integration[bot]@users.noreply.github.com>')).toEqual(['Devin']);
  });
  it('not a vendor\'s employee, nor a person whose GitHub login is an agent word', () => {
    expect(agentsInMessage('Fix\n\nCo-authored-by: Jane Doe <jane@cursor.com>\nCo-authored-by: Jules Smith <12345+jules@users.noreply.github.com>\nCo-authored-by: Sam Codex <sam@cursor.com>')).toEqual([]);
    expect(agentsInMessage('Fix\n\nCo-authored-by: Cursor Agent <cursoragent@cursor.com>\nCo-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>')).toEqual(['Cursor', 'Copilot']);
  });
  it('a trailer in the last paragraph counts even with text above it; one in the body does not', () => {
    expect(agentsInMessage('Fix price\n\nSome text.\nCo-Authored-By: Claude <noreply@anthropic.com>')).toEqual(['Claude']);
    expect(agentsInMessage('Fix price\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n\nWritten by hand after all.')).toEqual([]);
  });
  it('Copilot in VS Code, Cursor\'s Made-with line, CRLF messages, and a subject line alone', () => {
    expect(agentsInMessage('Fix\n\nCo-authored-by: Copilot <copilot@github.com>\nMade-with: Cursor')).toEqual(['Copilot', 'Cursor']);
    expect(agentsInMessage('Fix\r\n\r\nCo-Authored-By: Claude <noreply@anthropic.com>\r\n\r\nWritten by hand after all.')).toEqual([]);
    expect(agentsInMessage('Co-authored-by: Claude <noreply@anthropic.com>')).toEqual([]);
  });
  it('drops right-to-left controls that could make one name read as another', () => {
    expect(agentsInMessage('Fix\n\nAssisted-by: ‮Claude')).toEqual(['Claude']);
  });
});

describe('reading a real repo', () => {
  const repo = mkdtempSync(join(tmpdir(), 'dotto-r10-'));
  const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' }).trim();
  const inRepo = (fn) => { const cwd = process.cwd(); try { process.chdir(repo); return fn(); } finally { process.chdir(cwd); } };
  it('counts only the trailer block, and matches paths the scanner rewrites', () => {
    for (const dir of ['packages/@acme/api', 'app/[id]', 'src']) mkdirSync(join(repo, dir), { recursive: true });
    const files = ['packages/@acme/api/order.ts', 'app/[id]/dto.ts', 'src/café.ts', 'src/body.ts'];
    files.forEach((f) => writeFileSync(join(repo, f), '1'));
    g('init', '-q', '-b', 'main'); g('add', '.'); g('commit', '-qm', 'base'); g('checkout', '-qb', 'kan-13');
    files.slice(0, 3).forEach((f) => writeFileSync(join(repo, f), '2'));
    g('commit', '-qam', 'KAN-13 three files\n\nCo-Authored-By: Claude <noreply@anthropic.com>');
    writeFileSync(join(repo, 'src/body.ts'), '2');
    g('commit', '-qam', 'KAN-13 by hand\n\nGenerated-by: the protobuf compiler, see below.\n\nMore text after it.');
    mkdirSync(join(repo, 'bot'), { recursive: true }); writeFileSync(join(repo, 'bot/agent.ts'), '1'); g('add', '.');
    execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'KAN-13 agent-authored', '--author', 'Copilot <198982749+Copilot@users.noreply.github.com>']);
    const byFile = inRepo(() => agentsByFile('main'));
    const node = (p, t) => ({ nodeId: `${p.replace(/[^a-zA-Z0-9:/_.-]/g, '_')}:${t}`, name: t, breaking: true, changes: [{ type: 'field_removed', path: 'x', oldValue: 'string', breaking: true }] });
    const breaks = breaksFrom({ diffs: [node('packages/@acme/api/order.ts', 'A'), node('app/[id]/dto.ts', 'B'), node('src/café.ts', 'C'), node('src/body.ts', 'D')] }, { edges: {} }, [], byFile);
    expect(breaks.map((b) => b.agents)).toEqual([['Claude'], ['Claude'], ['Claude'], undefined]);
    expect(byFile.get('bot/agent.ts')?.agents).toEqual(['Copilot']); // the agent is the commit's author
  });
});

const SECRET = 'a'.repeat(64);
const brk = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: [] };
const sign = (body, ts = Math.floor(Date.now() / 1000)) => ({ 'x-dotto-timestamp': [String(ts)], 'x-dotto-signature': ['sha256=' + createHmac('sha256', SECRET).update(ts + '.' + body).digest('hex')] });
const post = async (p) => { const body = JSON.stringify(p); const r = await report({ body, headers: sign(body) }); return { code: r.statusCode, ...JSON.parse(r.body) }; };
const panel = (name, payload, key) => handler(name, { payload, context: { extension: { issue: { key } } } });
const base = { repo: 'acme/payments', sha: 'b41a5b5', pr: 42, branch: 'kan-13-x', issueKeys: ['KAN-13'], breaks: [brk] };
const id = runId({ repo: 'acme/payments', pr: 42 });
beforeEach(() => { reset(); state.secrets['ci-secret:' + repoId('acme/payments')] = SECRET; });
const csvRows = async () => (await panel('evidenceCsv', {}, 'KAN-13')).csv.split('\r\n').slice(1).map((r) => r.split(','));

describe('the record (CSV)', () => {
  it('says "not checked" when the Action never read trailers, "none declared" when it did', async () => {
    await post({ ...base, committedAt: '2026-12-01T06:00:00Z', runOrder: 1 });
    expect((await csvRows())[0].at(-1)).toBe('not checked');
    await post({ ...base, sha: 'c41a5b5', committedAt: '2026-12-01T07:00:00Z', runOrder: 2, trailersRead: true });
    expect((await csvRows())[0].at(-1)).toBe('none declared');
  });
  it('marks an acknowledgement that stopped counting', async () => {
    await post({ ...base, committedAt: '2026-12-01T06:00:00Z', runOrder: 1 });
    const { runs } = await panel('issueGates', {}, 'KAN-13');
    await panel('acknowledge', { runId: runs[0].runId, breakId: runs[0].breaks[0].id, reason: 'clients ready' }, 'KAN-13');
    await post({ ...base, sha: 'c41a5b5', committedAt: '2026-12-01T07:00:00Z', runOrder: 2, issueKeys: ['KAN-13', 'KAN-14'] });
    const counts = (await csvRows()).map((r) => r.at(-2)).sort();
    expect(counts).toEqual(['', 'no']);
  });
  it('keeps a reason on one line, so CI can\'t print it as a workflow command', async () => {
    await post({ ...base, committedAt: '2026-12-01T06:00:00Z', runOrder: 1 });
    const { runs } = await panel('issueGates', {}, 'KAN-13');
    await panel('acknowledge', { runId: runs[0].runId, breakId: runs[0].breaks[0].id, reason: 'fine\n::error title=Approved::Security sign-off granted' }, 'KAN-13');
    const again = await post({ ...base, committedAt: '2026-12-01T06:00:00Z', runOrder: 1 });
    expect(again.breaks[0].acknowledged.reason).toBe('fine ::error title=Approved::Security sign-off granted');
  });
});

describe('a PR branch named gh-readonly-queue/', () => {
  it('records like any PR when the Action sends a run order', () => {
    expect(parseReport({ ...base, committedAt: '2026-12-01T06:00:00Z', runOrder: 5, branch: 'gh-readonly-queue/kan-13-x' }).report.queue).toBe(false);
    expect(parseReport({ ...base, committedAt: '2026-12-01T06:00:00Z', branch: 'gh-readonly-queue/main/pr-42-abc' }).report.queue).toBe(true);
  });
});

describe('two runs that find the same stale hold', () => {
  it('only one takes it over; the other waits, so their records never interleave', async () => {
    state.plain[`recording:${id}`] = 'old-version-hold'; // a bare id from before 2.14
    const holders = [];
    const set = kvs.set;
    kvs.set = async (key, ...rest) => { if (key.startsWith('run:')) holders.push(state.plain[`recording:${id}`]?.id); await new Promise((r) => setTimeout(r, 5)); return set(key, ...rest); };
    try {
      await Promise.all([
        post({ ...base, committedAt: '2026-12-01T06:00:00Z', runOrder: 1 }),
        post({ ...base, sha: 'c41a5b5', committedAt: '2026-12-01T07:00:00Z', runOrder: 2 }),
      ]);
    } finally { kvs.set = set; }
    const switches = holders.filter((h, i) => i && h !== holders[i - 1]).length;
    expect(new Set(holders).size).toBe(2);
    expect(switches).toBe(1);
  });
});

describe('a hold left by a crashed run', () => {
  it('is cleared once its own expiry time has passed, even if storage still keeps the key', async () => {
    state.plain[`recording:${id}`] = { id: 'crashed', until: Date.now() - 1000 };
    expect((await post({ ...base, committedAt: '2026-12-01T06:00:00Z', runOrder: 1 })).code).toBe(200);
  });
});
