// Round 11 (persona round 31, 2026-12-03): a PR can't narrow the scan; an empty scan isn't a pass; moved and deleted
// issues keep their acknowledgements; trailers without an address name known agents only; more branch types; the
// CI log leads with the verdict and links the issue; runs keep their mode; admins pick projects and disconnect repos.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeResolver, WhereConditions, forgeApi, kvs, reset, state } from './fake.js';

vi.mock('@forge/kvs', () => ({ kvs, WhereConditions }));
vi.mock('@forge/api', () => forgeApi);
vi.mock('@forge/resolver', () => ({ default: FakeResolver }));
const { report, handler, adminHandler } = await import('../src/index.js');
const { badSignature, evaluate, repoId, withoutBranchType } = await import('../src/gate.js');
const { agentsInMessage, branchAlternatesFrom, issueKeysFrom } = await import('../action/post.mjs');

const ROOT = join(import.meta.dirname, '..');
const source = (path) => readFileSync(join(ROOT, path), 'utf8');
const SECRET = 'a'.repeat(64);
const brk = { schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: [] };
const sign = (body, ts = Math.floor(Date.now() / 1000)) => ({ 'x-dotto-timestamp': [String(ts)], 'x-dotto-signature': [`sha256=${createHmac('sha256', SECRET).update(`${ts}.${body}`).digest('hex')}`] });
const post = async (p) => { const body = JSON.stringify(p); const r = await report({ body, headers: sign(body) }); return { code: r.statusCode, ...JSON.parse(r.body) }; };
const panel = (name, payload, key = 'KAN-13') => handler(name, { payload, context: { extension: { issue: { key } } } });
let order = 0;
const run = (over = {}) => ({ repo: 'acme/payments', sha: 'b41a5b5', committedAt: '2026-12-03T06:00:00Z', runOrder: ++order, pr: 42, branch: 'kan-13-x', issueKeys: ['KAN-13'], breaks: [brk], ...over });
const ackFirstOpen = async (key = 'KAN-13') => {
  const [r] = (await panel('issueGates', {}, key)).runs;
  return panel('acknowledge', { runId: r.runId, breakId: r.breaks.find((b) => !b.acknowledged).id, reason: 'clients handle null' }, key);
};
beforeEach(() => { reset(); state.secrets[`ci-secret:${repoId('acme/payments')}`] = SECRET; });

describe('acknowledgements that keep counting (QA #1, #2)', () => {
  it('an issue moved to another project keeps its acknowledgement', async () => {
    expect((await post(run())).status).toBe('fail');
    await ackFirstOpen();
    state.issues = new Set(['NEW-1', 'KAN-14']); state.moved = { 'KAN-13': 'NEW-1' };
    const next = await post(run({ sha: 'c41a5b5' }));
    expect(next.issueKeys).toEqual(['NEW-1']);
    expect(next.status).toBe('pass');
  });
  it('an issue deleted before the acknowledgement doesn\'t hide it in the panel or the CSV', async () => {
    await post(run({ issueKeys: ['KAN-13', 'KAN-14'] }));
    state.issues.delete('KAN-14');
    const after = await ackFirstOpen();
    expect(after.runs[0].breaks[0].acknowledged?.by).toBe('Wei Jie');
    expect((await panel('evidenceCsv', {})).csv.split('\r\n')[1]).toMatch(/,yes,/);
  });
});

describe('who counts as an agent (QA #3)', () => {
  it('Generated-by, Assisted-by and Made-with name an agent only by its address or a known agent name', () => {
    expect(agentsInMessage('Fix\n\nGenerated-by: protoc 25.1')).toEqual([]);
    expect(agentsInMessage('Fix\n\nAssisted-by: Jane Doe <jane@acme.com>')).toEqual([]);
    expect(agentsInMessage('Fix\n\nAssisted-by: Claude <noreply@anthropic.com>\nMade-with: Cursor')).toEqual(['Claude', 'Cursor']);
  });
});

