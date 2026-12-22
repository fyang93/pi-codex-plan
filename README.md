# pi-codex-plan

[English](README.md) · [中文](README.zh-CN.md)

A [pi](https://pi.dev) extension for the ChatGPT (Codex) plan pi is logged into:

- **Limits below the editor** — the 5-hour and weekly windows as bars, how much is used, when each resets, how
  many banked resets you have, and the next announced Codex reset.
- **`/codex reset`** — list the banked rate-limit resets and redeem one.

```
Codex │ 5h 2h30m ━━━━━━━━━━━━━━━━━━ 12% │ Week 3d4h ━━━━━━━━━━━━━━━━━ 59% │ 2 resets │ reset 12-20 02:00–08:00
```

The line follows your ChatGPT login, not the selected model, so it also shows under routers and other providers.
Bars show how much is used and turn amber over 50% and red over 75%.
The reset count turns amber if any available reset expires within 14 days, or red within 7 days (inclusive);
within 24 hours it uses the same animated four-color gradient as the fast-mode title.
The announced reset sits after the banked resets, in your local time (`reset card` when it is a reset-card grant
rather than a quota reset), animated with that gradient too, and is dropped first when the terminal gets too narrow. Only upcoming announcements
are shown: nothing is guessed from past intervals, and a failed calendar fetch silently keeps the last value.

Reset announcements come from [AIHOT](https://aihot.news/codex-reset)'s public Codex reset calendar, read
anonymously without an API key. AIHOT predicts the window from the original post and past resets, so it is not an
official OpenAI schedule; the actual reset still depends on your own Codex quota.

## Install

```bash
pi install git:github.com/norepfy/pi-codex-plan
```

Requires a ChatGPT login through **`openai-codex`**: run `/login` and select **OpenAI Codex (legacy)**
(the `openai-codex` provider). Without that login the line stays hidden.

Although newer pi versions recommend **OpenAI → Sign in with ChatGPT** for model calls, that login does not
replace `openai-codex` for this extension: its OAuth token is rejected by the quota and reset-credit query
endpoints used here. Keep the `openai-codex` login for quota queries and reset redemption; you can still use
`openai` or any other provider for model calls.

## Commands

| Command | What it does |
|---|---|
| `/codex` | Refresh limits and API benefit expiry; show the last imported balance |
| `/codex credits` | Import the linked organization’s USD Credit Grants table (not an API key) |
| `/codex fast` | Toggle priority processing globally (off by default); the setting is restored on startup. The Codex label animates in color when enabled. Supported OpenAI/Codex Responses models may consume more credits or incur higher API charges. |
| `/codex reset` | List banked resets (soonest to expire first) and redeem one |

**API credits**: ChatGPT supplies the subscription expiry, not the remaining balance. Run `/codex credits`,
verify the organization on [Credit Grants](https://platform.openai.com/settings/organization/billing/credit-grants),
then paste the English USD table from the `Received` header through the last row into the editor.
Only amounts, expiries, import time and a hash of the account, organization and period are saved in the import file.
**Not a live balance**: reimport after spending. `as of` marks the import time; `?` means no matching snapshot.

`Credits 13d7h ━━━━━━━━━━━━━ 3% $96.58/$100` shows **usage** like 5h and Week: $3.42 spent, $96.58 left of $100 issued. The bar uses the totals from unexpired grants. The label, countdown and bar use the same remaining-percent colors as Week. In the compact balance view, the expiry turns amber within seven days and red within one day. On narrow screens the issued amount disappears first, then the Credits bar.

`$150 ($100 in 1d22h)` is the compact view when only $100 of the $150 balance expires in one day and 22 hours. Date-only grants show a calendar date; grants without an expiry have no countdown. Use `/codex` for the import time, exact local expiry and partial amounts.
Other grants with date-only expiries stop counting at local midnight on that date. A different account, organization
or benefit period never inherits the snapshot.

The limits refresh every five minutes and after each turn (at most once a minute). All open pi sessions
share one snapshot (`codex-plan-usage.json` in the pi agent directory, guarded by a lock file), so running
many sessions sends no more requests than running one. `/codex` always queries the backend.

The AIHOT calendar is shared the same way (`codex-plan-aihot.json`) and read at most once every 10 minutes, with
`If-None-Match` so unchanged answers cost a 304 — opening many sessions does not multiply calendar requests.
A `429` pauses calendar polling for its `Retry-After` (an hour when the header is missing), and any other
failure backs off for 10 minutes.

Redeeming asks for confirmation with **Cancel as the default**, because it spends the reset for good.

## How it works

It reads the ChatGPT OAuth token from the **`openai-codex` entry** in pi's credential store
(`~/.pi/agent/auth.json`, or `$PI_CODING_AGENT_DIR/auth.json`), talks to `chatgpt.com`, and reads AIHOT's
public reset calendar anonymously:

| Endpoint | Used for |
|---|---|
| `GET /backend-api/wham/usage` | Rate-limit windows |
| `GET /backend-api/product-account-links/accounts/{id}` and its `/benefits/chatgpt_api_credits_promo` | Linked organization and API benefit expiry |
| `GET /backend-api/wham/rate-limit-reset-credits` | Banked resets |
| `POST /backend-api/wham/rate-limit-reset-credits/consume` | Redeem one reset |
| `GET https://aihot.news/api/v1/codex-resets/recent` | Next announced reset (no auth, gzip required, 10-minute cadence, ETag) |

These are private ChatGPT endpoints; OpenAI can change them at any time.

Banked resets expire 30 days after they are granted. `nothing_to_reset` means your quota is not limited right now
and no reset was spent. The bar style follows [pi-sub-bar](https://github.com/marckrenn/pi-sub-bar).
This project is not affiliated with OpenAI.

## License

MIT
