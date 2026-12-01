// Dotto for Jira: the issue panel (each breaking change, acknowledged or not) and the admin settings page.
// `?demo` runs on sample data with no Forge: `?demo=admin` for settings, `?demo=empty` for an issue CI hasn't reported on.
import './panel.css';
// @ts-ignore: plain JS shared with the Forge function
import { evidenceCsv } from '../../../src/csv.js';
// @ts-ignore: plain JS shared with the Forge function
import { EXCEPTION_EXAMPLE, WORKFLOW, normalRepo } from '../../../src/setup.js';

type Ack = { by?: string; byId?: string; at?: string; sha?: string; reason: string; inRepo?: boolean };
type Break = { id: string; label: string; schema: string; field: string; kind: string; from: string; to: string; affects: string[]; agents?: string[]; agentCommit?: string; acknowledged: Ack | null };
type Run = { runId: string; repo: string; sha: string; pr: number | null; branch: string; issueKeys: string[]; at: string; status: 'pass' | 'warn' | 'fail'; breaks: Break[] };
type IssueView = { issueKey: string; mode: 'block' | 'warn'; runs: Run[]; canAcknowledge: boolean; error?: string };
type RepoSecret = { repo: string; createdBy: string; createdAt: string };
type Settings = { mode: 'block' | 'warn'; savedBy: string | null; savedAt: string | null; repos: RepoSecret[]; url: string; error?: string };

const params = new URLSearchParams(location.search);
const demo = params.has('demo') ? params.get('demo') || 'issue' : null;
const app = document.getElementById('app')!;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const when = (iso: string): string => { const d = new Date(iso); return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} · ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

// ---- Demo data: one PR on KAN-13, two breaks, one acknowledged. Actions change it in place.
const DEMO_ISSUE: IssueView = { issueKey: 'KAN-13', mode: 'block', canAcknowledge: true, runs: [{
  runId: 'r1', repo: 'acme/payments', sha: 'b41a5b5', pr: 42, branch: 'KAN-13-nullable-price', issueKeys: ['KAN-13'], at: '2026-11-29T06:05:00.000Z', status: 'fail', breaks: [
    { id: 'd1', label: 'OrderDto.price · number → number | null', schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: ['CheckoutRequest', 'InvoiceLine', 'RefundRequest'], agents: ['Claude'], agentCommit: 'b41a5b5', acknowledged: null },
    { id: 'd2', label: 'OrderDto.currency · field removed', schema: 'OrderDto', field: 'currency', kind: 'field_removed', from: 'string', to: '', affects: ['InvoiceLine'], acknowledged: { by: 'Mei Tan', byId: 'mei', at: '2026-11-29T06:20:00.000Z', sha: 'b41a5b5', reason: 'Currency moved to Money in 2.4; InvoiceLine reads Money already' } },
  ] }] };
const DEMO_SETTINGS: Settings = { mode: 'block', savedBy: 'Dana Ong', savedAt: '2026-11-28T09:00:00.000Z', repos: [{ repo: 'acme/payments', createdBy: 'Dana Ong', createdAt: '2026-11-28T09:05:00.000Z' }], url: 'https://example.hello.atlassian-dev.net/x1/dotto-report' };

