// The CI half: Dotto's breaking changes for this PR, signed and sent to Jira; the reply decides the check.
// Needs drift.json and graph.json written by this run's `dotto crawl` and `dotto scan`, and DOTTO_SCAN_EXIT from scan.
import { createHash, createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { withoutBranchType } from '../src/gate.js';

// Keys like KAN-13 or kan-13, between any non-alphanumerics: feature/kan-13-x, KAN-13_fix, MY_PROJ-7.
const ISSUE_KEY = /(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9_]*-\d+)(?=$|[^A-Za-z0-9])/g;
const NOT_KEYS = new Set(['UTF-8', 'UTF-16', 'SHA-1', 'SHA-256', 'SHA-512', 'ISO-8601', 'ES-2022']);
const readJson = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 }).trim(); // a codegen commit can list 25k files

// Issue keys from the branch name and the PR's commit subjects only: never from code or descriptions.
const keysIn = (s) => [...String(s ?? '').matchAll(ISSUE_KEY)].map((m) => m[1].toUpperCase());
// Agent branches like claude/issue-42-… name a GitHub issue, not a Jira one.
const keysInBranch = (branch) => keysIn(branch).filter((k) => !/^ISSUE-\d+$/.test(k));
export function issueKeysFrom(branch, subjects) {
  // A branch key is sent whole and without its type word: Jira keeps whichever exists (DOCS_PORTAL-12 is a real key).
  const fromBranch = keysInBranch(branch).flatMap((k) => [k, withoutBranchType(k)]);
  return [...new Set([...fromBranch, ...subjects.flatMap(keysIn)])].filter((k) => !NOT_KEYS.has(k));
}
// The stripped forms only the branch produced: Jira drops these when the whole key is real, never a key a commit subject names.
export function branchAlternatesFrom(branch, subjects) {
  const named = new Set([...keysInBranch(branch), ...subjects.flatMap(keysIn)]);
  return [...new Set(keysInBranch(branch).map(withoutBranchType))].filter((k) => !named.has(k));
}

// Only a 200 carrying a Dotto status is read as one: a gateway error, a crash or an empty reply becomes an error, which fails.
const DOTTO_FAILS = ['fail', 'error']; // Dotto's own refusal: its message is kept as it is
export const replyOf = (ok, status, answered) => ((ok && ['pass', 'warn', ...DOTTO_FAILS].includes(answered?.status)) || DOTTO_FAILS.includes(answered?.status)
  ? answered
  : { ...answered, status: 'error', message: `Jira answered ${status}${answered?.message ? `: ${answered.message}` : ' without a Dotto result'}` });

// Node ids are `file:Type`, field edges `file:Type:field`: only type-to-type edges are followed.
const isTypeId = (id) => String(id).split(':').length === 2;
// Everything downstream of a changed type, up to three hops, by name: "could affect", never "will break".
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

const asText = (v) => (v && typeof v === 'object' ? v.type ?? '' : String(v ?? ''));
// The changed type's file and name, hashed: tells apart same-named types without sending the path.
export const nodeHash = (nodeId) => createHash('sha256').update(String(nodeId ?? '')).digest('hex').slice(0, 16);
// An exceptions entry approves one exact change: schema, field, kind and new type must match; `from` narrows it if given.
const approves = (x, b) => x && x.schema === b.schema && (x.field ?? '') === b.field && Boolean(x.kind) && x.kind === b.kind
  && (x.to ?? '') === b.to && (x.from === undefined || x.from === b.from);
// Breaking changes only, as names and types. A removed type is one break. `exceptions` come from the PR's base,
// so a PR can't approve its own break.
// `agentFiles` (from agentsByFile) adds the agents named by trailered commits that changed the type's file.
export function breaksFrom(drift, graph, exceptions = [], agentFiles = new Map()) {
  const withRepoOk = (b) => { const ok = exceptions.find((x) => approves(x, b)); return ok ? { ...b, inRepo: String(ok.reason ?? '').trim() || 'listed in .dotto/exceptions.json' } : b; };
  return (drift.diffs ?? []).filter((d) => d.breaking).flatMap((d) => {
    const affects = dependentsOf(d.nodeId, graph.edges ?? {});
    const node = nodeHash(d.nodeId);
    const declared = agentFiles.get(asNodePath(String(d.nodeId).split(':')[0])); // node ids are `file:Type`; the path itself is never sent
    const named = declared ? { agents: declared.agents, agentCommit: declared.commit } : {};
    if (d.changeType === 'removed' || !(d.changes ?? []).length) return [withRepoOk({ schema: d.name, field: '', kind: 'type_removed', from: d.name, to: '', node, affects, ...named })];
    return d.changes.filter((c) => c.breaking).map((c) => withRepoOk({ schema: d.name, field: c.path ?? '', kind: c.type, from: asText(c.oldValue), to: asText(c.newValue), node, affects, ...named }));
  });
}

