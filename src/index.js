// Dotto for Jira: CI posts the breaking contract changes in a PR; the issue it names holds who acknowledged each one.
import api, { route, webTrigger } from '@forge/api';
import { kvs } from '@forge/kvs';
import Resolver from '@forge/resolver';
import { randomBytes } from 'node:crypto';
import { MODES, evaluate, evidenceCsv, parseReport, verifySignature } from './gate.js';

const SECRET = 'ci-secret';
const SETTINGS = 'settings'; // { mode: 'block' | 'warn', savedBy, savedAt }
const TRIGGER = 'dotto-report';
const reportsKey = (issueKey) => `reports:${issueKey}`; // { [repo]: { sha, pr, branch, at, breaks } }, the latest run per repo
const acksKey = (issueKey) => `acks:${issueKey}`; // [{ breakId, repo, label, by, byId, at, reason }], only ever appended to

const json = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': ['application/json'] }, body: JSON.stringify(body) });
const header = (headers, name) => { const v = headers?.[name] ?? headers?.[name.toLowerCase()]; return Array.isArray(v) ? v[0] : v; };
export const readMode = async () => { const s = await kvs.get(SETTINGS); return MODES.includes(s?.mode) ? s.mode : 'block'; };

// Issue keys CI found that are real issues on this site; a typo in a branch name names nothing.
async function existingIssueKeys(keys) {
  const found = await Promise.all(keys.map(async (key) => { try { return (await api.asApp().requestJira(route`/rest/api/3/issue/${key}?fields=summary`)).ok ? key : null; } catch { return null; } }));
  return found.filter(Boolean);
}
const acksFor = async (issueKeys) => (await Promise.all(issueKeys.map(async (k) => (await kvs.get(acksKey(k))) ?? []))).flat();

// The web trigger CI calls on every run, re-runs included: it always answers from the acknowledgements as they are now.
export async function report(request) {
  const body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? {});
  const refused = verifySignature({ body, timestamp: header(request.headers, 'x-dotto-timestamp'), signature: header(request.headers, 'x-dotto-signature'), secret: await kvs.getSecret(SECRET) });
  if (refused) return json(401, { status: 'error', message: refused });
  const { report: r, error } = parseReport(body);
  if (error) return json(400, { status: 'error', message: error });
  const [mode, issueKeys] = await Promise.all([readMode(), existingIssueKeys(r.issueKeys)]);
  const result = evaluate(r, { acks: await acksFor(issueKeys), mode, knownIssueKeys: issueKeys });
  const at = new Date().toISOString();
  const stored = result.breaks.map(({ acknowledged, ...b }) => b);
  await Promise.all(issueKeys.map(async (k) => kvs.set(reportsKey(k), { ...((await kvs.get(reportsKey(k))) ?? {}), [r.repo]: { sha: r.sha, pr: r.pr, branch: r.branch, at, breaks: stored } })));
  return json(200, result);
}

// Only someone who can edit the issue acknowledges a break on it: the record stands for the team's sign-off.
async function canEdit(issueKey) {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=EDIT_ISSUES`);
    return res.ok && Boolean((await res.json()).permissions?.EDIT_ISSUES?.havePermission);
  } catch { return false; }
}
const me = async () => { const res = await api.asUser().requestJira(route`/rest/api/3/myself`); const u = await res.json(); return { accountId: u.accountId, displayName: u.displayName }; };

// One issue's runs, each break with its acknowledgement as it stands now.
async function issueView(issueKey) {
  const [reports, acks, mode] = await Promise.all([kvs.get(reportsKey(issueKey)), kvs.get(acksKey(issueKey)), readMode()]);
  const runs = Object.entries(reports ?? {}).map(([repo, run]) => ({ repo, ...run, ...evaluate({ repo, issueKeys: [issueKey], breaks: run.breaks }, { acks: acks ?? [], mode }) }));
  return { issueKey, mode, runs: runs.sort((a, b) => b.at.localeCompare(a.at)) };
}

const resolver = new Resolver();
const issueKeyOf = (context) => context?.extension?.issue?.key;

resolver.define('issueGates', async ({ context }) => {
  const issueKey = issueKeyOf(context);
  if (!issueKey) return { error: 'Open this from an issue.' };
  return { ...(await issueView(issueKey)), canAcknowledge: await canEdit(issueKey) };
});

resolver.define('acknowledge', async ({ payload, context }) => {
  const issueKey = issueKeyOf(context);
  const reason = String(payload?.reason ?? '').trim().slice(0, 300);
  if (!reason) return { error: 'Say in one line why this break is fine to ship.' };
  if (!(await canEdit(issueKey))) return { error: 'Only someone who can edit this issue acknowledges a break on it.' };
  const view = await issueView(issueKey);
  const target = view.runs.flatMap((run) => run.breaks.map((b) => ({ ...b, repo: run.repo }))).find((b) => b.id === payload?.breakId);
  if (!target) return { error: 'That break is no longer in the latest run for this issue.' };
  if (target.acknowledged) return { error: 'Already acknowledged.' };
  const who = await me();
  const acks = (await kvs.get(acksKey(issueKey))) ?? [];
  await kvs.set(acksKey(issueKey), [...acks, { breakId: target.id, repo: target.repo, label: target.label, by: who.displayName, byId: who.accountId, at: new Date().toISOString(), reason }]);
  return { ...(await issueView(issueKey)), canAcknowledge: true };
});

resolver.define('evidenceCsv', async ({ context }) => {
  const issueKey = issueKeyOf(context);
  const view = await issueView(issueKey);
  return { name: `dotto-${issueKey}.csv`, csv: evidenceCsv(view.runs.flatMap((run) => run.breaks.map((b) => ({ ...b, issueKey, repo: run.repo, sha: run.sha, pr: run.pr, reportedAt: run.at })))) };
});

export const handler = resolver.getDefinitions();

// Admin page only, behind its own function: the issue panel can never call these. Each call checks Jira admin too.
const admin = new Resolver();
async function isAdmin() {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
    return res.ok && Boolean((await res.json()).permissions?.ADMINISTER?.havePermission);
  } catch { return false; }
}
const adminOnly = (fn) => async (req) => ((await isAdmin()) ? fn(req) : { error: 'Only a Jira admin changes Dotto settings.' });
// Block or Warn, and the CI secret (shown once, then only whether one exists).
admin.define('settings', adminOnly(async () => {
  const [s, secret] = await Promise.all([kvs.get(SETTINGS), kvs.getSecret(SECRET)]);
  return { mode: MODES.includes(s?.mode) ? s.mode : 'block', savedBy: s?.savedBy ?? null, savedAt: s?.savedAt ?? null, hasSecret: Boolean(secret), url: await webTrigger.getUrl(TRIGGER) };
}));
admin.define('saveMode', adminOnly(async ({ payload }) => {
  if (!MODES.includes(payload?.mode)) return { error: 'Pick Block or Warn.' };
  const who = await me();
  await kvs.set(SETTINGS, { mode: payload.mode, savedBy: who.displayName, savedAt: new Date().toISOString() });
  return { mode: payload.mode, savedBy: who.displayName };
}));
admin.define('newSecret', adminOnly(async () => {
  const secret = randomBytes(32).toString('hex');
  await kvs.setSecret(SECRET, secret);
  return { secret, url: await webTrigger.getUrl(TRIGGER) }; // the old secret stops working now
}));
export const adminHandler = admin.getDefinitions();
