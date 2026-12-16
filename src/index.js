// Dotto for Jira: CI posts the breaking contract changes in a PR; the issues it names hold who acknowledged each one.
import api, { getAppContext, route, webTrigger } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import ResolverModule from '@forge/resolver';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
// The package is CommonJS without an __esModule flag, so under "type": "module" the default import is the whole exports object.
const Resolver = ResolverModule.default ?? ResolverModule;
import { MODES, breakLabel, evaluate, parseReport, repoId, runId, verifySignature, withoutBranchType } from './gate.js';
import { evidenceCsv } from './csv.js';
import { normalRepo } from './setup.js';

export const SETTINGS = 'settings'; // { mode: 'block' | 'warn', savedBy, savedById, savedAt }
export const REPOS = 'repos'; // [{ repo, createdBy, createdById, createdAt }]: the repos that have a CI secret
const PROJECTS = 'projects'; // [project key]: where acknowledgements may be given; empty means the branch key's project
const SITE_URL = 'site-url'; // this Jira site's address, saved from the admin page so CI can link the issue
const lastReportKey = (repo) => `last-report:${repoId(repo)}`; // { at, pr, status }: shown in settings as proof the wiring works
const TRIGGER = 'dotto-report';
const secretKey = (repo) => `ci-secret:${repoId(repo)}`; // one secret per repo, so a repo can only report as itself
const runKey = (issueKey, id) => `run:${issueKey}:${id}`; // { repo, pr, branch, sha, committedAt, issueKeys, at, breaks }: the latest run of one PR
const latestKey = (id) => `latest:${id}`; // { issueKeys, committedAt, runOrder }: the issues this PR names now; an older run on a dropped issue never counts
const issueSetId = (keys) => createHash('sha256').update([...keys].sort().join(',')).digest('hex').slice(0, 16); // fixed length: Forge keys stop at 500 characters
const ackKey = (id, breakId, issueKeys) => `ack:${id}:${breakId}:${issueSetId(issueKeys)}`; // one per break and set of issues, written once: adding an issue asks again

const json = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': ['application/json'] }, body: JSON.stringify(body) });
const header = (headers, name) => { const v = headers?.[name] ?? headers?.[name.toLowerCase()]; return Array.isArray(v) ? v[0] : v; };
// Paid listing: only an explicit `active: false` is lapsed. No license at all (development, staging, install links) keeps working.
export const LICENSE_LAPSED = 'Dotto\'s trial has ended on this site. Ask your Jira admin to subscribe on the Atlassian Marketplace.';
const isLapsed = (license) => license?.active === false;
// Web triggers get no context argument: the runtime's app context carries the same license. Unreadable counts as no license.
const licenseOfInvocation = () => { try { return getAppContext().license; } catch { return undefined; } };
export const readMode = async () => { const s = await kvs.get(SETTINGS); return MODES.includes(s?.mode) ? s.mode : 'block'; };

// Every stored value under a key prefix, through the query cursor.
export async function queryAll(prefix) {
  const out = [];
  let cursor;
  do {
    const q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(50);
    const { results = [], nextCursor } = await (cursor ? q.cursor(cursor) : q).getMany();
    out.push(...results);
    cursor = nextCursor;
  } while (cursor);
  return out;
}
const acksOfRun = async (id) => (await queryAll(`ack:${id}:`)).map((r) => r.value);
// An acknowledgement counts only while every issue the PR names now was named when it was given (an ack from before 2.10 covers its own issue).
// Matched by key or by Jira's issue id, so an issue moved to another project keeps its acknowledgement.
const acksCovering = (acks, { issueKeys, issueIdOf = {} }) => acks.filter((a) => issueKeys.every((k) => (a.issueKeys ?? [a.issueKey]).includes(k) || (issueIdOf[k] && (a.issueIds ?? []).includes(issueIdOf[k]))));
const projectOf = (issueKey) => issueKey.slice(0, issueKey.lastIndexOf('-'));
// Where a run's acknowledgements count: the admin's projects, else the project of the branch's own key (CI sends branch keys first).
const ackProjectsOf = (issueKeys, adminProjects) => (adminProjects?.length ? adminProjects : issueKeys.slice(0, 1).map(projectOf));
// Older acks have no issueId: with one issue in their run, that issue's id is the one.
const givenOnIssueId = (a) => a.issueId ?? (a.issueIds?.length === 1 ? a.issueIds[0] : undefined);
// Counts if given in one of `projects`, or on an issue since moved into the run (matched by Jira's issue id).
const acksInProjects = (acks, projects, { issueKeys, issueIdOf = {} }) => acks.filter((a) => projects.includes(projectOf(a.issueKey)) || issueKeys.some((k) => projects.includes(projectOf(k)) && issueIdOf[k] && issueIdOf[k] === givenOnIssueId(a)));