// The scanner reads its include list from .dotto/config.json in the checkout: the base branch's copy, or none, never the PR's.
const CONFIG = '.dotto/config.json';
export function useBaseConfig(base) {
  if (git('ls-tree', '--name-only', base, '--', CONFIG)) { mkdirSync('.dotto', { recursive: true }); writeFileSync(CONFIG, git('show', `${base}:${CONFIG}`)); }
  else rmSync(CONFIG, { force: true });
}

// .dotto/exceptions.json as it is at the base: none is fine, an unreadable one is warned about and counts as none.
export function exceptionsAt(base) {
  const path = '.dotto/exceptions.json';
  if (!git('ls-tree', '--name-only', base, '--', path)) return [];
  let list;
  try { list = JSON.parse(git('show', `${base}:${path}`)); } catch { console.log(`::warning::Dotto · ${path} at ${base.slice(0, 12)} is not valid JSON, so no exceptions apply.`); return []; }
  if (!Array.isArray(list)) { console.log(`::warning::Dotto · ${path} at ${base.slice(0, 12)} is not a list, so no exceptions apply.`); return []; }
  return list;
}

// A merge queue run checks ref gh-readonly-queue/<base>/pr-<number>-<sha>: the PR it belongs to, so its acknowledgements count.
const QUEUE_REF = /^gh-readonly-queue\/.+\/pr-(\d+)-[0-9a-f]+$/;
export function prOfRun(event, refName) {
  if (event.pull_request?.number) return event.pull_request.number;
  const queued = event.merge_group ? QUEUE_REF.exec(refName ?? '') : null;
  return queued ? Number(queued[1]) : null;
}

export const signed = (body, secret, ts = Math.floor(Date.now() / 1000)) => ({ 'x-dotto-timestamp': String(ts), 'x-dotto-signature': `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}` });
const ANNOTATION = 'title=Dotto contract check'; // GitHub shows this title on the checks page
const fail = (message) => { console.log(`::error ${ANNOTATION}::Dotto · ${message}`); process.exit(1); };

// Agent names a commit declares in its trailer block. Self-reported: a commit without one says nothing either way.
const TRAILER = /^(co-authored-by|assisted-by|generated-by|made-with):[ \t]*(.+)$/gim; // Cursor writes "Made-with: Cursor"
// The exact addresses and GitHub bot logins coding agents sign with. A person at a vendor, or a person whose login is
// "jules", is not an agent.
const AGENT_ADDRESSES = { 'noreply@anthropic.com': 'Claude', 'copilot@github.com': 'Copilot', 'cursoragent@cursor.com': 'Cursor', 'noreply@openai.com': 'Codex', 'noreply@aider.chat': 'Aider', 'aider@aider.chat': 'Aider' };
const AGENT_LOGINS = { copilot: 'Copilot', 'devin-ai-integration[bot]': 'Devin', 'google-labs-jules[bot]': 'Jules', 'gemini-code-assist[bot]': 'Gemini' }; // GitHub reserves the Copilot login for its bot
const GITHUB_NOREPLY = /^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/i;
const AGENT_NAMES = new Map([...Object.values(AGENT_ADDRESSES), ...Object.values(AGENT_LOGINS)].map((n) => [n.toLowerCase(), n]));
const BIDI = /[‎‏‪-‮⁦-⁩]/g; // a right-to-left override could make one name read as another
// A co-author counts as an agent by its address, never its name alone: "Claude Smith <claude.smith@acme.com>" is a person.
export function agentCoAuthor(email) {
  const address = email.toLowerCase();
  return AGENT_ADDRESSES[address] ?? AGENT_LOGINS[GITHUB_NOREPLY.exec(address)?.[1] ?? ''] ?? null;
}
// `message` is a whole commit message: only its last paragraph counts, where git and GitHub put trailers, so a body line that looks like one is not counted.
export function agentsInMessage(message) {
  const paragraphs = String(message ?? '').replace(/\r\n?/g, '\n').trim().split(/\n[ \t]*\n/);
  if (paragraphs.length < 2) return []; // a subject line alone has no trailers
  const lastParagraph = paragraphs.at(-1);
  return [...new Set([...lastParagraph.matchAll(TRAILER)].flatMap(([, kind, value]) => {
    const email = (/<([^>]*)>/.exec(value)?.[1] ?? '').trim();
    const name = value.replace(/<[^>]*>/g, '').replace(BIDI, '').trim().slice(0, 60);
    if (!name) return [];
    // With an address, by the address alone; Assisted-by, Generated-by and Made-with without one count only as a known agent's name.
    const agent = email ? agentCoAuthor(email) : kind.toLowerCase() === 'co-authored-by' ? null : AGENT_NAMES.get(name.toLowerCase());
    return agent ? [agent] : [];
  }))];
}