async function call<T>(name: string, payload?: unknown): Promise<T> {
  if (demo) return demoCall(name, payload) as T;
  const { invoke } = await import('@forge/bridge');
  return invoke(name, payload as Record<string, unknown>) as Promise<T>;
}
function demoCall(name: string, payload: any): unknown {
  if (name === 'issueGates') return demo === 'empty' ? { ...DEMO_ISSUE, runs: [] } : DEMO_ISSUE;
  if (name === 'acknowledge') {
    if (!String(payload?.reason ?? '').trim()) return { error: 'Say in one line why this break is fine to ship.' };
    for (const r of DEMO_ISSUE.runs) for (const b of r.breaks) if (r.runId === payload.runId && b.id === payload.breakId) b.acknowledged = { by: 'Wei Jie', byId: 'weijie', at: new Date().toISOString(), sha: r.sha, reason: payload.reason.trim() };
    for (const r of DEMO_ISSUE.runs) r.status = r.breaks.every((b) => b.acknowledged) ? 'pass' : 'fail';
    return DEMO_ISSUE;
  }
  if (name === 'evidenceCsv') return { name: 'dotto-KAN-13.csv', csv: evidenceCsv(DEMO_ISSUE.runs.flatMap((r) => r.breaks.map((b) => ({ ...b, issueKey: 'KAN-13', repo: r.repo, pr: r.pr, sha: r.sha, reportedAt: r.at, current: true, counts: b.acknowledged ? 'yes' : '', trailersRead: true })))) };
  if (name === 'settings') return DEMO_SETTINGS;
  if (name === 'saveMode') { DEMO_SETTINGS.mode = payload.mode; DEMO_SETTINGS.savedBy = 'Dana Ong'; DEMO_SETTINGS.savedAt = new Date().toISOString(); return { mode: payload.mode, savedBy: 'Dana Ong' }; }
  if (name === 'newSecret') {
    const repo = normalRepo(payload?.repo);
    if (!repo) return { error: 'Give the repo as owner/name, like acme/payments.' };
    DEMO_SETTINGS.repos = [...DEMO_SETTINGS.repos.filter((r) => r.repo !== repo), { repo, createdBy: 'Dana Ong', createdAt: new Date().toISOString() }];
    return { repo, secret: '3f9c…demo-secret-shown-once…a71e', url: DEMO_SETTINGS.url };
  }
  return { error: `Unknown call ${name}` };
}

