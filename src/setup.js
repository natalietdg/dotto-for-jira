// Shared by the server and the settings page: how a repo is named, and the workflow a repo adds.

const OWNER_SLASH_NAME = /^[\w.-]+\/[\w.-]+$/;
// "https://github.com/Acme/Payments.git" or "acme/payments" → "acme/payments"; '' when it isn't a repo. GitHub names ignore case.
export function normalRepo(input) {
  const repo = String(input ?? '').trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '').toLowerCase();
  return OWNER_SLASH_NAME.test(repo) ? repo : '';
}

// Pull requests and the merge queue only: a push run has no PR, so it would never see the PR's acknowledgements.
export const WORKFLOW = `on:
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
          url: \${{ secrets.DOTTO_URL }}
          secret: \${{ secrets.DOTTO_SECRET }}`;

// One entry approves one exact change: schema, field, kind and the new type must all match; "from" narrows it further.
export const EXCEPTION_EXAMPLE = `[{ "schema": "OrderDto", "field": "price", "kind": "field_type_changed",
   "from": "number", "to": "number | null", "reason": "Clients handle null since 2.3" }]`;
