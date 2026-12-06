// A fake Forge runtime: app storage, a Jira site with a few issues, and who is calling.
// A comment as a reader sees it: every text and mention, paragraphs joined by a new line.
const plainText = (node) => node.type === 'text' ? node.text : node.type === 'mention' ? node.attrs.text : (node.content ?? []).map(plainText).join(node.type === 'doc' ? '\n' : '');
export const state = { plain: {}, secrets: {}, issues: new Set(['KAN-13', 'KAN-14']), moved: {}, comments: [], me: { accountId: 'weijie', displayName: 'Wei Jie' }, canEdit: true, admin: true };
export function reset() {
  state.plain = {}; state.secrets = {}; state.issues = new Set(['KAN-13', 'KAN-14']); state.moved = {}; state.comments = [];
  state.me = { accountId: 'weijie', displayName: 'Wei Jie' }; state.canEdit = true; state.cannotEdit = []; state.busyIssues = []; state.refusedIssues = []; state.admin = true;
  state.users = {}; state.reports = []; state.accountUpdates = []; state.license = undefined;
}
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
export const kvs = {
  get: async (k) => clone(state.plain[k]),
  set: async (k, v, options) => {
    if (!/^[a-zA-Z0-9:._\s#-]+$/.test(k)) throw new Error(`invalid key ${k}`); // Forge's key rule: no "/"
    if (options?.keyPolicy === 'FAIL_IF_EXISTS' && state.plain[k] !== undefined) { const e = new Error('key exists'); e.code = 'KEY_ALREADY_EXISTS'; throw e; }
    state.plain[k] = clone(v);
  },
  query: () => {
    let prefix = '';
    const q = { where: (_f, cond) => { prefix = cond.prefix; return q; }, limit: () => q, cursor: () => q,
      getMany: async () => ({ results: Object.keys(state.plain).filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key, value: clone(state.plain[key]) })), nextCursor: undefined }) };
    return q;
  },
  delete: async (k) => { delete state.plain[k]; },
  getSecret: async (k) => clone(state.secrets[k]),
  setSecret: async (k, v) => { state.secrets[k] = clone(v); },
  deleteSecret: async (k) => { delete state.secrets[k]; },
};
export const WhereConditions = { beginsWith: (prefix) => ({ prefix }) };
// Jira's issue id stays the same when an issue moves: the id of NEW-1 moved from KAN-13 is KAN-13's.
const issueIdOf = (key) => `id-${Object.keys(state.moved).find((from) => state.moved[from] === key) ?? key}`;
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const notFound = { ok: false, status: 404, json: async () => ({}) };
function jira(path, init, as) {
  const comment = path.match(/^\/rest\/api\/3\/issue\/([^/?]+)\/comment$/);
  if (comment && init?.method === 'POST') { const { body } = JSON.parse(init.body); state.comments.push({ issueKey: comment[1], text: plainText(body), body, as }); return ok({}); }
  const userId = path.match(/^\/rest\/api\/3\/user\?accountId=(.+)$/)?.[1]; // users: accountId → current display name
  if (userId) return state.users[userId] ? ok({ accountId: userId, displayName: state.users[userId] }) : notFound;
  const issue = path.match(/^\/rest\/api\/3\/issue\/([^?/]+)/);
  if (issue && (state.busyIssues ?? []).includes(issue[1])) return { ok: false, status: 429, json: async () => ({}) }; // busyIssues: Jira rate-limits these
  if (issue && (state.refusedIssues ?? []).includes(issue[1])) return { ok: false, status: 403, json: async () => ({}) }; // refusedIssues: the app lost access
  if (issue) { const key = state.moved[issue[1]] ?? issue[1]; return state.issues.has(key) ? ok({ key, id: issueIdOf(key) }) : notFound; }
  if (path.startsWith('/rest/api/3/mypermissions')) return ok({ permissions: { EDIT_ISSUES: { havePermission: state.canEdit && !(state.cannotEdit ?? []).includes(new URLSearchParams(path.split('?')[1]).get('issueKey')) }, // cannotEdit: issues this viewer can't edit
     ADMINISTER: { havePermission: state.admin } } });
  if (path === '/rest/api/3/myself') return ok(state.me);
  return notFound;
}
const route = (strings, ...values) => strings.reduce((out, s, i) => out + s + (i < values.length ? encodeURIComponent(values[i]) : ''), '');
export const forgeApi = {
  default: { asApp: () => ({ requestJira: async (p, init) => jira(p, init, 'app') }), asUser: () => ({ requestJira: async (p, init) => jira(p, init, 'user') }) },
  route,
  // reports: every batch sent; accountUpdates: what Atlassian answers ({ accountId, status: 'closed' | 'updated' })
  privacy: { reportPersonalData: async (accounts) => { state.reports.push(accounts); return state.accountUpdates.filter((u) => accounts.some((a) => a.accountId === u.accountId)); } },
  getAppContext: () => ({ license: state.license }), // license: what Forge gives a web trigger's invocation (undefined off production)
  webTrigger: { getUrl: async (key) => `https://example.hello.atlassian-dev.net/x1/${key}` },
};
export class FakeResolver {
  constructor() { this.fns = {}; }
  define(name, fn) { this.fns[name] = fn; }
  getDefinitions() { const fns = this.fns; return (name, req) => fns[name](req); }
}
