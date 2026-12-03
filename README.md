# Dotto for Jira

A PR that breaks an API contract fails its GitHub check until someone acknowledges each break on the Jira issue it names. The issue keeps who acknowledged what, when and why.

- **CI:** `action/` runs Dotto (`dotto crawl`, `dotto scan`, pinned inside the Action), keeps breaking changes only, signs them (HMAC-SHA256, 5-minute window) and posts them to the app's web trigger. Issue keys come from the branch name and commit subjects only. The log names how many contract files were scanned, and a scan that matched none fails in Block instead of reading as "no breaking changes".
- **Jira:** the issue panel lists each break (`OrderDto.price · number → number | null · could affect CheckoutRequest`) with Acknowledge and a one-line reason. An acknowledgement covers that named change only; a new break asks again.
- **Agents named in commits:** when a commit that changed a break's type file was authored by a coding agent, or has a `Co-Authored-By`, `Assisted-by`, `Generated-by` or `Made-with` trailer from one (Claude, Copilot, Cursor…), the break shows `Commit trailers name Claude · a1b2c3d · self-reported`. A trailer with an address counts only by the exact address or GitHub bot account the agent signs with (like `noreply@anthropic.com` or the `Copilot` login); one without an address counts only when it is a known agent's name (`Made-with: Cursor`), so `Generated-by: protoc 25.1` is not an agent. It is self-reported: no trailer means nothing was declared, not that a person wrote it. It never changes the check.
- **Block or Warn:** a Jira admin picks in Dotto settings. Block fails the check until every break is acknowledged; Warn passes and lists them.
- **Sent to Jira:** field names, type text (like `number | null`), dependent type names, issue keys, the branch name, repo, commit, commit time, PR number and workflow run number, whether it is a merge queue run, agent names from commit trailers (Co-Authored-By, Assisted-by, Generated-by, Made-with) and the commit author when it is an agent, the number of contract files scanned, and a hash of each changed type's file and name. Never file paths or code.

## Install

Install Dotto for Jira on your site from its install link (a Jira admin approves it).

## Connect a repo

1. In Jira, open **Settings (gear) → Apps**, then **Dotto settings** in the left sidebar. Copy the URL, and make this repo's secret. In GitHub, open the repo's **Settings → Secrets and variables → Actions** and add them as `DOTTO_URL` and `DOTTO_SECRET`.
2. Add `.github/workflows/dotto.yml`:

```yaml
on:
  pull_request:
  merge_group:
jobs:
  dotto:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: natalietdg/dotto-for-jira/action@v1
        with:
          url: ${{ secrets.DOTTO_URL }}
          secret: ${{ secrets.DOTTO_SECRET }}
```

3. Show the panel on every issue: open any issue, click the Dotto icon under the title, then **⋯ → Show for all work items**.
4. Open a test PR from a branch named like `KAN-1-dotto-test`. Expect a red `dotto` check: GitHub only lists a check under required checks after it has run once.
5. Make `dotto` a **required status check** (branch protection or a ruleset). Block only blocks a merge once the check is required.
6. A PR can edit its own workflow, and so turn the check off. Protect `.github/` and `.dotto/` with a `CODEOWNERS` entry and required code-owner review, or run Dotto as an organization required workflow.

There is no `push:` trigger on purpose: a push run has no PR, so it never sees the PR's acknowledgements and would turn main red after an acknowledged merge. Pull requests from forks, and Dependabot PRs without Dependabot secrets, fail with a note saying why: GitHub gives them no secrets, and a required check must not pass unchecked. This holds in Warn mode too, because without secrets the check can't read the mode. To check a fork PR, a maintainer pushes its branch to this repo and opens the PR from there. For Dependabot PRs, add the two secrets as Dependabot secrets.

Each PR is its own record: a new PR from the same branch, or a closed PR reopened as a new one, asks for its breaks to be acknowledged again.

## Which files are scanned

By default the scanner reads files named like `*.dto.ts`, `*Dto.ts`, `*.schema.ts`, `*Schema.ts`, `*.interface.ts`, `*Interface.ts`, `*.model.ts`, `*.entity.ts`, `*.types.ts`, `types.ts`, `*.openapi.{json,yaml,yml}`, `*.swagger.{json,yaml,yml}` and `openapi.{json,yaml,yml}`. For anything else, list globs in `.dotto/config.json` on the base branch, like `{ "include": ["src/api/**/*.ts", "swagger.json"] }`. The Action always uses the base branch's copy (or the defaults when it has none), so a PR can't narrow what is scanned.

## Approve a planned change in the repo

`.dotto/exceptions.json` on the base branch lists changes that count as approved. A PR's own copy never counts, so a PR can't approve its own break. Each entry matches one exact change: `schema`, `field` (empty for a whole type), `kind` and `to` must all match; `from` is optional.

```json
[{ "schema": "OrderDto", "field": "price", "kind": "field_type_changed",
   "from": "number", "to": "number | null", "reason": "Clients handle null since 2.3" }]
```

## Tests

`npm run check` runs the panel typecheck, the unit tests and the panel build. The unit tests include the Action's `post.mjs` run as a real process in a throwaway git repo, posting to the real web trigger handler on a fake Forge runtime with sample Dotto output. They don't run GitHub Actions, the Dotto scanner or a live Jira site. `static/panel/dist/index.html?demo`, `?demo=admin` and `?demo=empty` show the panel with sample data.