// The scanner writes node ids with any other character as "_" (packages/@acme → packages/_acme), so paths are compared that way.
const asNodePath = (path) => path.replace(/[^a-zA-Z0-9:/_.-]/g, '_');
// Each file the PR's trailered commits changed → the agents they name and the latest such commit.
export function agentsByFile(base) {
  const byFile = new Map();
  for (const sha of git('rev-list', '--reverse', `${base}..HEAD`).split('\n').filter(Boolean)) {
    // An agent can also be the commit's author (Copilot's coding agent, Jules, Devin), with the person as co-author.
    const author = agentCoAuthor(git('show', '-s', '--format=%ae', sha));
    const agents = [...new Set([...(author ? [author] : []), ...agentsInMessage(git('show', '-s', '--format=%B', sha))])];
    if (!agents.length) continue;
    const files = git('-c', 'core.quotePath=false', 'diff-tree', '--no-commit-id', '--name-only', '-r', '-z', sha).split('\0').filter(Boolean);
    for (const file of files.map(asNodePath)) {
      const seen = byFile.get(file) ?? { agents: [], commit: '' };
      byFile.set(file, { agents: [...new Set([...seen.agents, ...agents])], commit: sha.slice(0, 7) });
    }
  }
  return byFile;
}
// Agent names are a label, never part of the check: if git can't read them, the check still runs and says so.
function agentsByFileOrNone(base) {
  try { return agentsByFile(base); } catch (e) { console.log(`::warning::Dotto · couldn't read commit trailers (${e.code ?? e.message}), so no agent names were sent.`); return null; }
}

// The contract files the scanner read, from graph.json's nodes (ids start `file:`); null when graph.json has no node list.
export function contractFilesIn(graph) {
  if (!graph.nodes || typeof graph.nodes !== 'object') return null;
  return [...new Set(Object.entries(graph.nodes).map(([id, n]) => n?.filePath ?? id.split(':')[0]))].sort();
}
const listed = (items, max = 5) => `${items.slice(0, max).join(', ')}${items.length > max ? ` (+${items.length - max} more)` : ''}`;

// A Markdown table for the check's summary page: what broke, what it could affect, and where to acknowledge.
export function jobSummary(reply) {
  const cell = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|'); // `number | null` keeps its bar, escaped for the table
  const rows = (reply.breaks ?? []).map((b) => `| \`${cell(b.label)}\` | ${cell(b.affects?.join(', ')) || '·'} | ${b.acknowledged ? (b.acknowledged.inRepo ? 'approved in the repo' : `acknowledged by ${cell(b.acknowledged.by)}`) : 'open'} |`);
  const links = Object.entries(reply.issueLinks ?? {}).map(([k, url]) => `[${k}](${url})`);
  return [`### Dotto · ${cell(reply.message)}`, '', ...(rows.length ? ['| Change | Could affect | Status |', '| --- | --- | --- |', ...rows, ''] : []),
    ...(links.length && rows.some((r) => r.endsWith('| open |')) ? [`Acknowledge on ${links.join(', ')}`] : [])].join('\n');
}

