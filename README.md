# setup-humanless

**GitHub Action for [Humanless](https://usehumanless.com/?utm_source=gh-setup-humanless&utm_medium=readme): checks your API key, exports `HUMANLESS_API_KEY` to later steps, optionally creates test inboxes, and when the job ends deletes every inbox the job created, even if the tests crashed or the run was cancelled.**

Humanless gives E2E tests and AI agents disposable email inboxes that return the parsed OTP code or magic link, plus TOTP codes for authenticator 2FA.

> For your own apps, or apps you have permission to test. Never use Humanless to bypass verification on third-party services or to create accounts in bulk.

## Usage

```yaml
- uses: usehumanless/setup-humanless@v1
  with:
    api-key: ${{ secrets.HUMANLESS_API_KEY }}
```

Add the key as a repository secret named `HUMANLESS_API_KEY` (create one at https://app.usehumanless.com/?utm_source=gh-setup-humanless&utm_medium=readme). The step fails early with a clear message if the key is missing, invalid or revoked, instead of failing inside your tests.

## Playwright CI example

```yaml
name: E2E
on: [push, pull_request]

jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: npm
      - run: npm ci
      - run: npx playwright install --with-deps chromium

      - uses: usehumanless/setup-humanless@v1
        with:
          api-key: ${{ secrets.HUMANLESS_API_KEY }}

      - run: npx playwright test
```

```ts
// tests/signup.spec.ts
import { test, expect } from "@usehumanless/playwright";

test("signup", async ({ page, inbox }) => {
  await page.goto("/signup");
  await page.fill("#email", inbox.email);
  await page.click("text=Send code");
  await page.fill("#code", await inbox.code());
  await expect(page.getByText("Welcome")).toBeVisible();
});
```

The [`@usehumanless/playwright`](https://www.npmjs.com/package/@usehumanless/playwright) fixture deletes each inbox after its test. The action is the backstop: the fixture also writes every inbox id to `$HUMANLESS_CLEANUP_FILE`, and the action's post step deletes all of them when the job ends, including inboxes from a test the runner killed mid-way. The Cypress plugin [`cypress-humanless`](https://www.npmjs.com/package/cypress-humanless) does the same.

## Inboxes for non-JS steps

Need an inbox in a shell step, or in a test suite in another language? Let the action create them:

```yaml
- uses: usehumanless/setup-humanless@v1
  id: humanless
  with:
    api-key: ${{ secrets.HUMANLESS_API_KEY }}
    create-identities: 2
    channels: email,totp

- run: pytest tests/e2e
  env:
    SIGNUP_EMAIL: ${{ steps.humanless.outputs.email }}
    HUMANLESS_IDENTITIES: ${{ steps.humanless.outputs.identities }}
```

Both are deleted in the post step. Read codes with the API, the [Python SDK](https://pypi.org/project/humanless/) or `npx humanless wait <id>`.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `api-key` | `$HUMANLESS_API_KEY` | Humanless API key. Pass it from a secret; it is masked in logs. |
| `base-url` | `https://api.usehumanless.com` | API origin (exported as `HUMANLESS_BASE_URL` when changed). |
| `validate` | `true` | Check the key against the API first. A key without the `read` permission passes with a warning. |
| `create-identities` | `0` | Number of identities to create now (0-20). |
| `channels` | `email` | Channels for created identities: `email`, `totp` or `email,totp`. |
| `ttl-seconds` | server default (3600) | Lifetime of created identities, 1-86400. |
| `cleanup` | `recorded` | What the post step deletes, see below. |

## Outputs and environment

| Name | Description |
| --- | --- |
| `identities` (output) | JSON array of created identities: `[{ "id", "email", "totp_secret", "channels", "expires_at" }]`. TOTP secrets are masked in logs. |
| `email` (output) | Email of the first created identity. |
| `cleanup-file` (output) | Path of the cleanup file. |
| `HUMANLESS_API_KEY` (env) | The key, for every later step. |
| `HUMANLESS_CLEANUP_FILE` (env) | Append an identity id per line to have the post step delete it. |

## Cleanup

The Humanless API has no labels or metadata on identities, so the action tracks what to delete in a per-job state file in `$RUNNER_TEMP` (named after the run id, attempt and job), exported as `HUMANLESS_CLEANUP_FILE`. The post step always runs (`post-if: always()`) and never fails the job; problems show up as warnings.

- `cleanup: recorded` (default): deletes the identities the action created and every id in `$HUMANLESS_CLEANUP_FILE`. The Playwright fixture and the Cypress plugin write there automatically. With your own SDK code, append ids yourself: `echo "$ID" >> "$HUMANLESS_CLEANUP_FILE"`.
- `cleanup: job`: also deletes every active identity the key created after the action started. Only use it when no other job uses the same key at the same time, because it cannot tell their identities apart.
- `cleanup: none`: leaves everything. Identities still expire after their TTL.

Email and TOTP work today; SMS is not available yet.

## Develop

```bash
npm ci
npm run check   # typecheck, unit tests (mocked API), rebuild dist/ with ncc, fail if dist/ is stale
```

`dist/` is committed because GitHub runs it directly. Rebuild with `npm run build` after changing `src/`.

License: MIT
