# Dotto for Jira · build plan

Codegeist 2026, Software track. Separate from Flora; no shared code at runtime.

## Decisions (AUDIT)
- Natalie: enter Dotto as a third entry (Claude had advised holding it).
- Natalie: a site setting, Block or Warn. Claude recommends Block as default (19 of 23 leads want the build to fail).
- Natalie: payload carries field names, types, issue keys and dependent type names; no file paths or code.
- Natalie: GitHub Actions only for v1.
- Cut: Jira refusing Done (no lead asked), confidence scores, Hedera/proof backends.

## Flow
1. GitHub Action runs `dotto scan --base <PR base>`, reads drift.json, keeps breaking changes only.
2. Issue keys from the branch name and commit subjects only.
3. Signed POST (HMAC-SHA256 over `timestamp.body`, 5-minute window) to the app's web trigger.
4. Web trigger checks the signature, keeps issue keys that exist, stores the latest report per issue and repo.
5. Reply: each break named, acknowledged or not. Block: check fails while any is unacknowledged. Warn: always passes, lists them.
6. Issue panel: each break as `OrderDto.price · number → string · could affect CheckoutService`, Acknowledge with a one-line reason.
7. Acknowledgement is per named break (same change keeps it; a new break asks again), append-only, who/when/why.
8. Repo exceptions file `.dotto/exceptions.json` counts as acknowledged "in the repo", shown as such.
9. Admin page: Block / Warn; create a CI secret (shown once) and the web trigger URL.
10. Re-runs always run and ask again (no skipped run can turn the required check green).

## Checks
- [ ] signature, replay window, schema validation unit tests
- [ ] evaluate(): block/warn, acks, exceptions, new break after ack
- [ ] action script against a fixture repo end to end (local web trigger stand-in)
- [ ] panel demo build + screenshots
- [ ] `forge register` / deploy: needs Natalie's yes (creates an app on her developer account)