// Run by run.mjs, which always calls it: no check on how node was started (spaces, symlinks, Windows paths).
export async function main() {
  const env = process.env;
  const event = readJson(env.GITHUB_EVENT_PATH || '', {});
  const fork = Boolean(event.pull_request?.head?.repo?.fork);
  if (!env.DOTTO_URL || !env.DOTTO_SECRET) {
    // Fails rather than passes: a required check that checked nothing must not show green.
    if (fork) fail('not checked: GitHub gives no secrets to pull requests from forks. A maintainer pushes the branch to this repo and opens the PR from there to check it.');
    if (env.GITHUB_ACTOR === 'dependabot[bot]') fail('not checked: GitHub gives Dependabot pull requests no Actions secrets. Add DOTTO_URL and DOTTO_SECRET as Dependabot secrets.');
    fail('Set DOTTO_URL and DOTTO_SECRET from Jira Settings → Apps → Dotto settings. In GitHub: repo Settings → Secrets and variables → Actions → New repository secret.');
  }
  const base = env.DOTTO_BASE;
  if (!base || /^0+$/.test(base)) fail('No base commit to compare against. Run on pull_request or merge_group, or pass `base`.');
  if (env.DOTTO_SCAN_EXIT === '2') fail('dotto scan failed (see its output above), so nothing was checked.');
  const head = git('rev-parse', 'HEAD');
  const drift = readJson('drift.json', null);
  if (!drift || drift.headCommit !== head) fail('dotto scan wrote no result for this commit, so nothing was checked.'); // a crashed or stale scan never passes
  let subjects;
  try { subjects = git('log', '--format=%s', `${base}..HEAD`).split('\n'); } catch { fail(`Base ${base.slice(0, 12)} is not in this clone. Use actions/checkout with fetch-depth: 0.`); }
  const exceptions = exceptionsAt(base);
  const branch = env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || git('rev-parse', '--abbrev-ref', 'HEAD');
  const pr = prOfRun(event, env.GITHUB_REF_NAME);
  const agentFiles = agentsByFileOrNone(base);
  const graph = readJson('graph.json', { edges: {} });
  const breaks = breaksFrom(drift, graph, exceptions, agentFiles ?? new Map());
  const contractFiles = contractFilesIn(graph);
  const branchForKeys = event.merge_group ? '' : branch; // a queue ref's "pr-42" is not an issue key
  const body = JSON.stringify({
    repo: env.GITHUB_REPOSITORY, sha: event.pull_request?.head?.sha ?? head, committedAt: git('show', '-s', '--format=%cI', 'HEAD'), pr, branch,
    runOrder: Number(env.GITHUB_RUN_ID) || undefined, // a new push gets a higher id, a re-run keeps its own
    queue: Boolean(event.merge_group), // a queue run checks against the PR's record and never changes it
    trailersRead: agentFiles !== null, // lets Jira say "none declared" only when the trailers were actually read
    issueKeys: issueKeysFrom(branchForKeys, subjects),
    branchAlternates: branchAlternatesFrom(branchForKeys, subjects),
    contractFiles: contractFiles?.length, // 0 tells Jira nothing was scanned, so an empty scan never reads as "no breaking changes"
    total: breaks.length, // Jira refuses a report it would have to cut, rather than pass on part of it
    breaks,
  });
  const res = await fetch(env.DOTTO_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', ...signed(body, env.DOTTO_SECRET) }, body, signal: AbortSignal.timeout(60000) })
    .catch((e) => fail(`Jira didn't answer (${e.cause?.code ?? e.name}), so nothing was checked. Re-run the check.`));
  const reply = replyOf(res.ok, res.status, await res.json().catch(() => ({})));
  const line = (v) => String(v ?? '').replace(/[\r\n]+/g, ' '); // stored text (labels, older reasons) is printed on one line, so it can't start a workflow command
  const failed = reply.status === 'fail' || reply.status === 'error';
  const links = Object.values(reply.issueLinks ?? {});
  console.log(`${failed ? `::error ${ANNOTATION}::` : reply.status === 'warn' ? `::warning ${ANNOTATION}::` : ''}Dotto · ${line(reply.message)}${links.length && reply.status !== 'pass' ? ` → ${links.join(' ')}` : ''}`);
  if (contractFiles) console.log(`Scanned ${contractFiles.length} contract file${contractFiles.length === 1 ? '' : 's'}, using .dotto/config.json from the base branch or the scanner's defaults${contractFiles.length ? `: ${listed(contractFiles)}` : ''}`);
  for (const b of reply.breaks ?? []) console.log(line(`${b.acknowledged ? '✓' : '✗'} ${b.label}${b.affects?.length ? ` · could affect ${b.affects.join(', ')}` : ''}${b.agents?.length ? ` · commit trailers name: ${b.agents.join(', ')} (${b.agentCommit})` : ''}${b.acknowledged ? ` · ${b.acknowledged.inRepo ? 'approved in the repo' : `acknowledged by ${b.acknowledged.by}`}: ${b.acknowledged.reason}` : ''}`));
  const open = (reply.breaks ?? []).filter((b) => !b.acknowledged);
  if (open.length) console.log(`::group::Planned change? Approve it in the repo instead\nAdd to .dotto/exceptions.json on the base branch:\n${JSON.stringify(open.map((b) => ({ schema: b.schema, field: b.field, kind: b.kind, to: b.to, reason: '…' })), null, 2)}\n::endgroup::`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${jobSummary(reply)}\n`);
  process.exit(failed ? 1 : 0); // an error fails too: a check that can't ask Jira never passes
}