function say(text: string, link?: { href: string; label: string }): void {
  document.querySelector('.done-line')?.remove();
  const line = el('p', 'done-line', text);
  if (link) { const a = el('a', undefined, link.label); a.href = link.href; a.target = '_blank'; a.rel = 'noopener'; line.append(' · ', a); }
  line.setAttribute('role', 'status');
  line.addEventListener('click', () => line.remove());
  document.body.append(line);
  setTimeout(() => line.remove(), 4000);
}
// Clipboard API first; Jira's iframe may block it, so fall back to selecting a hidden field and copying.
async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* try the fallback */ }
  const field = el('textarea'); field.value = text; field.setAttribute('readonly', ''); field.style.position = 'fixed'; field.style.opacity = '0';
  document.body.append(field); field.select();
  const copied = document.execCommand('copy'); // deprecated, but the only copy left when the Clipboard API is blocked
  field.remove();
  return copied;
}
function copyButton(text: string, what: string): HTMLButtonElement {
  const button = el('button', 'copy', 'Copy'); button.type = 'button'; button.setAttribute('aria-label', `Copy ${what}`);
  button.addEventListener('click', async () => say((await copyText(text)) ? `Copied ${what}` : `Couldn't copy · select the ${what} and copy it`));
  return button;
}
function download(name: string, text: string): void {
  const a = el('a'); a.href = URL.createObjectURL(new Blob([`﻿${text}`], { type: 'text/csv;charset=utf-8' })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---- Issue panel
function summaryLine(v: IssueView): HTMLElement {
  const open = v.runs.flatMap((r) => r.breaks).filter((b) => !b.acknowledged).length;
  const all = v.runs.flatMap((r) => r.breaks).length;
  const line = el('div', `summary ${open ? (v.mode === 'block' ? 'fail' : 'warn') : 'pass'}`);
  line.append(el('strong', undefined, open ? `${plural(open, 'breaking change')} to acknowledge` : all ? `${plural(all, 'breaking change')}, all acknowledged` : 'No breaking changes'));
  line.append(el('span', undefined, open ? (v.mode === 'block' ? 'The PR check fails until each is acknowledged here. Then re-run it in GitHub.' : 'Warn mode: the PR check passes and lists them.') : all ? 'The PR check passes on its next run.' : ''));
  return line;
}

function breakRow(b: Break, run: Run, v: IssueView, rerender: (next: IssueView) => void): HTMLElement {
  const row = el('section', `break ${b.acknowledged ? 'done' : 'open'}`);
  const head = el('div', 'break-head');
  head.append(el('span', 'type', b.field ? `${b.schema}.${b.field}` : b.schema));
  head.append(el('span', `lozenge ${b.acknowledged ? 'lz-ok' : 'lz-open'}`, b.acknowledged ? (b.acknowledged.inRepo ? 'In the repo' : 'Acknowledged') : 'Not acknowledged'));
  row.append(head);
  const change = el('p', 'change');
  if (b.from && b.to) { change.append(el('code', 'from', b.from), document.createTextNode(' → '), el('code', 'to', b.to)); } else change.textContent = b.kind.replace(/_/g, ' ') + (b.from ? ` (was ${b.from})` : b.to ? ` (${b.to})` : '');
  row.append(change);
  if (b.affects.length) { const a = el('p', 'affects'); a.append(el('span', 'label', 'Could affect'), document.createTextNode(` ${b.affects.join(', ')}`)); row.append(a); }
  if (b.agents?.length) { const a = el('p', 'affects'); a.append(el('span', 'label', 'Agent in commit trailer'), document.createTextNode(` ${b.agents.join(', ')}${b.agentCommit ? ` · ${b.agentCommit}` : ''}`)); row.append(a); } // self-reported; nothing shows without a trailer
  if (b.acknowledged) {
    const ack = b.acknowledged;
    const p = el('p', 'ack');
    p.append(el('span', 'who', ack.inRepo ? 'Approved in .dotto/exceptions.json' : `${ack.by} · ${when(ack.at!)}`), el('span', 'why', ack.reason));
    row.append(p);
  } else if (v.canAcknowledge) {
    const form = el('form', 'ack-form');
    const input = el('input'); input.type = 'text'; input.maxLength = 300; input.placeholder = 'Why this is fine to ship, in one line'; input.setAttribute('aria-label', `Reason for ${b.label}`);
    const go = el('button', 'primary', 'Acknowledge'); go.type = 'submit';
    const note = el('p', 'note error');
    form.append(input, go, note);
    form.addEventListener('submit', async (e) => {
      e.preventDefault(); go.disabled = true;
      let next: IssueView;
      try { next = await call<IssueView>('acknowledge', { runId: run.runId, breakId: b.id, reason: input.value }); }
      catch { note.textContent = 'Jira didn\'t answer · nothing was saved. Try again.'; return; }
      finally { go.disabled = false; } // a failed call never leaves the button dead
      if (next.error) { note.textContent = next.error; return; }
      say(`Acknowledged ${b.field ? `${b.schema}.${b.field}` : b.schema} · re-run the check on GitHub`);
      rerender(next);
    });
    row.append(form);
  } else row.append(el('p', 'note', 'Someone who can edit this issue acknowledges it.'));
  return row;
}

function issuePanel(v: IssueView): void {
  app.replaceChildren();
  if (v.error) { app.append(el('p', 'note error', v.error)); return; }
  if (!v.runs.length) {
    const empty = el('div', 'empty');
    empty.append(el('p', undefined, 'No contract changes reported for this issue.'), el('p', 'note', `The Dotto check posts here when a PR names ${v.issueKey} in its branch or commit messages, like ${v.issueKey}-new-field.`));
    app.append(empty);
    return;
  }
  const rerender = (next: IssueView): void => issuePanel({ ...next, canAcknowledge: next.canAcknowledge ?? v.canAcknowledge });
  app.append(summaryLine(v));
  for (const r of v.runs) {
    const run = el('div', 'run');
    const meta = el('p', 'run-meta');
    meta.append(el('span', 'repo', r.repo), document.createTextNode(` · ${r.pr ? `PR #${r.pr} · ` : ''}`), el('code', undefined, r.sha.slice(0, 7)), document.createTextNode(` · checked ${when(r.at)}`));
    run.append(meta);
    if (r.pr) { const rerun = el('a', undefined, 'Re-run the check'); rerun.href = `https://github.com/${r.repo}/pull/${r.pr}/checks`; rerun.target = '_blank'; rerun.rel = 'noopener'; meta.append(document.createTextNode(' · '), rerun); } // GitHub re-runs only from its own page
    if (r.issueKeys.length > 1) meta.append(document.createTextNode(` · also on ${r.issueKeys.filter((k) => k !== v.issueKey).join(', ')}`));
    for (const b of [...r.breaks].sort((a, z) => Number(Boolean(a.acknowledged)) - Number(Boolean(z.acknowledged)))) run.append(breakRow(b, r, v, rerender));
    app.append(run);
  }
  const foot = el('p', 'foot');
  const csv = el('button', 'link', 'Download the record (CSV)');
  csv.addEventListener('click', async () => {
    try { const { name, csv: text } = await call<{ name: string; csv: string }>('evidenceCsv'); download(name, text); }
    catch { say('Jira didn\'t answer · try the download again'); }
  });
  foot.append(csv, el('span', 'note', `Mode: ${v.mode === 'block' ? 'Block' : 'Warn'} · set by a Jira admin`));
  app.append(foot);
  if (v.runs.some((r) => r.breaks.some((b) => b.agents?.length))) app.append(el('p', 'note', 'Agent names come from commit trailers. Self-reported, so a break without one may still involve an agent.'));
}

// ---- Admin settings
function settingsPage(s: Settings): void {
  app.replaceChildren(...(demo ? [el('h1', 'title', 'Dotto settings')] : [])); // Jira already titles the admin page
  if (s.error) { app.append(el('p', 'note error', s.error)); return; }
  const mode = el('fieldset', 'modes');
  mode.append(el('legend', undefined, 'When a PR has a breaking contract change'));
  const options: [Settings['mode'], string, string][] = [
    ['block', 'Block', 'The PR check fails until someone acknowledges each change on its Jira issue. It only blocks a merge once it is a required status check in GitHub.'],
    ['warn', 'Warn', 'The PR check passes and lists the changes. Good for a first install or a pre-1.0 API.'],
  ];
  for (const [value, label, help] of options) {
    const row = el('label', 'mode');
    const radio = el('input'); radio.type = 'radio'; radio.name = 'mode'; radio.value = value; radio.checked = s.mode === value;
    const text = el('span'); text.append(el('strong', undefined, label), el('span', 'note', help));
    row.append(radio, text); mode.append(row);
  }
  const save = el('button', 'primary', 'Save');
  const saved = el('p', 'note', s.savedBy && s.savedAt ? `Last saved by ${s.savedBy} · ${when(s.savedAt)}` : 'Not saved yet · Block is the default');
  save.addEventListener('click', async () => {
    const picked = (mode.querySelector('input:checked') as HTMLInputElement).value as Settings['mode'];
    let res: { error?: string; savedBy?: string };
    save.disabled = true;
    try { res = await call<{ error?: string; savedBy?: string }>('saveMode', { mode: picked }); }
    catch { saved.textContent = 'Jira didn\'t answer · nothing was saved. Try again.'; return; }
    finally { save.disabled = false; }
    if (res.error) { saved.textContent = res.error; return; }
    saved.textContent = `Last saved by ${res.savedBy} · ${when(new Date().toISOString())}`;
    say(`Saved · ${picked === 'block' ? 'Block' : 'Warn'}`);
  });
  app.append(mode, save, saved);

  app.append(el('h2', undefined, 'Connect a GitHub repo'));
  const steps = el('ol', 'steps');
  const urlRow = el('li'); urlRow.append(document.createTextNode('Add a repository secret DOTTO_URL: '), el('code', 'wrap', s.url), copyButton(s.url, 'URL'));
  const secretRow = el('li');
  secretRow.append(document.createTextNode('Make this repo\'s secret and add it as DOTTO_SECRET. Each repo gets its own, so a repo can only report as itself.'));
  const form = el('form', 'repo-form');
  const repoInput = el('input'); repoInput.type = 'text'; repoInput.placeholder = 'owner/repo, like acme/payments'; repoInput.setAttribute('aria-label', 'Repository');
  const make = el('button', undefined, 'Make secret'); make.type = 'submit';
  const out = el('div', 'secret');
  form.append(repoInput, make);
  const list = el('ul', 'repos');
  const drawRepos = (): void => { list.replaceChildren(...s.repos.map((r) => el('li', undefined, `${r.repo} · secret made by ${r.createdBy} · ${when(r.createdAt)}`))); };
  drawRepos();
  let pending = '';
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const repo = normalRepo(repoInput.value); // the same name the server keeps, so a URL or other casing still hits the guard
    if (!repo) { out.replaceChildren(el('p', 'note error', 'Give the repo as owner/name, like acme/payments.')); return; }
    if (s.repos.some((r) => r.repo === repo) && pending !== repo) { pending = repo; out.replaceChildren(el('p', 'note', `${repo} already has a secret. Press again to replace it: the old one stops working now.`)); return; }
    let res: { repo?: string; secret?: string; error?: string };
    make.disabled = true; // a second press would make a second secret and show one that no longer works
    try { res = await call<{ repo?: string; secret?: string; error?: string }>('newSecret', { repo }); }
    catch { out.replaceChildren(el('p', 'note error', 'Jira didn\'t answer. Press again to make the secret.')); return; }
    finally { make.disabled = false; }
    pending = '';
    if (res.error) { out.replaceChildren(el('p', 'note error', res.error)); return; }
    s.repos = [...s.repos.filter((r) => r.repo !== res.repo), { repo: res.repo!, createdBy: 'you', createdAt: new Date().toISOString() }].sort((a, z) => a.repo.localeCompare(z.repo));
    drawRepos();
    out.replaceChildren(el('code', 'wrap', res.secret!), copyButton(res.secret!, 'secret'), el('p', 'note', `Shown once. Add it to ${res.repo} as the repository secret DOTTO_SECRET now.`));
    say(`Secret made for ${res.repo} · copy it now`);
  });
  secretRow.append(form, out, list);
  const workflow = el('li'); workflow.append(document.createTextNode('Add the check to .github/workflows/dotto.yml:'), el('pre', undefined, WORKFLOW), copyButton(WORKFLOW, 'workflow'));
  const required = el('li'); required.append(document.createTextNode('Make the dotto check a required status check in branch protection or a ruleset. A PR can edit its own workflow, so protect .github/ with CODEOWNERS review, or run Dotto as an organization required workflow.'));
  const exceptions = el('li'); exceptions.append(document.createTextNode('Optional: approve planned changes in .dotto/exceptions.json. Each entry matches one exact change (schema, field, kind and to; from is optional), and only the file on the base branch counts:'), el('pre', undefined, EXCEPTION_EXAMPLE));
  steps.append(urlRow, secretRow, workflow, required, exceptions);
  app.append(steps, el('p', 'note', 'Sent to Jira: field names, type text (like number | null), dependent type names, issue keys, the branch name, the repo, commit, commit time, PR number and workflow run number, whether it is a merge queue run, agent names from commit trailers (Co-Authored-By, Assisted-by, Generated-by), and a hash of each changed type\'s file and name. Never file paths or code. Pull requests from forks fail with a note, in Block and Warn alike: GitHub gives them no secrets, so the check can\'t ask Jira.'));
}

async function start(): Promise<void> {
  let surface = demo === 'admin' ? 'admin' : 'issue';
  if (!demo) {
    const { view } = await import('@forge/bridge');
    const context = await view.getContext();
    surface = context.extension?.type === 'jira:adminPage' ? 'admin' : 'issue';
    if (context.theme?.colorMode) document.documentElement.dataset.colorMode = context.theme.colorMode;
    await view.theme?.enable?.();
  }
  if (surface === 'admin') settingsPage(await call<Settings>('settings'));
  else issuePanel(await call<IssueView>('issueGates'));
}
start().catch((e) => { app.replaceChildren(el('p', 'note error', `Dotto could not load: ${e?.message ?? e}`)); });
