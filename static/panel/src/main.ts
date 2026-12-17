// Dotto for Jira: the issue panel (each breaking change, acknowledged or not) and the admin settings page.
// `?demo` runs on sample data with no Forge: `?demo=admin` for settings, `?demo=admin-new` for settings with no repo yet, `?demo=empty` for an issue CI hasn't reported on, `?demo=warn` for a run judged in Warn.
import './panel.css';
// @ts-ignore: plain JS shared with the Forge function
import { evidenceCsv } from '../../../src/csv.js';
// @ts-ignore: plain JS shared with the Forge function
import { WORKFLOW, normalRepo } from '../../../src/setup.js';
import { checkAnswered, latestAnswer, openIn, waitingOnSomeone } from './runState';

type Mode = 'block' | 'warn';
type Ack = { by?: string; byId?: string; at?: string; sha?: string; reason: string; inRepo?: boolean };
type Break = { id: string; label: string; schema: string; field: string; kind: string; from: string; to: string; affects: string[]; agents?: string[]; agentCommit?: string; foundAt?: string; acknowledged: Ack | null };
type Run = { runId: string; repo: string; sha: string; pr: number | null; branch: string; issueKeys: string[]; at: string; mode?: Mode; status: 'pass' | 'warn' | 'fail'; checked?: { status: 'pass' | 'warn' | 'fail'; at: string }; breaks: Break[] };
type IssueView = { issueKey: string; mode: Mode; runs: Run[]; canAcknowledge: boolean; licenseLapsed?: string; error?: string };
type LastReport = { at: string; pr: number | null; status: 'pass' | 'warn' | 'fail' };
type RepoSecret = { repo: string; createdBy: string; createdAt: string; lastReport?: LastReport | null };
type Settings = { mode: Mode; savedBy: string | null; savedAt: string | null; projects: string[]; repos: RepoSecret[]; url: string; error?: string };

