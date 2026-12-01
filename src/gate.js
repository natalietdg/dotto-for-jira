// The gate, with no Forge in it: what CI sent, checked and named, and whether the PR may merge.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { normalRepo } from './setup.js';

export const MODES = ['block', 'warn'];
export const REPLAY_WINDOW_SECONDS = 300;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;
const SHA = /^[0-9a-f]{7,40}$/;
const NODE = /^[0-9a-f]{16}$/;
const MAX_BREAKS = 200;
const MAX_AFFECTS = 50;
const MAX_AGENTS = 5;
const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g; // a right-to-left override could make one name read as another
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
// The parts that name a break, and how long each may be: a longer one is refused, never cut, so two changes can't share a name.
const NAME_LIMITS = { schema: 120, field: 200, kind: 60, from: 200, to: 200 };
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

// Storage-safe ids: Forge keys can't hold "/" or "#", so a repo or a run is named by a short hash of it.
export const repoId = (repo) => sha256(`repo\u0000${repo.toLowerCase()}`).slice(0, 24);
export const runKeyOf = (r) => `${r.repo}#${r.pr ? `pr${r.pr}` : `branch:${r.branch}`}`; // one PR, one run: two PRs on an issue never overwrite each other
export const runId = (r) => sha256(`run\u0000${runKeyOf(r)}`).slice(0, 24);

// CI signs `timestamp.body` with its repo's secret; a request older than five minutes is refused as a replay.
// An unknown repo and a wrong secret get the same answer, so the trigger never says which repos are connected.
export const BAD_SIGNATURE = 'Signature does not match a CI secret for this repo. A Jira admin makes one in Dotto settings.';
export function verifySignature({ body, timestamp, signature, secret, now = Date.now() }) {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > REPLAY_WINDOW_SECONDS) return 'Timestamp missing or more than 5 minutes off.';
  if (!secret) return BAD_SIGNATURE;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  const given = String(signature ?? '').replace(/^sha256=/, '');
  if (!/^[0-9a-f]{64}$/.test(given) || !timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'))) return BAD_SIGNATURE;
  return null;
}

// "bugfix_kan-13" names KAN-13: a branch-type word joined by "_" is not part of a project key.
const BRANCH_TYPE = /^(?:FEATURE|FEAT|BUGFIX|BUG|FIX|HOTFIX|CHORE|RELEASE|TASK|STORY|REFACTOR|DOCS|TEST)_(?=[A-Z])/;
export const withoutBranchType = (key) => { let k = key; while (BRANCH_TYPE.test(k)) k = k.replace(BRANCH_TYPE, ''); return k; }; // feature_bugfix_kan-1 → KAN-1

export const MAX_ISSUE_KEYS = 20;
// A merge queue checks ref gh-readonly-queue/<base>/pr-<n>-<sha>; Actions before 2.11 don't send `queue`, so the ref says it.
const QUEUE_BRANCH = /^gh-readonly-queue\//;

