// A fake Forge runtime: app storage, a Jira site with a few issues, and who is calling.
export const state = { plain: {}, secrets: {}, issues: new Set(['KAN-13', 'KAN-14']), me: { accountId: 'weijie', displayName: 'Wei Jie' }, canEdit: true, admin: true };
export function reset() {
  state.plain = {}; state.secrets = {}; state.issues = new Set(['KAN-13', 'KAN-14']);
  state.me = { accountId: 'weijie', displayName: 'Wei Jie' }; state.canEdit = true; state.admin = true;
}
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
export const kvs = {
  get: async (k) => clone(state.plain[k]),
  set: async (k, v) => { state.plain[k] = clone(v); },
  delete: async (k) => { delete state.plain[k]; },
  getSecret: async (k) => clone(state.secrets[k]),
  setSecret: async (k, v) => { state.secrets[k] = clone(v); },
};
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const notFound = { ok: false, status: 404, json: async () => ({}) };
function jira(path) {
  const issue = path.match(/^\/rest\/api\/3\/issue\/([^?]+)/);
  if (issue) return state.issues.has(issue[1]) ? ok({ key: issue[1] }) : notFound;
  if (path.startsWith('/rest/api/3/mypermissions')) return ok({ permissions: { EDIT_ISSUES: { havePermission: state.canEdit }, ADMINISTER: { havePermission: state.admin } } });
  if (path === '/rest/api/3/myself') return ok(state.me);
  return notFound;
}
const route = (strings, ...values) => strings.reduce((out, s, i) => out + s + (i < values.length ? encodeURIComponent(values[i]) : ''), '');
export const forgeApi = {
  default: { asApp: () => ({ requestJira: async (p) => jira(p) }), asUser: () => ({ requestJira: async (p) => jira(p) }) },
  route,
  webTrigger: { getUrl: async (key) => `https://example.hello.atlassian-dev.net/x1/${key}` },
};
export class FakeResolver {
  constructor() { this.fns = {}; }
  define(name, fn) { this.fns[name] = fn; }
  getDefinitions() { const fns = this.fns; return (name, req) => fns[name](req); }
}