const params = new URLSearchParams(location.search);
let demo = params.has('demo') ? params.get('demo') || 'issue' : null; // "Try it" switches an empty panel to the sample
const app = document.getElementById('app')!;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const when = (iso: string): string => { const d = new Date(iso); return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
const external = (href: string, text: string, cls?: string): HTMLAnchorElement => { const a = el('a', cls, text); a.href = href; a.target = '_blank'; a.rel = 'noopener'; return a; };
const checksUrl = (r: Run): string => `https://github.com/${r.repo}/pull/${r.pr}/checks`; // GitHub re-runs only from its own page
const prUrl = (r: Run): string => (r.pr ? `https://github.com/${r.repo}/pull/${r.pr}` : `https://github.com/${r.repo}/tree/${encodeURIComponent(r.branch)}`);
const commitUrl = (r: Run, sha: string): string => `https://github.com/${r.repo}/commit/${sha}`;

// ---- Demo data: one PR on KAN-13, two breaks, one acknowledged. Actions change it in place.
const DEMO_ISSUE: IssueView = { issueKey: 'KAN-13', mode: 'block', canAcknowledge: true, runs: [{
  runId: 'r1', repo: 'acme/payments', sha: 'b41a5b5', pr: 42, branch: 'KAN-13-nullable-price', issueKeys: ['KAN-13'], at: '2026-11-29T06:05:00.000Z', mode: 'block', status: 'fail', checked: { status: 'fail', at: '2026-11-29T06:05:00.000Z' }, breaks: [
    { id: 'd1', label: 'OrderDto.price · number → number | null', schema: 'OrderDto', field: 'price', kind: 'field_type_changed', from: 'number', to: 'number | null', affects: ['CheckoutRequest', 'InvoiceLine', 'RefundRequest'], agents: ['Claude'], agentCommit: 'b41a5b5', foundAt: '2026-11-29T06:05:00.000Z', acknowledged: null },
    { id: 'd2', label: 'OrderDto.currency · field removed', schema: 'OrderDto', field: 'currency', kind: 'field_removed', from: 'string', to: '', affects: ['InvoiceLine'], acknowledged: { by: 'Mei Tan', byId: 'mei', at: '2026-11-29T06:20:00.000Z', sha: 'b41a5b5', reason: 'Currency moved to Money in 2.4; InvoiceLine reads Money already' } },
  ] }] };
const DEMO_SETTINGS: Settings = demo === 'admin-new' ? { mode: 'block', savedBy: null, savedAt: null, projects: [], repos: [], url: 'https://example.hello.atlassian-dev.net/x1/dotto-report' } : { mode: 'block', savedBy: 'Dana Ong', savedAt: '2026-11-28T09:00:00.000Z', projects: [], repos: [{ repo: 'acme/payments', createdBy: 'Dana Ong', createdAt: '2026-11-28T09:05:00.000Z', lastReport: { at: '2026-11-29T06:05:00.000Z', pr: 42, status: 'fail' } }], url: 'https://example.hello.atlassian-dev.net/x1/dotto-report' };
const demoIssue = (): IssueView => (demo === 'empty' ? { ...DEMO_ISSUE, runs: [] }
  : demo === 'warn' ? { ...DEMO_ISSUE, mode: 'warn', runs: DEMO_ISSUE.runs.map((r) => ({ ...r, mode: 'warn', status: r.status === 'fail' ? 'warn' : r.status, checked: r.checked && { ...r.checked, status: r.checked.status === 'fail' ? 'warn' : r.checked.status } })) }
  : DEMO_ISSUE);

async function call<T>(name: string, payload?: unknown): Promise<T> {
  if (demo) return demoCall(name, payload) as T;
  const { invoke } = await import('@forge/bridge');
  return invoke(name, payload as Record<string, unknown>) as Promise<T>;
}
function demoCall(name: string, payload: any): unknown {
  if (name === 'issueGates') return demoIssue();
  if (name === 'acknowledge') {
    if (!String(payload?.reason ?? '').trim()) return { error: 'Say in one line why this break is fine to ship.' };
    for (const r of DEMO_ISSUE.runs) for (const b of r.breaks) if (r.runId === payload.runId && b.id === payload.breakId) b.acknowledged = { by: 'Wei Jie', byId: 'weijie', at: new Date().toISOString(), sha: r.sha, reason: payload.reason.trim() };
    for (const r of DEMO_ISSUE.runs) r.status = r.breaks.every((b) => b.acknowledged) ? 'pass' : 'fail';
    return demoIssue();
  }
  if (name === 'evidenceCsv') return { name: 'dotto-KAN-13.csv', csv: evidenceCsv(demoIssue().runs.flatMap((r) => r.breaks.map((b) => ({ ...b, issueKey: 'KAN-13', repo: r.repo, pr: r.pr, sha: r.sha, reportedAt: r.at, mode: r.mode, current: true, counts: b.acknowledged ? 'yes' : '', trailersRead: true })))) };
  if (name === 'settings') return DEMO_SETTINGS;
  if (name === 'saveMode') { DEMO_SETTINGS.mode = payload.mode; DEMO_SETTINGS.savedBy = 'Dana Ong'; DEMO_SETTINGS.savedAt = new Date().toISOString(); return { mode: payload.mode, savedBy: 'Dana Ong' }; }
  if (name === 'saveProjects') { DEMO_SETTINGS.projects = String(payload?.projects ?? '').toUpperCase().split(/[\s,]+/).filter(Boolean); return { projects: DEMO_SETTINGS.projects }; }
  if (name === 'newSecret') {
    const repo = normalRepo(payload?.repo);
    if (!repo) return { error: 'Give the repo as owner/name, like acme/payments.' };
    DEMO_SETTINGS.repos = [...DEMO_SETTINGS.repos.filter((r) => r.repo !== repo), { repo, createdBy: 'Dana Ong', createdAt: new Date().toISOString() }];
    return { repo, secret: '3f9c…demo-secret-shown-once…a71e', url: DEMO_SETTINGS.url };
  }
  if (name === 'removeRepo') { DEMO_SETTINGS.repos = DEMO_SETTINGS.repos.filter((r) => r.repo !== payload?.repo); return { repos: DEMO_SETTINGS.repos }; }
  return { error: `Unknown call ${name}` };
}

// In Jira, a flag outside the panel, so it never covers the panel's own content; in the demo, a line at the top.
async function say(text: string, type: 'success' | 'error' = 'success'): Promise<void> {
  if (!demo) { const { showFlag } = await import('@forge/bridge'); showFlag({ id: Date.now(), title: text, type, isAutoDismiss: true }); return; }
  document.querySelector('.done-line')?.remove();
  const line = el('p', `done-line ${type}`, text);
  line.setAttribute('role', 'status');
  const head = app.querySelector('.panel-head, h1.title'); // under the header or title, never above it
  if (head) head.after(line); else app.prepend(line);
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
function copyButton(text: string, what: string, cls = 'copy'): HTMLButtonElement {
  const button = el('button', cls, 'Copy'); button.type = 'button'; button.setAttribute('aria-label', `Copy ${what}`);
  button.addEventListener('click', async () => { const copied = await copyText(text); say(copied ? `Copied ${what}` : `Couldn't copy · select the ${what} and copy it`, copied ? 'success' : 'error'); });
  return button;
}
function codeBlock(text: string, what: string): HTMLElement {
  const block = el('div', 'code-block');
  block.append(copyButton(text, what), el('pre', undefined, text));
  return block;
}
function download(name: string, text: string): void {
  const a = el('a'); a.href = URL.createObjectURL(new Blob([`﻿${text}`], { type: 'text/csv;charset=utf-8' })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---- Issue panel
const modeOf = (r: Run, v: IssueView): Mode => r.mode ?? v.mode; // a run is judged under the mode it ran in

// A break's path as three steps: found on the PR, acknowledged here, the PR check green again. Each done step says when and links its source.
type Step = { name: string; state: 'done' | 'now' | 'later'; detail?: string; link?: { text: string; href: string } };
function stepsOf(b: Break, r: Run): Step[] {
  const ack = b.acknowledged;
  const found: Step = { name: 'Found', state: 'done', detail: when(b.foundAt ?? r.at), link: { text: r.pr ? `PR #${r.pr}` : r.branch, href: prUrl(r) } };
  const acked: Step = !ack ? { name: 'Acknowledged', state: 'now', detail: 'needs a reason below' }
    : ack.inRepo ? { name: 'Acknowledged', state: 'done', detail: 'in .dotto/exceptions.json' }
    : { name: 'Acknowledged', state: 'done', detail: `${ack.by} · ${when(ack.at!)}`, ...(ack.sha ? { link: { text: ack.sha.slice(0, 7), href: commitUrl(r, ack.sha) } } : {}) };
  const green: Step = checkAnswered(r) ? { name: r.checked!.status === 'warn' ? 'Check passed' : 'Check green', state: 'done', detail: `${when(r.checked!.at)}${r.checked!.status === 'warn' ? ' · with a warning' : ''}`, link: { text: 'checks', href: checksUrl(r) } }
    : !ack ? { name: 'Check green', state: 'later' }
    : openIn(r).length ? { name: 'Check green', state: 'later', detail: 'after the other breaks in this PR are acknowledged' } // a re-run now fails again
    : { name: 'Check green', state: 'now', detail: 'waiting for re-run' }; // the banner holds the one Re-run button
  return [found, acked, green];
}
function stepItem(step: Step, tag: 'li' | 'div', withLink = true): HTMLElement {
  const item = el(tag, `step ${step.state}`);
  if (step.state === 'now') item.setAttribute('aria-current', 'step');
  item.append(el('span', 'dot'), el('span', 'name', step.name));
  const detail = el('span', 'detail', step.detail ?? '');
  if (step.link && withLink) { if (step.detail) detail.append(document.createTextNode(' · ')); detail.append(external(step.link.href, step.link.text)); }
  if (step.detail || (step.link && withLink)) item.append(detail);
  return item;
}
// Folded to the step the break is on (its next action, or the last done step); opening it shows all three.
function trail(b: Break, r: Run): HTMLElement {
  const steps = stepsOf(b, r);
  const nowAt = steps.findIndex((s) => s.state === 'now');
  const current = nowAt === -1 ? steps.length - 1 : nowAt;
  const box = el('details', 'trail-box');
  const summary = el('summary');
  const folded = el('div', 'trail trail-folded');
  folded.append(stepItem(steps[current]!, 'div', false)); // inside <summary>: a link here would open GitHub, not the fold
  summary.append(folded, el('span', 'trail-count folded-only', `Step ${current + 1} of ${steps.length} ›`), el('span', 'trail-count open-only', `All ${steps.length} steps ⌄`));
  const list = el('ol', 'trail');
  list.setAttribute('aria-label', `History of ${b.field ? `${b.schema}.${b.field}` : b.schema}`);
  for (const step of steps) list.append(stepItem(step, 'li'));
  box.append(summary, list);
  return box;
}

function summaryLine(v: IssueView): HTMLElement {
  const open = v.runs.flatMap(openIn).length;
  const all = v.runs.flatMap((r) => r.breaks).length;
  const blocking = v.runs.some((r) => modeOf(r, v) === 'block' && openIn(r).length);
  const line = el('div', `summary ${open ? (blocking ? 'fail' : 'warn') : 'pass'}`);
  line.append(el('strong', undefined, open ? `${plural(open, 'breaking change')} ${blocking ? 'to acknowledge' : 'found'}` : all ? `${plural(all, 'breaking change')}, all acknowledged` : 'No breaking changes'));
  const waiting = v.runs.filter((r) => r.breaks.length && !checkAnswered(r)); // acknowledged, but CI hasn't answered since
  const last = latestAnswer(v.runs);
  line.append(el('span', undefined, open ? (blocking ? 'The PR check fails until each is acknowledged here. Then re-run it in GitHub.' : 'Warn mode · the PR check passed and listed them. Optional: acknowledge for the record.') : !all ? '' : waiting.length ? 'Re-run the check to turn it green.' : `The PR check passed${last?.status === 'warn' ? ' with a warning' : ''} ${when(last!.at)}.`));
  if (!open && all) for (const r of waiting.filter((x) => x.pr)) line.append(external(checksUrl(r), `Re-run the check in GitHub${v.runs.length > 1 ? ` · PR #${r.pr}` : ''} ↗`, 'button primary'));
  return line;
}

function changeLine(b: Break): HTMLElement {
  const change = el('p', 'change');
  const arrow = (): HTMLElement => el('span', 'arrow', ' → ');
  if (b.from && b.to) change.append(el('code', 'from', b.from), arrow(), el('code', 'to', b.to));
  else if (b.from) change.append(el('code', 'from', b.from), arrow(), document.createTextNode('removed'));
  else change.append(document.createTextNode(b.kind.replace(/_/g, ' ')), ...(b.to ? [document.createTextNode(' '), el('code', 'to', b.to)] : []));
  return change;
}

function breakRow(b: Break, run: Run, v: IssueView, rerender: (next: IssueView) => void): HTMLElement {
  const row = el('section', `break ${b.acknowledged ? 'done' : 'open'}`);
  const head = el('div', 'break-head');
  head.append(el('span', 'type', b.field ? `${b.schema}.${b.field}` : b.schema));
  const openLozenge = modeOf(run, v) === 'warn' ? 'lz-warn' : 'lz-open';
  head.append(el('span', `lozenge ${b.acknowledged ? 'lz-ok' : openLozenge}`, b.acknowledged ? (b.acknowledged.inRepo ? 'In the repo' : 'Acknowledged') : 'Not acknowledged'));
  row.append(head, changeLine(b));
  if (b.affects.length) { const a = el('p', 'affects'); a.append(el('span', 'label', 'Could affect'), document.createTextNode(` ${b.affects.join(', ')}`)); row.append(a); }
  if (b.agents?.length) row.append(el('p', 'affects', `Commit trailers name ${b.agents.join(', ')}${b.agentCommit ? ` · commit ${b.agentCommit}` : ''} · self-reported`)); // nothing shows without a trailer
  if (b.acknowledged) {
    const ack = b.acknowledged;
    const line = el('p', 'ack-line');
    line.append(el('span', 'who', ack.inRepo ? 'In .dotto/exceptions.json' : `${ack.by} · ${when(ack.at!)}`), document.createTextNode(' · '), el('span', 'why', ack.reason));
    row.append(line, trail(b, run));
  } else if (v.licenseLapsed) {
    row.append(trail(b, run), el('p', 'note', v.licenseLapsed)); // trial over: the admin subscribes, nobody acknowledges
  } else if (v.canAcknowledge) {
    const form = el('form', 'ack-form');
    const input = el('input'); input.type = 'text'; input.maxLength = 300; input.dataset.break = `${run.runId}:${b.id}`; input.placeholder = 'Why this is fine to ship, in one line'; input.setAttribute('aria-label', `Reason for ${b.label}`); // dataset.break: a redraw puts a half-typed reason back
    const go = el('button', 'primary', 'Acknowledge'); go.type = 'submit';
    const note = el('p', 'note error'); note.id = `why-${run.runId}-${b.id}`;
    input.setAttribute('aria-describedby', note.id);
    const showError = (text: string): void => { note.textContent = text; input.setAttribute('aria-invalid', 'true'); input.focus(); };
    input.addEventListener('input', () => { input.removeAttribute('aria-invalid'); note.textContent = ''; });
    form.append(input, go, note);
    form.addEventListener('submit', async (e) => {
      e.preventDefault(); go.disabled = true;
      let next: IssueView;
      try { next = await call<IssueView>('acknowledge', { runId: run.runId, breakId: b.id, reason: input.value }); }
      catch { showError('Jira didn\'t answer · nothing was saved. Try again.'); return; }
      finally { go.disabled = false; } // a failed call never leaves the button dead
      if (next.error && next.runs) { rerender(next); say('Someone already acknowledged this · shown below'); return; } // another tab or person got there first
      if (next.error) { showError(next.error); return; }
      rerender(next);
      const rest = next.runs.find((r) => r.runId === run.runId);
      say(`Acknowledged ${b.field ? `${b.schema}.${b.field}` : b.schema}${rest && openIn(rest).length ? ' · acknowledge the rest' : ''}`);
    });
    row.append(form);
  } else row.append(trail(b, run), el('p', 'note', 'Someone who can edit this issue acknowledges it.'));
  return row;
}

// Half-typed reasons and the field being typed in, kept across a redraw.
function typedReasons(): { drafts: Map<string, string>; focused: string | undefined } {
  const drafts = new Map<string, string>();
  for (const input of app.querySelectorAll<HTMLInputElement>('input[data-break]')) if (input.value) drafts.set(input.dataset.break!, input.value);
  return { drafts, focused: (document.activeElement as HTMLElement | null)?.dataset?.break };
}
function restoreReasons({ drafts, focused }: ReturnType<typeof typedReasons>): void {
  for (const input of app.querySelectorAll<HTMLInputElement>('input[data-break]')) {
    const draft = drafts.get(input.dataset.break!);
    if (draft) input.value = draft;
    if (input.dataset.break === focused) input.focus();
  }
}
let shownView: IssueView | null = null; // what the panel shows now, so a refresh knows whether anything still waits
function issuePanel(v: IssueView): void {
  shownView = v;
  const typed = typedReasons();
  drawIssuePanel(v);
  restoreReasons(typed);
}
const MARK = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="6" cy="12" r="3" fill="currentColor"/><circle cx="18" cy="6" r="3" fill="currentColor"/><circle cx="18" cy="18" r="3" fill="currentColor"/><path d="M8.6 10.7l6.8-3.4M8.6 13.3l6.8 3.4" stroke="currentColor" stroke-width="1.6"/></svg>';
function panelHeader(): HTMLElement {
  const head = el('header', 'panel-head');
  const mark = el('span', 'mark'); mark.innerHTML = MARK; // fixed markup, no data in it
  head.append(mark, el('span', undefined, 'Dotto · breaking API changes from PRs on this issue'));
  return head;
}
const realDemo = demo;
function trySample(): HTMLElement {
  const go = el('button', 'link', 'Try it with sample data'); go.type = 'button';
  go.addEventListener('click', async () => { demo = 'issue'; issuePanel(await call<IssueView>('issueGates')); });
  return go;
}
function drawIssuePanel(v: IssueView): void {
  app.replaceChildren(panelHeader());
  if (demo !== realDemo) { // the sample opened from an empty panel
    const back = el('button', 'link', 'Back to this issue'); back.type = 'button';
    back.addEventListener('click', async () => { demo = realDemo; issuePanel(await call<IssueView>('issueGates')); });
    const line = el('p', 'note sample-line', 'Sample data · nothing here is saved · ');
    line.append(back);
    app.append(line);
  }
  if (v.error) { app.append(el('p', 'note error', v.error)); return; }
  if (!v.runs.length) {
    const empty = el('div', 'empty');
    empty.append(el('p', undefined, 'No contract changes reported for this issue.'), el('p', 'note', `The Dotto check posts here when a PR names ${v.issueKey} in its branch or commit messages, like ${v.issueKey}-new-field.`),
      el('p', 'note', 'Not set up yet? Ask your Jira admin.'), trySample());
    app.append(empty);
    return;
  }
  const rerender = (next: IssueView): void => issuePanel({ ...next, canAcknowledge: next.canAcknowledge ?? v.canAcknowledge });
  app.append(summaryLine(v));
  for (const r of v.runs) {
    const run = el('div', 'run');
    const meta = el('p', 'run-meta');
    const sha = external(commitUrl(r, r.sha), r.sha.slice(0, 7), 'sha');
    meta.append(el('span', 'repo', r.repo), document.createTextNode(' · '), ...(r.pr ? [external(prUrl(r), `PR #${r.pr}`), document.createTextNode(' · ')] : []), sha, document.createTextNode(` · checked ${when(r.at)}`));
    run.append(meta);
    const needsRerun = openIn(r).length > 0 || (r.breaks.length > 0 && !checkAnswered(r) && v.runs.some((x) => openIn(x).length > 0)); // nothing open anywhere: the banner holds it
    if (r.pr && needsRerun && modeOf(r, v) === 'block') { const rerun = el('span', 'nowrap', ' · '); rerun.append(external(checksUrl(r), 'Re-run the check')); meta.append(rerun); } // once all are acknowledged, the banner holds it
    if (r.issueKeys.length > 1) meta.append(document.createTextNode(` · also on ${r.issueKeys.filter((k) => k !== v.issueKey).join(', ')}`));
    for (const b of [...r.breaks].sort((a, z) => Number(Boolean(a.acknowledged)) - Number(Boolean(z.acknowledged)))) run.append(breakRow(b, r, v, rerender));
    app.append(run);
  }
  const foot = el('p', 'foot');
  const csv = el('button', 'link', 'Download the record (CSV)');
  csv.addEventListener('click', async () => {
    try { const { name, csv: text } = await call<{ name: string; csv: string }>('evidenceCsv'); download(name, text); }
    catch { say('Jira didn\'t answer · try the download again', 'error'); }
  });
  foot.append(csv, el('span', 'note', `Mode: ${v.mode === 'block' ? 'Block' : 'Warn'} · set by a Jira admin`));
  app.append(foot);
}

// ---- Admin settings
const MODE_WORD: Record<Mode, string> = { block: 'Block', warn: 'Warn' };
const STATUS_PILL = { pass: ['lz-ok', 'Passed'], warn: ['lz-warn', 'Warned'], fail: ['lz-open', 'Failed'] } as const;
const lastReportText = (r: RepoSecret): string => (r.lastReport ? `last report ${when(r.lastReport.at)}${r.lastReport.pr ? ` · PR #${r.lastReport.pr}` : ''}` : 'open a test PR');
const reportPill = (r: RepoSecret): HTMLElement => (r.lastReport ? el('span', `lozenge ${STATUS_PILL[r.lastReport.status][0]}`, STATUS_PILL[r.lastReport.status][1]) : el('span', 'lozenge lz-none', 'No report yet'));

function modeSection(s: Settings): HTMLElement[] {
  const mode = el('fieldset', 'modes');
  mode.append(el('legend', 'sr-only', 'Mode'));
  const saved = el('p', 'note', s.savedBy && s.savedAt ? `Saved · ${MODE_WORD[s.mode]} · by ${s.savedBy} · ${when(s.savedAt)}` : 'Not saved yet · Block is the default');
  saved.setAttribute('role', 'status');
  const options: [Mode, string][] = [
    ['block', 'The PR check fails until someone acknowledges each change on its Jira issue. It only blocks a merge once it is a required status check in GitHub.'],
    ['warn', 'The PR check passes and lists the changes. Good for a first install or a pre-1.0 API.'],
  ];
  for (const [value, help] of options) {
    const row = el('label', 'mode');
    const radio = el('input'); radio.type = 'radio'; radio.name = 'mode'; radio.value = value; radio.checked = s.mode === value;
    radio.addEventListener('change', async () => {
      let res: { error?: string; savedBy?: string };
      try { res = await call<{ error?: string; savedBy?: string }>('saveMode', { mode: value }); }
      catch { saved.textContent = 'Jira didn\'t answer · nothing was saved. Pick again.'; return; }
      saved.textContent = res.error ?? `Saved · ${MODE_WORD[value]} · by ${res.savedBy} · ${when(new Date().toISOString())}`;
    });
    const text = el('span'); text.append(el('strong', undefined, MODE_WORD[value]), el('span', 'note', help));
    row.append(radio, text); mode.append(row);
  }
  return [el('h2', undefined, 'When a PR breaks a contract'), mode, saved];
}

function projectsSection(s: Settings): HTMLElement[] {
  const form = el('form', 'repo-form');
  const input = el('input'); input.type = 'text'; input.value = s.projects.join(', '); input.placeholder = 'The branch\'s project · or keys like KAN, PAY'; input.setAttribute('aria-label', 'Projects that hold acknowledgements');
  const save = el('button', undefined, 'Save'); save.type = 'submit';
  const note = el('p', 'note', 'An acknowledgement counts only on an issue in these projects, so a PR author can\'t name a sandbox issue they own and sign off there. Empty means the project of the issue in the branch name (or the first issue named).');
  form.append(input, save);
  form.addEventListener('submit', async (e) => {
    e.preventDefault(); save.disabled = true;
    let res: { error?: string; projects?: string[] };
    try { res = await call<{ error?: string; projects?: string[] }>('saveProjects', { projects: input.value }); }
    catch { note.textContent = 'Jira didn\'t answer · nothing was saved. Try again.'; return; }
    finally { save.disabled = false; }
    note.textContent = res.error ?? `Saved · ${res.projects!.length ? res.projects!.join(', ') : 'the branch\'s project'}`;
  });
  return [el('h2', undefined, 'Where acknowledgements count'), form, note];
}

// A setup step ticks itself from what the settings already hold; a done step folds to one line.
type SetupStep = { name: string; done: boolean; doneText?: string; body: Node[]; after?: Node[] };
function setupStep(step: SetupStep, open: boolean): HTMLElement {
  const item = el('li', `check-step ${step.done ? 'done' : 'todo'}`);
  const head = (tag: 'summary' | 'div'): HTMLElement => {
    const h = el(tag, 'check-head');
    const label = el('span', 'check-label');
    label.append(el('span', 'sr-only', step.done ? 'Done: ' : 'To do: '), el('span', 'name', step.name), ...(step.done && step.doneText ? [el('span', 'detail', step.doneText)] : []));
    h.append(el('span', 'tick'), label);
    return h;
  };
  if (step.done) {
    const fold = el('details'); fold.open = open;
    fold.append(head('summary'), ...step.body);
    item.append(fold);
  } else item.append(head('div'), ...step.body);
  item.append(...(step.after ?? []));
  return item;
}

function connectSection(s: Settings): HTMLElement[] {
  const checklist = el('ol', 'steps checklist');
  const progress = el('p', 'note', 'Dotto ticks the steps it can see. GitHub and Jira don\'t report the other two, so check those yourself.');
  const form = el('form', 'repo-form');
  const repoInput = el('input'); repoInput.type = 'text'; repoInput.placeholder = 'owner/repo, like acme/payments'; repoInput.setAttribute('aria-label', 'Repository');
  const make = el('button', undefined, 'Make secret'); make.type = 'submit';
  const out = el('div', 'secret'); // only the secret box: it is shown once, so nothing else ever replaces it
  const msg = el('div', 'secret'); // errors and the replace warning
  form.append(repoInput, make);
  const list = el('ul', 'repos');
  let pending = '';
  let secretShown = false; // keeps step 1 open while its secret is on screen
  let shownRepo = ''; // the repo whose secret is on screen
  const resetMake = (): void => { pending = ''; make.textContent = 'Make secret'; make.className = ''; msg.replaceChildren(); }; // a new name: the old warning no longer applies
  repoInput.addEventListener('input', resetMake);
  const drawRepos = (): void => {
    list.replaceChildren(...s.repos.map((r) => {
      const item = el('li');
      const off = el('button', 'link', 'Disconnect'); off.type = 'button';
      let armed = false;
      off.addEventListener('click', async () => {
        if (!armed) { armed = true; off.textContent = `Disconnect ${r.repo}? Its CI check fails from now on`; return; }
        off.disabled = true;
        let res: { error?: string; repos?: RepoSecret[] };
        try { res = await call<{ error?: string; repos?: RepoSecret[] }>('removeRepo', { repo: r.repo }); }
        catch { off.disabled = false; say('Jira didn\'t answer · nothing changed', 'error'); return; }
        if (res.error) { off.disabled = false; say(res.error, 'error'); return; }
        s.repos = s.repos.filter((x) => x.repo !== r.repo);
        if (shownRepo === r.repo) { out.replaceChildren(); secretShown = false; shownRepo = ''; } // its secret no longer works
        resetMake(); drawChecklist(); say(`Disconnected ${r.repo}`);
      });
      const name = el('strong', undefined, r.repo);
      item.append(name, document.createTextNode(' '), reportPill(r), document.createTextNode(` ${lastReportText(r)} · secret made by ${r.createdBy} · ${when(r.createdAt)} · `), off);
      return item;
    }));
  };
  const drawChecklist = (): void => {
    drawRepos();
    // A report only arrives once the workflow runs: every connected repo has to have reported.
    const silent = s.repos.filter((r) => !r.lastReport);
    const reported = s.repos.length > 0 && !silent.length;
    const waitingOn = (): HTMLElement[] => (silent.length ? [el('p', 'note', `Waiting on a report from ${silent.map((r) => r.repo).join(', ')}`)] : []); // a node sits in one place: one per step
    const repoIntro = el('p', 'step-text', 'Make its CI secret. Then add two repository secrets in GitHub.');
    const connected = s.repos.length > 0;
    const required = el('p', 'step-text', 'GitHub lists it only after it has run once. ');
    if (s.repos[0]) required.append(external(`https://github.com/${s.repos[0].repo}/settings/rules`, 'Open branch rules ↗'));
    const steps: SetupStep[] = [
      // Connected: the intro folds away; the form stays out, so another repo is one step.
      { name: 'Connect a repo', done: connected, doneText: plural(s.repos.length, 'repo'), body: connected ? [repoIntro] : [repoIntro, form, msg, out], after: connected ? [list, el('p', 'step-text', 'Connect another repo'), form, msg, out] : [list] },
      { name: 'Add the check as .github/workflows/dotto.yml', done: reported, doneText: 'the check runs in CI', body: [...waitingOn(), codeBlock(WORKFLOW, 'workflow'),
        el('p', 'note', 'Pull requests from forks fail with a note, in Block and Warn alike: GitHub gives them no secrets, so the check can\'t ask Jira.')] },
      { name: 'Show the panel on every issue', done: false, body: [el('p', 'step-text', 'Open any issue, click the Dotto icon under the title, then ⋯ → Show for all work items.'), el('p', 'note', 'Jira doesn\'t tell Dotto about this one, so it stays unticked.')] },
      { name: 'Open a test PR', done: reported, doneText: plural(s.repos.length, 'repo') + ' reported', body: [el('p', 'step-text', 'Open a test PR from a branch named like KAN-1-dotto-test. In Block the check goes red and the repo shows Failed until the change is acknowledged on KAN-1. In Warn it passes and shows Warned.'), ...waitingOn()] },
      { name: 'Make dotto a required status check', done: false, body: [required, el('p', 'note', 'GitHub doesn\'t tell Dotto which checks are required, so this stays unticked.')] },
    ];
    checklist.replaceChildren(...steps.map((step, i) => setupStep(step, i === 0 && secretShown)));
  };
  drawChecklist();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const repo = normalRepo(repoInput.value); // the same name the server keeps, so a URL or other casing still hits the guard
    if (!repo) { msg.replaceChildren(el('p', 'note error', 'Give the repo as owner/name, like acme/payments.')); return; }
    if (s.repos.some((r) => r.repo === repo) && pending !== repo) {
      pending = repo; make.textContent = 'Replace secret'; make.className = 'danger';
      msg.replaceChildren(el('p', 'callout warn', `${repo} already has a secret. Replace it and the old one stops working now.`));
      return;
    }
    let res: { repo?: string; secret?: string; error?: string };
    make.disabled = true; // a second press would make a second secret and show one that no longer works
    try { res = await call<{ repo?: string; secret?: string; error?: string }>('newSecret', { repo }); }
    catch { msg.replaceChildren(el('p', 'note error', 'Jira didn\'t answer. Press again to make the secret.')); return; }
    finally { make.disabled = false; }
    resetMake();
    if (res.error) { msg.replaceChildren(el('p', 'note error', res.error)); return; }
    s.repos = [...s.repos.filter((r) => r.repo !== res.repo), { repo: res.repo!, createdBy: 'you', createdAt: new Date().toISOString(), lastReport: null }].sort((a, z) => a.repo.localeCompare(z.repo));
    const box = el('div', 'secret-box');
    const secretRow = el('div', 'secret-row');
    secretRow.append(el('code', 'wrap', res.secret!), copyButton(res.secret!, 'secret', 'primary'));
    const urlRow = el('div', 'secret-row');
    urlRow.append(el('code', 'wrap', s.url), copyButton(s.url, 'URL'));
    box.append(el('strong', undefined, 'Copy this now. It won\'t be shown again.'), el('span', 'note', 'DOTTO_SECRET'), secretRow, el('span', 'note', 'DOTTO_URL'), urlRow,
      external(`https://github.com/${res.repo}/settings/secrets/actions/new`, `Add them as Actions secrets in ${res.repo} ↗`));
    msg.replaceChildren(); out.replaceChildren(box);
    secretShown = true; shownRepo = res.repo!; drawChecklist();
    box.querySelector<HTMLButtonElement>('button')?.focus(); // the redraw moved the form, so focus goes to Copy
  });
  return [el('h2', undefined, 'Set up'), progress, checklist];
}

function hardening(): HTMLElement {
  const details = el('details', 'sent');
  details.append(el('summary', undefined, 'Hardening'),
    el('p', 'note', 'A PR can edit its own workflow or .dotto/ config, so protect .github/ and .dotto/ with CODEOWNERS review, or run Dotto as an organization required workflow. Planned changes can be approved in .dotto/exceptions.json: see the README.'));
  const items = ['Field names and type text, like number | null', 'Dependent type names and the number of contract files scanned', 'Issue keys, the branch name, the repo, commit, commit time, PR number and workflow run number, and whether it is a merge queue run',
    'Agent names from commit trailers (Co-Authored-By, Assisted-by, Generated-by, Made-with), and the commit author when it is an agent', 'A hash of each changed type\'s file and name', 'Never file paths or code'];
  const list = el('ul');
  list.append(...items.map((t) => el('li', undefined, t)));
  details.append(el('p', 'sent-title', 'What Dotto sends to Jira'), list);
  return details;
}

function settingsPage(s: Settings): void {
  app.replaceChildren(...(demo ? [el('h1', 'title', 'Dotto settings')] : [])); // Jira already titles the admin page
  if (s.error) { app.append(el('p', 'note error', s.error)); return; }
  const connect = connectSection(s);
  const policy = [...modeSection(s), ...projectsSection(s)];
  app.append(...connect, ...policy, hardening()); // setup status first, then the policy it enforces
}

async function start(): Promise<void> {
  let surface = demo?.startsWith('admin') ? 'admin' : 'issue';
  let siteUrl = '';
  if (!demo) {
    const { view } = await import('@forge/bridge');
    const context = await view.getContext();
    surface = context.extension?.type === 'jira:adminPage' ? 'admin' : 'issue';
    siteUrl = context.siteUrl ?? '';
    if (context.theme?.colorMode) document.documentElement.dataset.colorMode = context.theme.colorMode;
    await view.theme?.enable?.();
  }
  if (surface === 'admin') settingsPage(await call<Settings>('settings', { siteUrl })); // the site address lets CI link the issue
  else {
    issuePanel(await call<IssueView>('issueGates'));
    // Back from GitHub (a re-run) or from another tab: read again while anything is still waiting, so the panel never shows a stale step.
    document.addEventListener('visibilitychange', async () => {
      if (demo || document.visibilityState !== 'visible' || !shownView || shownView.error || !waitingOnSomeone(shownView.runs)) return;
      try { issuePanel(await call<IssueView>('issueGates')); } catch { /* keep what is on screen */ }
    });
  }
}
start().catch((e) => { app.replaceChildren(el('p', 'note error', `Dotto could not load: ${e?.message ?? e}`)); });
