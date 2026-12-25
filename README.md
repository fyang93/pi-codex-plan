<p align="center">
  <a href="https://github.com/norepfy/pi-buff"><img src="assets/pi-codex.svg" width="96" height="96" alt="pi-codex"></a>
</p>

<h1 align="center">pi-codex</h1>

<p align="center">
  <a href="README.zh.md">简体中文</a> · <a href="https://github.com/norepfy/pi-buff">pi-buff</a>
</p>

Track your ChatGPT (Codex) limits, banked resets, API credits, and upcoming announced resets right below [pi](https://pi.dev)'s editor—even when calling other providers.

```text
Codex │ 5h 2h30m ━━━━━━━━━━┃━━━━━━━ 12% │ Week 3d4h ━━━━━━━━━┃━━━━━━━ 59% │ 2 resets │ reset 12-20 02:00–08:00
```

## Install

```bash
pi install npm:pi-buff-codex
```

Or from Git: `pi install git:github.com/norepfy/pi-codex`. Use one source (`pibuff` uses Git); before switching, run `pi remove <old-source>` in its original scope.

Requires a ChatGPT login via **`openai-codex`**: run `/login` and choose **OpenAI Codex (legacy)**. Without it, the status line stays hidden.

> Newer pi versions recommend **OpenAI → Sign in with ChatGPT** for model calls, but its OAuth token is rejected by the quota and reset-credit endpoints used here. Keep `openai-codex` logged in for this extension; you can still call models through `openai` or any other provider.

## Commands

| Command | Action |
|---|---|
| `/codex` | Force-refresh limits, API benefit expiry, and linked balance (when enabled) |
| `/codex credits` | View balance, manage Chrome connection, cancel a check, or import a table |
| `/codex fast` | Toggle priority processing globally (off by default; restored on startup) |
| `/codex reset` | List banked resets (soonest to expire first) and redeem one |

**Before redeeming or enabling fast mode:**
- **Redeeming** asks for confirmation with **Cancel as the default** because it spends the reset permanently. It restores quota immediately without delaying the original weekly reset time (`Week` countdown reflects this). `nothing_to_reset` means your quota is not limited and nothing was spent. Banked resets expire 30 days after grant.
- **Fast mode** animates the `Codex` label. On supported OpenAI/Codex Responses models it may consume more credits or incur higher API charges.

## API credits (optional)

Automatic balance checks require [pi-browse](https://github.com/norepfy/pi-browse) ≥ 0.2.6. Sign in to OpenAI Platform in Chrome, then run `/codex credits` → `Connect Chrome`. Balance stays hidden until connected.

Once Chrome confirms the current grant is spent and the organization has zero balance, the bar hides it and pauses automatic checks until a new benefit period (a Codex reset does not trigger a re-check). After a top-up, run `/codex` or `/codex credits` → `Check balance`.

Settings, imported credits, and snapshots live in `codex/` under the Pi agent directory. `credits-connection` stores only a short account and organization fingerprint—not Chrome credentials.

<details>
<summary>Display rules, polling, and endpoints</summary>

### Display rules

- **Bars:** Show used quota (amber over 50%, red over 75%). A `┃` marker sits at the elapsed fraction of the window (linear pace) when the bar is at least 6 characters wide.
- **Banked resets:** Amber when any available reset expires within 14 days, red within 7 days (inclusive), and an animated four-color gradient within 24 hours.
- **Announced reset:** Shown after banked resets in local time (`reset card` for a reset-card grant) with the same gradient; dropped first on narrow terminals. Only upcoming announcements are shown—nothing is guessed from past intervals, and fetch failures silently keep the last value.
- **Source:** Announcements come anonymously from [AIHOT](https://aihot.news/codex-reset)'s public Codex reset calendar (no API key). Windows are predicted from the original post and past resets, not an official OpenAI schedule.

### Multi-session polling

Limits refresh every 5 minutes and after each turn (at most once a minute), shared across all open pi sessions via `codex/usage.json` with a lock file. `/codex` always queries the backend directly.

The AIHOT calendar is shared via `codex/aihot.json` and fetched at most once every 10 minutes with `If-None-Match` (`304` when unchanged). A `429` pauses polling for `Retry-After` (1 hour if missing); other errors back off for 10 minutes.

### Endpoints

Reads the OAuth token from the **`openai-codex` entry** in `~/.pi/agent/auth.json` (or `$PI_CODING_AGENT_DIR/auth.json`), talks to `chatgpt.com`, and polls AIHOT anonymously:

| Endpoint | Purpose |
|---|---|
| `GET /backend-api/wham/usage` | Rate-limit windows |
| `GET /backend-api/product-account-links/accounts/{id}` and `/benefits/chatgpt_api_credits_promo` | Linked organization and API benefit expiry |
| `GET /backend-api/wham/rate-limit-reset-credits` | Banked resets |
| `POST /backend-api/wham/rate-limit-reset-credits/consume` | Redeem one reset |
| `GET https://aihot.news/api/v1/codex-resets/recent` | Next announced reset (no auth, gzip required, 10-min cadence, ETag) |

These are private ChatGPT endpoints; OpenAI can change them at any time.

</details>

Bar style follows [pi-sub-bar](https://github.com/marckrenn/pi-sub-bar). Not affiliated with OpenAI.

## License

MIT
