# Dotto for Jira

A PR that breaks an API contract fails its GitHub check until someone acknowledges each break on the Jira issue it names. The issue keeps who acknowledged what, when and why.

- **CI:** `action/` runs Dotto (`dotto crawl`, `dotto scan`), keeps breaking changes only, signs them (HMAC-SHA256, 5-minute window) and posts them to the app's web trigger. Issue keys come from the branch name and commit subjects only.
- **Jira:** the issue panel lists each break (`OrderDto.price · number → number | null · could affect CheckoutRequest`) with Acknowledge and a one-line reason. An acknowledgement covers that named change only; a new break asks again.
- **Block or Warn:** a Jira admin picks in Dotto settings. Block fails the check until every break is acknowledged; Warn passes and lists them. A change listed in the repo's `.dotto/exceptions.json` counts as approved in the repo.
- **Sent to Jira:** field names, types, dependent type names, issue keys, repo, commit and PR number. Never file paths or code.

`npm run check` runs the panel typecheck, the unit tests (including the Action end to end against the real handler) and the panel build. `static/panel/dist/index.html?demo`, `?demo=admin` and `?demo=empty` show the panel with sample data.
