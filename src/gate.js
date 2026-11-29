// The gate, with no Forge in it: what CI sent, checked and named, and whether the PR may merge.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const MODES = ['block', 'warn'];
export const REPLAY_WINDOW_SECONDS = 300;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;
const SHA = /^[0-9a-f]{7,40}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const MAX_BREAKS = 200;
const MAX_AFFECTS = 50;
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

// Storage-safe ids: Forge keys can't hold "/" or "#", so a repo or a run is named by a short hash of it.
export const repoId = (repo) => sha256(`repo\u0000${repo}`).slice(0, 24);
export const runKeyOf = (r) => `${r.repo}#${r.pr ? `pr${r.pr}` : `branch:${r.branch}`}`; // one PR, one run: two PRs on an issue never overwrite each other
export const runId = (r) => sha256(`run\u0000${runKeyOf(r)}`).slice(0, 24);

// CI signs `timestamp.body` with its repo's secret; a request older than five minutes is refused as a replay.
export function verifySignature({ body, timestamp, signature, secret, now = Date.now() }) {
  if (!secret) return 'This repo has no CI secret. A Jira admin creates one in Dotto settings.';
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > REPLAY_WINDOW_SECONDS) return 'Timestamp missing or more than 5 minutes off.';
  const expected = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  const given = String(signature ?? '').replace(/^sha256=/, '');
  if (!/^[0-9a-f]{64}$/.test(given) || !timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'))) return 'Signature does not match this repo\'s CI secret.';
  return null;
}

// Only the fields the gate needs: names and types, never file paths or code.
export function parseReport(raw) {
  let r;
  try { r = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return { error: 'Body is not JSON.' }; }
  if (!r || typeof r !== 'object') return { error: 'Body is not a report.' };
  const repo = text(r.repo, 200);
  if (!REPO.test(repo)) return { error: 'repo must be owner/name.' };
  const sha = text(r.sha, 40).toLowerCase();
  if (!SHA.test(sha)) return { error: 'sha must be a commit hash.' };
  const issueKeys = [...new Set((Array.isArray(r.issueKeys) ? r.issueKeys : []).map((k) => text(k, 40).toUpperCase()).filter((k) => ISSUE_KEY.test(k)))].slice(0, 20);
  const breaks = (Array.isArray(r.breaks) ? r.breaks : []).slice(0, MAX_BREAKS).map((b) => ({
    schema: text(b?.schema, 120),
    field: text(b?.field, 200),
    kind: text(b?.kind, 60),
    from: text(b?.from, 200),
    to: text(b?.to, 200),
    affects: [...new Set((Array.isArray(b?.affects) ? b.affects : []).map((a) => text(a, 120)).filter(Boolean))].slice(0, MAX_AFFECTS),
    inRepo: text(b?.inRepo, 300) || null, // the reason from .dotto/exceptions.json at the PR's base
  })).filter((b) => b.schema && b.kind);
  const pr = Number.isInteger(r.pr) && r.pr > 0 ? r.pr : null;
  const branch = text(r.branch, 200);
  if (!pr && !branch) return { error: 'Send the PR number or the branch name.' };
  return { report: { repo, sha, pr, branch, issueKeys, breaks } };
}

// One break, named the same on every run of its PR: the same change keeps its acknowledgement, a different one asks again.
export const breakId = (repo, b) => sha256([repo, b.schema, b.field, b.kind, b.from, b.to].join('\u0000')).slice(0, 16);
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
    return { id, label: breakLabel(b), ...b, acknowledged: ack ? { by: ack.by, byId: ack.byId, at: ack.at, reason: ack.reason } : b.inRepo ? { inRepo: true, reason: b.inRepo } : null };
  });
  const open = breaks.filter((b) => !b.acknowledged);
  const status = !open.length ? 'pass' : mode === 'warn' ? 'warn' : 'fail';
  const where = knownIssueKeys.length ? knownIssueKeys.join(', ') : null;
  const message = !breaks.length ? 'No breaking contract changes.'
    : !open.length ? `${breaks.length} breaking change${breaks.length === 1 ? '' : 's'}, all acknowledged.`
    : `${open.length} breaking change${open.length === 1 ? '' : 's'} not acknowledged · ${where ? `acknowledge on ${where}` : 'no Jira issue key in the branch or commit names, so there is nowhere to acknowledge them'}${mode === 'warn' ? ' · warn mode: not blocking' : ''}`;
  return { status, mode, issueKeys: knownIssueKeys, breaks, message };
}