// Issue keys CI found that are real issues, as Jira names them now: a moved issue reports under its new key.
// Only a 404 means "no such issue". A 429, 5xx or network error is `unanswered`, so callers fail closed.
async function canonicalIssueKeys(keys, branchAlternates = null) {
  const found = await Promise.all(keys.map(async (key) => {
    try {
      const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}?fields=summary`);
      if (res.ok) { const issue = await res.json(); return { sent: key, key: issue.key ?? key, id: issue.id }; }
      if (res.status === 404) return { sent: key };
      return [401, 403].includes(res.status) ? { sent: key, unanswered: key, refused: true } : { sent: key, unanswered: key };
    } catch { return { sent: key, unanswered: key }; }
  }));
  // CI sends a branch's DOCS_PORTAL-12 both whole and as PORTAL-12: when the whole key is a real issue, it is the one meant.
  const realWhole = new Set(found.filter((f) => f.key).map((f) => f.sent));
  // Only the branch's stripped forms give way: the same key from a commit subject stays (older Actions don't say which is which).
  const canGiveWay = (f) => !branchAlternates || branchAlternates.includes(f.sent);
  const shadowed = (f) => canGiveWay(f) && found.some((w) => w.sent !== f.sent && realWhole.has(w.sent) && withoutBranchType(w.sent) === f.sent);
  const kept = found.filter((f) => !shadowed(f));
  const issueIdOf = Object.fromEntries(kept.filter((f) => f.key && f.id).map((f) => [f.key, String(f.id)]));
  return { keys: [...new Set(kept.map((f) => f.key).filter(Boolean))], issueIdOf, unanswered: kept.map((f) => f.unanswered).filter(Boolean), refused: kept.some((f) => f.refused) };
}
// A 401/403 won't clear by waiting: it means the app has lost access, so an admin is named instead of "try again".
const jiraUnansweredMessage = (keys, refused = false) => (refused ? `Jira refused Dotto access to ${keys.join(', ')}. A Jira admin checks the app's access.` : `Jira didn't answer for ${keys.join(', ')}. Try again in a minute.`);

const MAX_RUN_BYTES = 200 * 1024;
const sizeOf = (v) => Buffer.byteLength(JSON.stringify(v));
function fitRun(run) {
  if (sizeOf(run) <= MAX_RUN_BYTES) return run;
  const cut = { ...run, breaks: run.breaks.map((b) => (b.affects.length > 5 ? { ...b, affects: [...b.affects.slice(0, 5), `+${b.affects.length - 5} more`] } : b)) };
  return sizeOf(cut) <= MAX_RUN_BYTES ? cut : null;
}
// The web trigger CI calls on every run, re-runs included: it always answers from the acknowledgements as they are now.
export async function report(request) {
  const body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? {});
  const { report: r, error } = parseReport(body);
  if (error) return json(400, { status: 'error', message: error });
  const refused = verifySignature({ repo: r.repo, body, timestamp: header(request.headers, 'x-dotto-timestamp'), signature: header(request.headers, 'x-dotto-signature'), secret: await kvs.getSecret(secretKey(r.repo)) });
  if (refused) return json(401, { status: 'error', message: refused });
  // A lapsed licence is the admin's to fix: the PR passes with a warning and nothing is recorded.
  if (isLapsed(licenseOfInvocation())) return json(200, { status: 'warn', message: LICENSE_LAPSED, breaks: [] });
  const id = runId(r);
  if (r.queue) return json(200, await checkQueueRun(r, id));
  const hold = await holdRecording(id);
  if (hold.error) return json(503, { status: 'error', message: hold.error });
  try { return await recordRun(r, id); } finally { await releaseRecording(id, hold.id); }
}

// The issues a run may be acknowledged on: real ones, in the run's projects (see ackProjectsOf).
async function issuesForRun(issueKeys, branchAlternates) {
  const [found, allowed] = await Promise.all([canonicalIssueKeys(issueKeys, branchAlternates), kvs.get(PROJECTS)]);
  const projects = ackProjectsOf(found.keys, allowed);
  const outsideProjects = found.keys.filter((k) => !projects.includes(projectOf(k)));
  return { ...found, keys: found.keys.filter((k) => !outsideProjects.includes(k)), outsideProjects, projects };
}
// A link to each issue for the CI log, once an admin has opened Dotto settings on this site.
const issueLinksOf = async (issueKeys) => { const site = await kvs.get(SITE_URL); return site ? Object.fromEntries(issueKeys.map((k) => [k, `${site}/browse/${k}`])) : {}; };

// A merge queue run names only its commit subjects, so it checks against the issues the PR's own run recorded and stores nothing.
async function checkQueueRun(r, id) {
  const before = await kvs.get(latestKey(id));
  const [mode, { keys: issueKeys, issueIdOf, outsideProjects, projects, unanswered, refused: accessRefused }, acks] = await Promise.all([readMode(), issuesForRun(before?.issueKeys ?? r.issueKeys, before ? null : r.branchAlternates), acksOfRun(id)]);
  if (unanswered.length) return { status: 'error', message: accessRefused ? jiraUnansweredMessage(unanswered, true) : `${jiraUnansweredMessage(unanswered)} Re-run the check.` };
  // Judged on the PR's recorded issues: a commit subject's key is not "missing from this site" just because the PR's run didn't name it.
  return { ...evaluate({ ...r, issueKeys }, { acks: acksInProjects(acksCovering(acks, { issueKeys, issueIdOf }), projects, { issueKeys, issueIdOf }), mode, knownIssueKeys: issueKeys, outsideProjects }), issueLinks: await issueLinksOf(issueKeys) };
}

// One run of a PR records at a time: two at once could leave the older one's issues as the PR's latest.
const recordingKey = (id) => `recording:${id}`;
// Longer than Forge lets a web trigger run (55 s), so a run still working can never find its own hold taken over.
const HOLD_MS = 60 * 1000;
const STORAGE_DOWN = 'Jira storage didn\'t answer, so nothing was checked. Re-run the check in a minute.';
// { id } once held, or { error } to send CI: only another run's hold is waited for.
async function holdRecording(id) {
  const hold = { id: randomUUID(), until: Date.now() + HOLD_MS };
  for (let tries = 0; tries < 10; tries += 1) {
    try { await kvs.set(recordingKey(id), hold, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 1, unit: 'MINUTES' } }); return { id: hold.id }; }
    catch (e) {
      let held;
      try { held = await kvs.get(recordingKey(id)); } catch { return { error: STORAGE_DOWN }; }
      if (e?.code !== 'KEY_ALREADY_EXISTS' && held === undefined) return { error: STORAGE_DOWN }; // the write failed with no hold in the way
      // Forge may keep an expired key for up to 48 hours, so a hold left by a crashed run is taken over once its own time is up.
      if (held && !(held.until > Date.now()) && (await tookOver(id, held, hold))) return { id: hold.id };
      await new Promise((done) => setTimeout(done, 500));
    }
  }
  return { error: 'Another run of this PR is being recorded right now. Re-run the check in a minute.' };
}
// Only one run takes over a stale hold: a key named after that hold can be created once. Nothing is deleted, so a late
// run can't remove the new holder's hold. (A hold from before 2.14 is a bare id with no time: it counts as stale.)
async function tookOver(id, stale, hold) {
  try { await kvs.set(`${recordingKey(id)}:after:${stale.id ?? stale}`, hold.id, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 1, unit: 'MINUTES' } }); }
  catch { return false; }
  await kvs.set(recordingKey(id), hold, { ttl: { value: 1, unit: 'MINUTES' } });
  return true;
}
// A run slower than the minute may find another run holding it by now: only its own hold is freed.
async function releaseRecording(id, holdId) {
  if ((await kvs.get(recordingKey(id)))?.id === holdId) await kvs.delete(recordingKey(id));
}

// The later workflow run wins: a new push or force-push gets a higher run id, a re-run keeps its own. Older Actions send commit time only.
const isNewerRun = (a, b) => (a.runOrder && b.runOrder ? a.runOrder > b.runOrder : Date.parse(a.committedAt) > Date.parse(b.committedAt));
const NEWER_RECORDED = 'A run for a newer push of this PR is already recorded. Re-run the check on the latest run, or push a new commit.';

// Break id → when it first appeared on this PR, from the stored copies of the previous run (runs before trails began count from their run time).
function firstSeenOfBreaks(storedRuns) {
  const seen = new Map();
  for (const run of storedRuns.filter(Boolean)) for (const b of run.breaks) if (!seen.has(b.id)) seen.set(b.id, b.foundAt ?? run.at);
  return seen;
}

async function recordRun(r, id) {
  const [mode, { keys: issueKeys, issueIdOf, outsideProjects, projects, unanswered, refused: accessRefused }, acks, before] = await Promise.all([readMode(), issuesForRun(r.issueKeys, r.branchAlternates), acksOfRun(id), kvs.get(latestKey(id))]);
  if (unanswered.length) return json(503, { status: 'error', message: accessRefused ? jiraUnansweredMessage(unanswered, true) : `${jiraUnansweredMessage(unanswered)} Re-run the check.` });
  // An older run that arrives late is refused even when it names other issues than the newer run.
  if (before && isNewerRun(before, r)) return json(409, { status: 'error', message: NEWER_RECORDED });
  const stored = await Promise.all(issueKeys.map((k) => kvs.get(runKey(k, id))));
  if (stored.some((s) => s && isNewerRun(s, r))) return json(409, { status: 'error', message: NEWER_RECORDED });
  const result = evaluate(r, { acks: acksInProjects(acksCovering(acks, { issueKeys, issueIdOf }), projects, { issueKeys, issueIdOf }), mode, knownIssueKeys: issueKeys, outsideProjects });
  // `mode` is the one this run was judged under, so a later switch doesn't rewrite what CI said.
  // `checked` is what CI answered on this run; `foundAt` survives re-runs, so a break's trail starts where it first appeared.
  const at = new Date().toISOString();
  const foundAtOf = firstSeenOfBreaks(stored);
  const run = { repo: r.repo, pr: r.pr, branch: r.branch, sha: r.sha, committedAt: r.committedAt, runOrder: r.runOrder, trailersRead: r.trailersRead, mode, issueKeys, issueIdOf, at, checked: { status: result.status, at }, breaks: result.breaks.map(({ acknowledged, ...b }) => ({ ...b, foundAt: foundAtOf.get(b.id) ?? at })) };
  // Forge keeps up to 240 KiB per value: long "could affect" lists are cut to a few names plus a count before that.
  const fitted = fitRun(run);
  if (!fitted) return json(400, { status: 'error', message: `This PR's ${run.breaks.length} breaking changes are too large to record. Split it, or list planned changes in .dotto/exceptions.json.` });
  await Promise.all(issueKeys.map((k) => kvs.set(runKey(k, id), fitted)));
  // An issue the PR no longer names loses its copy of the run, so nobody acknowledges from there.
  await Promise.all((before?.issueKeys ?? []).filter((k) => !issueKeys.includes(k)).map((k) => kvs.delete(runKey(k, id))));
  await kvs.set(latestKey(id), { issueKeys, committedAt: r.committedAt, runOrder: r.runOrder });
  await kvs.set(lastReportKey(r.repo), { at: run.at, pr: r.pr, status: result.status });
  return json(200, { ...result, issueLinks: await issueLinksOf(issueKeys) });
}

// Only someone who can edit the issue acknowledges a break on it: the record stands for the team's sign-off.
async function canEdit(issueKey) {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=EDIT_ISSUES`);
    return res.ok && Boolean((await res.json()).permissions?.EDIT_ISSUES?.havePermission);
  } catch { return false; }
}
const me = async () => { const res = await api.asUser().requestJira(route`/rest/api/3/myself`); const u = await res.json(); return { accountId: u.accountId, displayName: u.displayName }; };

// One issue's PR runs, each break with its acknowledgement on that PR, whichever of the PR's issues it was given on.
async function issueView(issueKey) {
  const [rows, mode, adminProjects] = await Promise.all([queryAll(`run:${issueKey}:`), readMode(), kvs.get(PROJECTS)]);
  const runs = await Promise.all(rows.map(async ({ key, value: run }) => {
    const id = key.slice(`run:${issueKey}:`.length);
    const acks = await acksOfRun(id);
    const counting = acksInProjects(acksCovering(acks, run), ackProjectsOf(run.issueKeys, adminProjects), run);
    return { runId: id, ...run, ...evaluate({ repo: run.repo, issueKeys: run.issueKeys, breaks: run.breaks }, { acks: counting, mode: run.mode ?? mode, knownIssueKeys: run.issueKeys }), acks };
  }));
  return { issueKey, mode, runs: runs.sort((a, b) => b.at.localeCompare(a.at)) };
}
const publicView = (view) => ({ ...view, runs: view.runs.map(({ acks, ...run }) => run) });

const resolver = new Resolver();
const issueKeyOf = (context) => context?.extension?.issue?.key;

resolver.define('issueGates', async ({ context }) => {
  const issueKey = issueKeyOf(context);
  if (!issueKey) return { error: 'Open this from an issue.' };
  const view = publicView(await issueView(issueKey));
  if (isLapsed(context?.license)) return { ...view, canAcknowledge: false, licenseLapsed: LICENSE_LAPSED };
  return { ...view, canAcknowledge: await canEdit(issueKey) };
});

const prName = (run) => (run.pr ? `PR #${run.pr}` : `branch ${run.branch}`);
const prUrl = (run) => `https://github.com/${run.repo}/${run.pr ? `pull/${run.pr}` : `tree/${encodeURIComponent(run.branch)}`}`;
const linked = (text, href, marks = []) => ({ type: 'text', text, marks: [...marks, { type: 'link', attrs: { href } }] });
// The sign-off as a reader of the issue needs it: who (a mention), what (the change, as code), where (PR and commit, one click away), why.
export function acknowledgementComment({ who, label, run, reason }) {
  const code = [{ type: 'code' }];
  return { type: 'doc', version: 1, content: [
    { type: 'paragraph', content: [
      { type: 'text', text: 'Dotto · ' },
      { type: 'mention', attrs: { id: who.accountId, text: `@${who.displayName}` } },
      { type: 'text', text: ' acknowledged ' },
      { type: 'text', text: label, marks: code },
      { type: 'text', text: ' in ' },
      linked(`${run.repo} ${prName(run)}`, prUrl(run)),
      { type: 'text', text: ' at ' },
      linked(run.sha.slice(0, 7), `https://github.com/${run.repo}/commit/${run.sha}`, code),
    ] },
    { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: reason }] }] },
  ] };
}
resolver.define('acknowledge', async ({ payload, context }) => {
  const issueKey = issueKeyOf(context);
  if (isLapsed(context?.license)) return { error: LICENSE_LAPSED };
  const reason = String(payload?.reason ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300); // one line: CI prints it, and a new line could start a GitHub workflow command
  if (!reason) return { error: 'Say in one line why this break is fine to ship.' };
  const allowed = await kvs.get(PROJECTS);
  if (allowed?.length && !allowed.includes(projectOf(issueKey))) return { error: `Dotto settings don't accept acknowledgements in ${projectOf(issueKey)}. A Jira admin picks the projects.` };
  if (!(await canEdit(issueKey))) return { error: 'Only someone who can edit this issue acknowledges a break on it.' };
  const view = await issueView(issueKey);
  const run = view.runs.find((r) => r.runId === payload?.runId);
  const target = run?.breaks.find((b) => b.id === payload?.breakId);
  if (!target) return { error: 'That break is no longer in the latest run of this PR.' };
  const projects = ackProjectsOf(run.issueKeys, allowed);
  if (!projects.includes(projectOf(issueKey))) return { error: `Acknowledgements on this PR count only in ${projects.join(', ')}, the project of the issue its branch names.` };
  const latest = await kvs.get(latestKey(run.runId));
  if (latest && !latest.issueKeys.includes(issueKey)) return { error: `The latest run of this PR no longer names ${issueKey}. Acknowledge it from an issue the PR names now.` };
  // Someone got there first (another tab, another person): send the current view so the panel shows who, not a dead form.
  const alreadyAcknowledged = async () => ({ ...publicView(await issueView(issueKey)), canAcknowledge: true, error: 'Already acknowledged.' });
  if (target.acknowledged) return alreadyAcknowledged();
  // The PR author picks the issue keys, so one editable issue is not enough: the acknowledgement counts on all of them.
  const { keys: stillThere, unanswered, refused: accessRefused } = await canonicalIssueKeys(run.issueKeys); // a deleted issue can't hold an acknowledgement back
  if (unanswered.length) return { error: jiraUnansweredMessage(unanswered, accessRefused) };
  const notEditable = (await Promise.all(stillThere.map(async (k) => ((await canEdit(k)) ? null : k)))).filter(Boolean);
  if (notEditable.length) return { error: `This PR also names ${notEditable.join(', ')}, which you can't edit. Someone who can edit every issue it names acknowledges it.` };
  const who = await me();
  // Covers every issue the run names, deleted ones too: the next run's set is a subset, and every live one passed the edit check.
  const ack = { breakId: target.id, runId: run.runId, repo: run.repo, pr: run.pr, branch: run.branch, sha: run.sha, label: target.label, affects: target.affects, agents: target.agents ?? [], trailersRead: run.trailersRead === true, mode: run.mode, issueKey, issueId: run.issueIdOf?.[issueKey], issueKeys: run.issueKeys, issueIds: Object.values(run.issueIdOf ?? {}), by: who.displayName, byId: who.accountId, at: new Date().toISOString(), reason };
  try { await kvs.set(ackKey(run.runId, target.id, run.issueKeys), ack, { keyPolicy: 'FAIL_IF_EXISTS' }); } catch { return alreadyAcknowledged(); } // two presses at once keep one
  // The issue's own history keeps it too, outside app storage. Every issue the PR names gets it, posted as the person (edit checked above).
  const body = acknowledgementComment({ who, label: target.label, run, reason });
  for (const key of stillThere) try { await api.asUser().requestJira(route`/rest/api/3/issue/${key}/comment`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body }) }); } catch { /* the acknowledgement stands without its comment */ }
  return { ...publicView(await issueView(issueKey)), canAcknowledge: true };
});