// Only the fields the gate needs: names and types, never file paths or code.
export function parseReport(raw) {
  let r;
  try { r = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return { error: 'Body is not JSON.' }; }
  if (!r || typeof r !== 'object') return { error: 'Body is not a report.' };
  const repo = normalRepo(text(r.repo, 200));
  if (!repo) return { error: 'repo must be owner/name.' };
  const sha = text(r.sha, 40).toLowerCase();
  if (!SHA.test(sha)) return { error: 'sha must be a commit hash.' };
  const committedAt = text(r.committedAt, 40);
  if (!Number.isFinite(Date.parse(committedAt))) return { error: 'committedAt must be the commit\'s ISO time.' };
  const issueKeys = [...new Set((Array.isArray(r.issueKeys) ? r.issueKeys : []).map((k) => text(k, 40).toUpperCase()).filter((k) => ISSUE_KEY.test(k)))];
  // Refused, never cut: a dropped key would be an issue whose sign-off is never asked for.
  if (issueKeys.length > MAX_ISSUE_KEYS) return { error: `This PR names ${issueKeys.length} issue keys in its branch and commit names; Dotto checks up to ${MAX_ISSUE_KEYS}. Reword the commit subjects or split the PR.` };
  const sent = Array.isArray(r.breaks) ? r.breaks : [];
  const total = Math.max(sent.length, Number.isInteger(r.total) ? r.total : 0);
  if (total > MAX_BREAKS) return { error: `This PR has ${total} breaking changes; Dotto checks up to ${MAX_BREAKS} in one PR. Split it, or list planned changes in .dotto/exceptions.json.` };
  const tooLong = sent.flatMap((b) => Object.entries(NAME_LIMITS).filter(([k, max]) => typeof b?.[k] === 'string' && b[k].length > max).map(([k, max]) => `${b.schema}${b.field ? `.${b.field}` : ''} ${k} is over ${max} characters`));
  if (tooLong.length) return { error: `${tooLong[0].slice(0, 300)}, so Dotto can't name the change exactly.` };
  const breaks = sent.map((b) => ({
    schema: text(b?.schema, NAME_LIMITS.schema),
    field: text(b?.field, NAME_LIMITS.field),
    kind: text(b?.kind, NAME_LIMITS.kind),
    from: text(b?.from, NAME_LIMITS.from),
    to: text(b?.to, NAME_LIMITS.to),
    node: NODE.test(b?.node) ? b.node : '', // a hash of the changed type's file and name, never the path itself
    affects: [...new Set((Array.isArray(b?.affects) ? b.affects : []).map((a) => text(a, 120)).filter(Boolean))].slice(0, MAX_AFFECTS),
    inRepo: text(b?.inRepo, 300) || null, // the reason from .dotto/exceptions.json at the PR's base
    // Agents named in trailers of commits that changed the type's file: self-reported, shown as such, never part of breakId.
    agents: [...new Set((Array.isArray(b?.agents) ? b.agents : []).map((a) => text(a, 60).replace(BIDI, '').trim()).filter(Boolean))].slice(0, MAX_AGENTS),
    agentCommit: SHA.test(b?.agentCommit) ? b.agentCommit : '',
  })).filter((b) => b.schema && b.kind);
  const pr = Number.isInteger(r.pr) && r.pr > 0 ? r.pr : null;
  const branch = text(r.branch, 200);
  if (!pr && !branch) return { error: 'Send the PR number or the branch name.' };
  const runOrder = Number.isSafeInteger(r.runOrder) && r.runOrder > 0 ? r.runOrder : null;
  // The branch name only marks a queue run for Actions older than 2.11, which send no runOrder: a PR branch can be named anything.
  const queue = r.queue === true || (!runOrder && QUEUE_BRANCH.test(branch));
  return { report: { repo, sha, committedAt, runOrder, queue, trailersRead: r.trailersRead === true, pr, branch, issueKeys, breaks } };
}

// One break, named the same on every run of its PR: the same change keeps its acknowledgement, a different one asks again.
// `node` tells apart two types with the same name in different files.
export const breakId = (repo, b) => sha256([repo, b.node ?? '', b.schema, b.field, b.kind, b.from, b.to].join('\u0000')).slice(0, 16);
const words = (kind) => kind.replace(/_/g, ' ');
export function breakLabel(b) {
  const name = `${b.schema}${b.field ? `.${b.field}` : ''}`;
  if (b.kind === 'type_removed') return `${name} · type removed`;
  if (b.from && b.to) return `${name} · ${b.from} → ${b.to}`;
  if (b.from) return `${name} · removed (was ${b.from})`;
  if (b.to) return `${name} · ${words(b.kind)} (${b.to})`;
  return `${name} · ${words(b.kind)}`;
}

// `acks`: [{ breakId, by, byId, at, reason }] given on this PR. Block fails while any break has neither an
// acknowledgement nor a repo exception; Warn never fails. A break with nowhere to acknowledge it says so.
export function evaluate(report, { acks = [], mode = 'block', knownIssueKeys = report.issueKeys } = {}) {
  const ackOf = new Map(acks.map((a) => [a.breakId, a]));
  const breaks = report.breaks.map((b) => {
    const id = breakId(report.repo, b);
    const ack = ackOf.get(id);
    return { id, label: breakLabel(b), ...b, acknowledged: ack ? { by: ack.by, byId: ack.byId, at: ack.at, reason: ack.reason, sha: ack.sha, on: ack.issueKey } : b.inRepo ? { inRepo: true, reason: b.inRepo } : null };
  });
  const open = breaks.filter((b) => !b.acknowledged);
  const status = !open.length ? 'pass' : mode === 'warn' ? 'warn' : 'fail';
  const notOnSite = (report.issueKeys ?? []).filter((k) => !knownIssueKeys.includes(k));
  const nowhere = notOnSite.length
    ? `${notOnSite.join(', ')} ${notOnSite.length === 1 ? 'isn\'t an issue' : 'aren\'t issues'} on this site, so there is nowhere to acknowledge them`
    : 'no Jira issue key in the branch or commit names, so there is nowhere to acknowledge them';
  const message = !breaks.length ? 'No breaking contract changes.'
    : !open.length ? `${breaks.length} breaking change${breaks.length === 1 ? '' : 's'}, all acknowledged.`
    : `${open.length} breaking change${open.length === 1 ? '' : 's'} not acknowledged · ${knownIssueKeys.length ? `acknowledge on ${knownIssueKeys.join(', ')}` : nowhere}${mode === 'warn' ? ' · warn mode: not blocking' : ''}`;
  return { status, mode, issueKeys: knownIssueKeys, breaks, message };
}