describe('issue keys from branches (QA #4, #5, persona M1)', () => {
  it('conventional-commit type words come off a branch key', () => {
    for (const type of ['perf', 'ci', 'build', 'style', 'revert']) expect(issueKeysFrom(`${type}_kan-13-x`, [])).toContain('KAN-13');
    expect(withoutBranchType('REVERT_KAN-13')).toBe('KAN-13');
  });
  it('a key a commit subject names stays even when the branch names a longer real key', async () => {
    state.issues = new Set(['DOCS_PORTAL-12', 'PORTAL-12']);
    await adminHandler('saveProjects', { payload: { projects: 'DOCS_PORTAL, PORTAL' } }); // two projects, so both keys may hold acknowledgements
    expect(branchAlternatesFrom('docs_portal-12-x', ['PORTAL-12 fix'])).toEqual([]);
    expect(branchAlternatesFrom('docs_portal-12-x', [])).toEqual(['PORTAL-12']);
    const named = await post(run({ branch: 'docs_portal-12-x', issueKeys: ['DOCS_PORTAL-12', 'PORTAL-12'], branchAlternates: [] }));
    expect(named.issueKeys.sort()).toEqual(['DOCS_PORTAL-12', 'PORTAL-12']);
    const branchOnly = await post(run({ pr: 43, branch: 'docs_portal-12-x', issueKeys: ['DOCS_PORTAL-12', 'PORTAL-12'], branchAlternates: ['PORTAL-12'] }));
    expect(branchOnly.issueKeys).toEqual(['DOCS_PORTAL-12']);
  });
  it('an agent branch\'s issue-42 is not a Jira key, and "no key" says how to add one', () => {
    expect(issueKeysFrom('claude/issue-42-20261203-0101', [])).toEqual([]);
    expect(evaluate({ repo: 'a/b', issueKeys: [], breaks: [brk] }).message).toMatch(/Put one in a commit subject \(an empty commit works/);
    expect(evaluate({ repo: 'a/b', issueKeys: ['ABC-99'], breaks: [brk] }, { knownIssueKeys: [] }).message).toMatch(/ABC-99 isn't an issue on this site\. Check the project key/);
  });
});

describe('the recording hold (QA #6)', () => {
  it('a storage error is not reported as another run recording', async () => {
    const set = kvs.set;
    kvs.set = async (k, v, o) => { if (k.startsWith('recording:')) throw new Error('500 from storage'); return set(k, v, o); };
    try {
      const res = await post(run());
      expect([res.code, res.message]).toEqual([503, 'Jira storage didn\'t answer, so nothing was checked. Re-run the check in a minute.']);
    } finally { kvs.set = set; }
  });
});

describe('what was scanned (persona H2)', () => {
  it('a scan that matched no contract file fails in Block and warns in Warn, never reads as "no breaking changes"', () => {
    const empty = { repo: 'a/b', issueKeys: ['KAN-13'], breaks: [], contractFiles: 0 };
    expect(evaluate(empty)).toMatchObject({ status: 'fail', message: expect.stringMatching(/^No contract files found/) });
    expect(evaluate(empty, { mode: 'warn' }).status).toBe('warn');
    expect(evaluate({ ...empty, contractFiles: 3 }).status).toBe('pass');
  });
  it('the README names the default globs and protecting .dotto/', () => {
    const readme = source('README.md');
    expect(readme).toContain('`*.dto.ts`');
    expect(readme).toMatch(/Protect `\.github\/` and `\.dotto\/` with a `CODEOWNERS` entry/);
  });
});

describe('where acknowledgements count (persona H3)', () => {
  it('with projects set, an issue in another project can\'t hold an acknowledgement', async () => {
    state.issues.add('SBX-1');
    expect((await adminHandler('saveProjects', { payload: { projects: 'kan, PAY' } })).projects).toEqual(['KAN', 'PAY']);
    expect((await adminHandler('saveProjects', { payload: { projects: 'not-a-key' } })).error).toMatch(/isn't a project key/);
    const sandbox = await post(run({ branch: 'sbx-1-price', issueKeys: ['SBX-1'] }));
    expect(sandbox.status).toBe('fail');
    expect(sandbox.message).toMatch(/SBX-1 is in a project Dotto settings don't accept/);
    expect((await panel('acknowledge', { runId: 'x', breakId: 'y', reason: 'fine' }, 'SBX-1')).error).toMatch(/don't accept acknowledgements in SBX/);
    expect((await post(run({ pr: 44 }))).issueKeys).toEqual(['KAN-13']);
  });
  it('with no projects list, an acknowledgement on an issue outside the branch key\'s project does not count', async () => {
    state.issues.add('SBX-1');
    const first = await post(run({ issueKeys: ['KAN-13', 'SBX-1'] })); // branch kan-13-x, a commit subject names SBX-1
    expect(first.issueKeys).toEqual(['KAN-13']);
    expect((await panel('issueGates', {}, 'SBX-1')).runs).toEqual([]); // no run is kept on SBX-1, so nothing to acknowledge there
    expect((await post(run({ sha: 'c41a5b5', issueKeys: ['KAN-13', 'SBX-1'] }))).status).toBe('fail');
    await ackFirstOpen('KAN-13');
    expect((await post(run({ sha: 'd41a5b5', issueKeys: ['KAN-13', 'SBX-1'] }))).status).toBe('pass');
  });
  it('the CSV marks an acknowledgement on an issue outside the run\'s projects', async () => {
    state.issues.add('SBX-1');
    await adminHandler('saveProjects', { payload: { projects: 'KAN, SBX' } }); // the run is recorded while SBX holds acknowledgements
    const breaks = [brk, { ...brk, field: 'total' }];
    await post(run({ issueKeys: ['KAN-13', 'SBX-1'], breaks }));
    await ackFirstOpen('SBX-1');
    await adminHandler('saveProjects', { payload: { projects: '' } }); // back to the default: KAN, the branch key's project
    const [head, ...rows] = (await panel('evidenceCsv', {})).csv.split('\r\n').map((l) => l.split(','));
    const col = (name) => head.indexOf(name);
    expect(rows.find((r) => r[col('acknowledged on')] === 'SBX-1')?.[col('acknowledgement counts')]).toBe('no');
    expect(rows.some((r) => r[col('acknowledgement counts')] === 'yes')).toBe(false);
    expect((await ackFirstOpen('SBX-1')).error).toMatch(/count only in KAN/);
    expect((await post(run({ sha: 'c41a5b5', issueKeys: ['KAN-13', 'SBX-1'], breaks }))).status).toBe('fail');
  });
});

describe('each run keeps its mode (persona M2)', () => {
  it('a run judged in Warn stays Warn after the admin switches to Block, in the panel and the CSV', async () => {
    await adminHandler('saveMode', { payload: { mode: 'warn' } });
    expect((await post(run())).status).toBe('warn');
    await adminHandler('saveMode', { payload: { mode: 'block' } });
    const [r] = (await panel('issueGates', {})).runs;
    expect([r.mode, r.status]).toEqual(['warn', 'warn']);
    const [head, row] = (await panel('evidenceCsv', {})).csv.split('\r\n');
    expect(row.split(',')[head.split(',').indexOf('mode at run')]).toBe('Warn');
  });
});

describe('settings (persona L3, design #2, #5, #23)', () => {
  it('an admin disconnects a repo: its secret is gone and its reports are refused', async () => {
    await adminHandler('newSecret', { payload: { repo: 'acme/web' } });
    state.admin = false;
    expect((await adminHandler('removeRepo', { payload: { repo: 'acme/payments' } })).error).toMatch(/Jira admin/);
    state.admin = true;
    expect((await adminHandler('removeRepo', { payload: { repo: 'acme/payments' } })).repos.map((r) => r.repo)).toEqual(['acme/web']);
    expect((await post(run())).code).toBe(401);
  });
  it('each repo shows its last report, and once the admin page sends the site address, CI gets a link to the issue', async () => {
    await adminHandler('newSecret', { payload: { repo: 'acme/payments' } });
    state.secrets[`ci-secret:${repoId('acme/payments')}`] = SECRET; // sign with the test's secret
    await adminHandler('settings', { payload: { siteUrl: 'javascript:alert(1)' } });
    expect((await post(run())).issueLinks).toEqual({});
    await adminHandler('settings', { payload: { siteUrl: 'https://acme.atlassian.net' } });
    expect((await post(run())).issueLinks).toEqual({ 'KAN-13': 'https://acme.atlassian.net/browse/KAN-13' });
    const [repo] = (await adminHandler('settings', {})).repos;
    expect(repo.lastReport).toMatchObject({ pr: 42, status: 'fail' });
  });
  it('a wrong secret names the repo it has to be made for', async () => {
    expect(badSignature('acme/web')).toBe('No CI secret matches acme/web. In Jira\'s Dotto settings, make a secret for exactly that repo and add it in GitHub as DOTTO_SECRET.');
  });
});

describe('the Action (persona H1, H2, design #1, #2, #3, #4, #5, #7)', () => {
  let url; let repo; let head;
  const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' }).trim();
  const graph = { nodes: { 'src/order.dto.ts:OrderDto': { filePath: 'src/order.dto.ts' }, 'src/order.dto.ts:OrderDto:price': {}, 'src/invoice.dto.ts:InvoiceDto': { filePath: 'src/invoice.dto.ts' } }, edges: {} };
  const drift = { diffs: [{ nodeId: 'src/order.dto.ts:OrderDto', name: 'OrderDto', breaking: true, changes: [{ type: 'field_type_changed', path: 'price', oldValue: 'number', newValue: 'number | null', breaking: true }] }] };
  beforeAll(async () => {
    const server = createServer((req, res) => { let body = ''; req.on('data', (d) => { body += d; }); req.on('end', async () => {
      const out = await report({ body, headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, [v]])) });
      res.writeHead(out.statusCode, { 'Content-Type': 'application/json' }); res.end(out.body);
    }); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${server.address().port}/`;
    repo = mkdtempSync(join(tmpdir(), 'dotto-r11-'));
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    writeFileSync(join(repo, 'a.txt'), '1'); g('add', '.'); g('commit', '-qm', 'base');
    g('checkout', '-qb', 'KAN-13-nullable-price'); writeFileSync(join(repo, 'a.txt'), '2'); g('commit', '-qam', 'KAN-13 price can be null');
    head = g('rev-parse', 'HEAD');
  });
  const write = (name, value) => writeFileSync(join(repo, name), JSON.stringify(value));
  const runNode = (entry, extra = {}) => new Promise((resolve) => execFile('node', [join(ROOT, 'action', entry)], { cwd: repo, env: { ...process.env, DOTTO_URL: url, DOTTO_SECRET: SECRET, DOTTO_BASE: 'main', DOTTO_SCAN_EXIT: '1', GITHUB_REPOSITORY: 'acme/payments', GITHUB_HEAD_REF: 'KAN-13-nullable-price', GITHUB_EVENT_PATH: '', GITHUB_STEP_SUMMARY: '', ...extra } }, (err, stdout) => resolve({ code: err ? err.code : 0, out: stdout })));

  it('uses the base branch\'s .dotto/config.json before the scanner runs, never the PR\'s', async () => {
    const yml = source('action/action.yml');
    expect(yml.indexOf('base-config.mjs')).toBeGreaterThan(-1);
    expect(yml.indexOf('base-config.mjs')).toBeLessThan(yml.indexOf('crawl'));
    mkdirSync(join(repo, '.dotto'), { recursive: true });
    write('.dotto/config.json', { include: ['nothing/**'] });
    expect((await runNode('base-config.mjs')).code).toBe(0);
    expect(existsSync(join(repo, '.dotto/config.json'))).toBe(false); // the base has none, so the scanner's defaults apply
    g('checkout', '-q', 'main'); write('.dotto/config.json', { include: ['src/**/*.ts'] }); g('add', '.dotto'); g('commit', '-qm', 'config');
    const base = g('rev-parse', 'HEAD'); g('checkout', '-q', 'KAN-13-nullable-price');
    mkdirSync(join(repo, '.dotto'), { recursive: true }); // git removed the emptied folder on checkout
    write('.dotto/config.json', { include: ['nothing/**'] });
    expect((await runNode('base-config.mjs', { DOTTO_BASE: base })).code).toBe(0);
    expect(JSON.parse(readFileSync(join(repo, '.dotto/config.json'), 'utf8'))).toEqual({ include: ['src/**/*.ts'] });
  });
  it('leads with the verdict and a link to the issue, names the scanned files, folds the exceptions recipe, and writes a job summary', async () => {
    write('drift.json', { ...drift, headCommit: head }); write('graph.json', graph);
    await adminHandler('settings', { payload: { siteUrl: 'https://acme.atlassian.net' } });
    const summary = join(repo, '..', `summary-${Date.now()}.md`);
    const res = await runNode('run.mjs', { GITHUB_STEP_SUMMARY: summary });
    expect(res.code).toBe(1);
    const lines = res.out.split('\n');
    expect(lines[0]).toBe('::error title=Dotto contract check::Dotto · 1 breaking change not acknowledged · acknowledge on KAN-13 in the Contract changes panel (Dotto icon under the issue title) → https://acme.atlassian.net/browse/KAN-13');
    expect(lines[1]).toBe('Scanned 2 contract files, using .dotto/config.json from the base branch or the scanner\'s defaults: src/invoice.dto.ts, src/order.dto.ts');
    expect(res.out.indexOf('::group::Planned change? Approve it in the repo instead')).toBeGreaterThan(res.out.indexOf('✗ OrderDto.price'));
    expect(res.out).toContain('::endgroup::');
    expect(readFileSync(summary, 'utf8')).toContain('| `OrderDto.price · number → number \\| null` | · | open |\n\nAcknowledge on [KAN-13](https://acme.atlassian.net/browse/KAN-13)');
  });
  it('an empty scan fails the check with how to fix it', async () => {
    write('drift.json', { diffs: [], headCommit: head }); write('graph.json', { nodes: {}, edges: {} });
    const res = await runNode('run.mjs');
    expect(res.code).toBe(1);
    expect(res.out).toContain('No contract files found, so nothing was checked · add globs to .dotto/config.json on the base branch');
  });
  it('missing secrets say where they go in GitHub', async () => {
    expect((await runNode('run.mjs', { DOTTO_SECRET: '' })).out).toContain('In GitHub: repo Settings → Secrets and variables → Actions → New repository secret.');
  });
  it('the scanner\'s own output is folded, and the steps say what they do', () => {
    const yml = source('action/action.yml');
    expect(yml).toContain('echo "::group::Dotto scanner output"');
    expect(yml).toContain('- name: Find breaking contract changes');
    expect(yml).toContain('- name: Check acknowledgements in Jira');
  });
});

// The panel has no DOM test runner here, so its copy and styles are checked in the source; the demo routes are captured in Playwright.
describe('the panel (QA #7, #8, #9, persona L1, L2, L4, L5, design #1, #3, #9–#18, #20–#22, #24–#27)', () => {
  const main = source('static/panel/src/main.ts');
  const css = source('static/panel/src/panel.css');
  const readme = source('README.md');
  it('confirms with a Jira flag, not a toast fixed over the panel', () => {
    expect(main).toContain('showFlag({');
    expect(css).not.toMatch(/\.done-line \{[^}]*position: fixed/);
  });
  it('once everything is acknowledged, "Re-run the check in GitHub" is the banner\'s primary button; the meta link is 24px tall and brand-coloured', () => {
    expect(main).toContain('\'Re-run the check to turn it green.\''); // round 38 D3: the banner holds the one Re-run
    expect(main).toContain("detail: 'waiting for re-run' }");
    expect(main).toContain('`Re-run the check in GitHub${');
    expect(main).not.toContain('passes on its next run');
    expect(css).toContain('.run-meta a, .steps a { display: inline-flex; align-items: center; min-height: 24px; }');
    expect(css).toContain('a { color: var(--brand); text-decoration: none; }');
  });
  it('lists Made-with and an agent commit author as sent, and names the Copilot login', () => {
    expect(main).toContain('Made-with), and the commit author when it is an agent');
    expect(readme).toContain('Made-with) and the commit author when it is an agent');
    expect(readme).toContain('the `Copilot` login');
    expect(readme).not.toContain('copilot-swe-agent[bot]');
    expect(readme).toContain('a new PR from the same branch');
  });
  it('tells admins to show the panel on every issue, then open a test PR, then make the check required', () => {
    expect(main).toContain('⋯ → Show for all work items');
    expect(main).toContain('Open a test PR from a branch named like KAN-1-dotto-test');
    expect(main).toContain('GitHub lists it only after it has run once');
    expect(readme).toContain('**⋯ → Show for all work items**');
  });
  it('uses Jira\'s tokens with the old values as fallback, and reads the change at 14px with one chip style', () => {
    expect(css).toContain('--fg: var(--ds-text, var(--fg-hex))');
    expect(css).toContain('.change code { font-size: 14px;');
    expect(main).toContain('change.append(el(\'code\', \'from\', b.from), arrow(), document.createTextNode(\'removed\'))');
  });
  it('says who acknowledged with a verb and the commit, quotes the reason, and puts "self-reported" on the agent line', () => {
    expect(main).toContain("{ name: 'Acknowledged', state: 'done', detail: `${ack.by} · ${when(ack.at!)}`"); // the trail's step says who and when
    expect(main).toContain('link: { text: ack.sha.slice(0, 7), href: commitUrl(r, ack.sha) }');
    expect(main).toContain('el(\'span\', \'why\', ack.reason)'); // round 38 D5: name · date · reason on one line
    expect(main).toContain('· self-reported`');
    expect(main).not.toContain('Agent names come from commit trailers');
  });
  it('Warn runs get a warn lozenge and a demo route; a missing reason marks the field', () => {
    expect(main).toContain('\'lz-warn\'');
    expect(main).toContain('demo === \'warn\'');
    expect(main).toContain('input.setAttribute(\'aria-invalid\', \'true\')');
    expect(css).toContain('input[aria-invalid="true"]');
  });
  it('settings: connect first when nothing is connected, mode saves on change, replace is a danger action, the secret is the loudest thing', () => {
    expect(main).toContain('\'When a PR breaks a contract\'');
    expect(main).toContain('radio.addEventListener(\'change\'');
    expect(main).not.toContain('el(\'button\', \'primary\', \'Save\')');
    expect(main).toContain('make.textContent = \'Replace secret\'; make.className = \'danger\'');
    expect(main).toContain('Copy this now. It won\\\'t be shown again.');
    expect(main).toContain('/settings/secrets/actions/new');
    expect(main).toContain('el(\'summary\', undefined, \'Hardening\')'); // round 38 D9: guard and privacy notes fold together
    expect(main).toContain('el(\'p\', \'sent-title\', \'What Dotto sends to Jira\')');
    expect(css).toContain('.code-block > button.copy { justify-self: end; }'); // round 38 D11: above the YAML, not over it
  });
  it('cuts the exceptions step and the "each repo gets its own" line from setup', () => {
    expect(main).not.toContain('EXCEPTION_EXAMPLE');
    expect(main).not.toContain('Each repo gets its own');
  });
});