const isShownOn = (run, ack) => run.breaks.some((b) => b.id === ack.breakId && b.acknowledged?.byId === ack.byId && b.acknowledged?.at === ack.at);
// Every break in every PR run on this issue, plus acknowledgements not shown on one of those breaks.
resolver.define('evidenceCsv', async ({ context }) => {
  const issueKey = issueKeyOf(context);
  const view = await issueView(issueKey);
  const rows = view.runs.flatMap((run) => [
    ...run.breaks.map((b) => ({ ...b, issueKey, repo: run.repo, pr: run.pr, sha: run.sha, reportedAt: run.at, current: true, counts: b.acknowledged ? 'yes' : '', trailersRead: run.trailersRead, mode: run.mode })),
    // Also kept: an acknowledgement that no longer counts, because its break left the run or the PR's issues changed since.
    ...run.acks.filter((a) => !isShownOn(run, a)).map((a) => ({ issueKey, repo: a.repo, pr: a.pr, sha: a.sha, label: a.label ?? breakLabel(a), affects: a.affects ?? [], agents: a.agents, trailersRead: a.trailersRead, mode: a.mode, acknowledged: a, reportedAt: '', current: run.breaks.some((b) => b.id === a.breakId), counts: 'no' })),
  ]);
  return { name: `dotto-${issueKey}.csv`, csv: evidenceCsv(rows) };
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
const licensedOnly = (fn) => async (req) => (isLapsed(req.context?.license) ? { error: LICENSE_LAPSED } : fn(req));
// Block or Warn, the allowed projects, and the repos with a CI secret and their last report (a secret is shown once, then only that it exists).
admin.define('settings', adminOnly(async ({ payload }) => {
  if (/^https:\/\/[\w.-]+$/.test(payload?.siteUrl ?? '')) await kvs.set(SITE_URL, payload.siteUrl); // from the admin page's own Jira context
  const [s, repos, projects] = await Promise.all([kvs.get(SETTINGS), kvs.get(REPOS), kvs.get(PROJECTS)]);
  const withLastReport = await Promise.all((repos ?? []).map(async (r) => ({ ...r, lastReport: (await kvs.get(lastReportKey(r.repo))) ?? null })));
  return { mode: MODES.includes(s?.mode) ? s.mode : 'block', savedBy: s?.savedBy ?? null, savedAt: s?.savedAt ?? null, projects: projects ?? [], repos: withLastReport, url: await webTrigger.getUrl(TRIGGER) };
}));
admin.define('saveProjects', adminOnly(licensedOnly(async ({ payload }) => {
  const projects = [...new Set(String(payload?.projects ?? '').toUpperCase().split(/[\s,]+/).filter(Boolean))];
  const bad = projects.find((p) => !/^[A-Z][A-Z0-9_]+$/.test(p));
  if (bad) return { error: `${bad} isn't a project key. Use keys like KAN, separated by commas.` };
  await kvs.set(PROJECTS, projects);
  return { projects };
})));
admin.define('removeRepo', adminOnly(async ({ payload }) => {
  const repo = normalRepo(payload?.repo);
  if (!repo) return { error: 'Give the repo as owner/name, like acme/payments.' };
  await kvs.deleteSecret(secretKey(repo)); // its CI runs are refused from now on
  await kvs.delete(lastReportKey(repo));
  const repos = ((await kvs.get(REPOS)) ?? []).filter((r) => r.repo !== repo);
  await kvs.set(REPOS, repos);
  return { repos };
}));
admin.define('saveMode', adminOnly(licensedOnly(async ({ payload }) => {
  if (!MODES.includes(payload?.mode)) return { error: 'Pick Block or Warn.' };
  const who = await me();
  await kvs.set(SETTINGS, { mode: payload.mode, savedBy: who.displayName, savedById: who.accountId, savedAt: new Date().toISOString() });
  return { mode: payload.mode, savedBy: who.displayName };
})));
admin.define('newSecret', adminOnly(licensedOnly(async ({ payload }) => {
  const repo = normalRepo(payload?.repo);
  if (!repo) return { error: 'Give the repo as owner/name, like acme/payments.' };
  const secret = randomBytes(32).toString('hex');
  await kvs.setSecret(secretKey(repo), secret);
  await kvs.delete(lastReportKey(repo)); // the old secret's report no longer proves the wiring
  const who = await me();
  const repos = ((await kvs.get(REPOS)) ?? []).filter((r) => r.repo !== repo);
  await kvs.set(REPOS, [...repos, { repo, createdBy: who.displayName, createdById: who.accountId, createdAt: new Date().toISOString() }].sort((a, b) => a.repo.localeCompare(b.repo)));
  return { repo, secret, url: await webTrigger.getUrl(TRIGGER) }; // this repo's old secret stops working now
})));
export const adminHandler = admin.getDefinitions();
