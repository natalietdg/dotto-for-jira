// The CI half: Dotto's breaking changes for this PR, signed and sent to Jira; the reply decides the check.
// Reads drift.json and graph.json (from `dotto scan` and `dotto crawl`) and .dotto/exceptions.json if the repo has one.
import { createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const ISSUE_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const readJson = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

// Issue keys from the branch name and the PR's commit subjects only: never from code or descriptions.
export function issueKeysFrom(branch, subjects) {
  return [...new Set([branch, ...subjects].flatMap((s) => String(s ?? '').match(ISSUE_KEY) ?? []))];
}

// Everything downstream of a changed type, up to three hops, by name: "could affect", never "will break".
// Node ids are `file:Type`, field edges `file:Type:field`: only type-to-type edges are followed.
const isTypeId = (id) => String(id).split(':').length === 2;
export function dependentsOf(nodeId, edges, depth = 3) {
  const typeEdges = Object.values(edges).filter((e) => isTypeId(e.source) && isTypeId(e.target));
  const seen = new Set([nodeId]);
  let frontier = [nodeId];
  for (let d = 0; d < depth && frontier.length; d++) {
    frontier = [...new Set(typeEdges.filter((e) => frontier.includes(e.source)).map((e) => e.target))].filter((t) => !seen.has(t));
    frontier.forEach((t) => seen.add(t));
  }
  return [...seen].filter((id) => id !== nodeId).map((id) => id.split(':')[1]);
}

// Breaking changes only, as names and types; a change the repo already approved carries its reason.
export function breaksFrom(drift, graph, exceptions = []) {
  const approved = (b) => exceptions.find((x) => x.schema === b.schema && (!x.field || x.field === b.field));
  return (drift.diffs ?? []).filter((d) => d.breaking).flatMap((d) => (d.changes ?? []).filter((c) => c.breaking).map((c) => {
    const b = { schema: d.name, field: c.path ?? '', kind: c.type, from: String(c.oldValue ?? ''), to: String(c.newValue ?? ''), affects: dependentsOf(d.nodeId, graph.edges ?? {}) };
    const ok = approved(b);
    return ok ? { ...b, inRepo: ok.reason || 'listed in .dotto/exceptions.json' } : b;
  }));
}

export const signed = (body, secret, ts = Math.floor(Date.now() / 1000)) => ({ 'x-dotto-timestamp': String(ts), 'x-dotto-signature': `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}` });

async function main() {
  const { DOTTO_URL: url, DOTTO_SECRET: secret, DOTTO_BASE: base, GITHUB_REPOSITORY: repo, GITHUB_HEAD_REF: headRef, GITHUB_REF_NAME: refName, GITHUB_EVENT_PATH: eventPath } = process.env;
  if (!url || !secret) { console.log('::error::Set DOTTO_URL and DOTTO_SECRET from Jira → Apps → Dotto settings.'); process.exit(1); }
  const event = readJson(eventPath ?? '', {});
  const branch = headRef || refName || git('rev-parse', '--abbrev-ref', 'HEAD');
  const subjects = git('log', '--format=%s', `${base}..HEAD`).split('\n');
  const body = JSON.stringify({
    repo, sha: git('rev-parse', 'HEAD'), pr: event.pull_request?.number ?? null, branch,
    issueKeys: issueKeysFrom(branch, subjects),
    breaks: breaksFrom(readJson('drift.json', { diffs: [] }), readJson('graph.json', { edges: {} }), readJson('.dotto/exceptions.json', [])),
  });
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...signed(body, secret) }, body });
  const reply = await res.json().catch(() => ({ status: 'error', message: `Jira answered ${res.status}` }));
  for (const b of reply.breaks ?? []) console.log(`${b.acknowledged ? '✓' : '✗'} ${b.label}${b.affects?.length ? ` · could affect ${b.affects.join(', ')}` : ''}${b.acknowledged ? ` · ${b.acknowledged.inRepo ? 'approved in the repo' : `acknowledged by ${b.acknowledged.by}`}: ${b.acknowledged.reason}` : ''}`);
  console.log(`${reply.status === 'fail' || reply.status === 'error' ? '::error::' : reply.status === 'warn' ? '::warning::' : ''}Dotto · ${reply.message}`);
  process.exit(reply.status === 'fail' || reply.status === 'error' ? 1 : 0); // an error fails too: a check that can't ask Jira never passes
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
