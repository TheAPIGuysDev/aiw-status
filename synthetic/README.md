# Boot check

`boot-check-registration.yml` opens the registration site in a real browser and
passes only when the home page drew and the API answered the page's request for
sessions. An uptime check cannot see an app that answers 200 and then fails to
start. This is not part of Upptime and does not appear on the status page.

- It also fails when the API or its database is down.
- An empty list of sessions passes, because that is normal between seasons.
- It blocks the page's visit tracking, so these runs are not counted as
  marketing traffic.
- It is scheduled four times an hour, but GitHub often starts runs late or skips
  some, so allow for gaps of 40 minutes or more.

## This repository is public

Anyone can read the code, the Actions logs and the run history. The script
prints fixed messages only. Text from a page or from Playwright is never
printed, so do not add a `console.log` of an error message. No screenshots,
traces or other artifacts are uploaded.

## Settings

| Name | Kind | Used for |
|---|---|---|
| `HEALTHCHECK_TOKEN` | secret | gets the check past Cloudflare's bot challenge on the API host; also used by the Upptime API monitors |
| `SLACK_WEBHOOK_URL` | secret | where alerts are posted |
| `SENTRY_HEARTBEAT_URL` | variable | the Sentry cron monitor's check-in address |

To change the token, set the new value in the Cloudflare rule and in the secret
together. Until both match, the API monitors and this check report failures.

## Alerts

- `boot-check-notify.yml` posts the first failure, then a reminder every six
  hours while it stays red. A Slack post that is rejected fails that run.
- `announce-recovery.sh` posts once when the check passes again.
- `heartbeat.yml` reports an error to Sentry when the check has not finished a
  scheduled run for two hours, or when the notifier is disabled or missing. That
  monitor is shared with Upptime, so its run log says which one tripped.
- The notifier finds the check by its `name:`. Rename both together, or failures
  stop being posted.

## Finding out why it failed

"HTTP 403" or "never answered" on the data request usually means the token and
the Cloudflare rule no longer match. For the page's own error text, run it on
your own machine:

```
cd synthetic
npm install
npx playwright install chromium
BOOT_URL_REGISTRATION=https://register.aiwcamp.com/ HEALTHCHECK_TOKEN='<token>' \
  node boot-check.mjs --group registration --verbose
```

`--verbose` is refused inside GitHub Actions.

## Keeping Playwright current

`package.json` pins one exact version, and Dependabot proposes newer ones.
Nothing tests that pull request: the first scheduled run after the merge is the
test. If the check fails right after a bump, revert it.
