# rent-agent

A personal apartment-hunting agent for Slovakia. Once an hour it checks the rental search on
[reality.bazos.sk](https://reality.bazos.sk), [nehnutelnosti.sk](https://www.nehnutelnosti.sk) and
[zoznamrealit.sk](https://www.zoznamrealit.sk), has Claude read every new listing (text first, then all the photos)
against your own requirements, and sends the ones that fit to Telegram.

- **Runs locally on your Mac.** Scheduled with launchd, with an optional menu-bar icon (SwiftBar).
- **Uses your Claude subscription, not the API.** Analysis goes through the Claude Code CLI (`claude -p`). No API key is
  needed, and the agent strips `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` from the child process so it can never bill the API.
- **The AI does the filtering.** There are no keyword filters in the code — you describe what you want in plain text
  in `criteria.md`.
- **Polite to the site.** Requests go strictly one at a time with 2–5 s pauses.

> **Language note.** Telegram messages, logs and code comments are in **Ukrainian** (the author's language); listings
> are in Slovak; prompts and criteria are in English. To get messages in another language, see
> [Make it yours](#make-it-yours).

> **Disclaimer.** This is a personal tool, not affiliated with bazos.sk, nehnutelnosti.sk or zoznamrealit.sk. It reads public search pages the way a browser
> would. Use it only for your own apartment search, don't increase the request rate, and respect the site's terms.
> Everything it collects (database, photos, shortlist) is stored on your machine.

> **What leaves your machine.** The files are stored locally, but the analysis is not offline: the text and photos of
> every analyzed listing, together with your `criteria.md`, are sent to Anthropic through the Claude Code CLI (under
> your subscription's data settings), and matching listings (text summary, link, photos) are sent to your Telegram
> chat. `--dry-run` only skips Telegram — it still fetches pages and calls Claude. Nothing else is sent anywhere.
> To wipe the local data, delete the `data/` folder and `shortlist.md`.

## Contents

- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Configuration (`.env`)](#configuration-env)
- [Make it yours](#make-it-yours)
- [Running](#running)
- [Run it on a schedule (launchd)](#run-it-on-a-schedule-launchd)
- [Telegram bot menu](#telegram-bot-menu)
- [Menu-bar icon (SwiftBar)](#menu-bar-icon-swiftbar)
- [How it works](#how-it-works)
- [What you get in Telegram](#what-you-get-in-telegram)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

## Requirements

- **macOS** for the schedule and the menu-bar icon. The agent itself (`npm run once`) runs anywhere Node and
  `claude` do.
- **Node.js ≥ 22.13** (uses the built-in `node:sqlite`; no build step, TypeScript runs through `tsx`).
- **[Claude Code CLI](https://claude.com/claude-code)** logged in to a Claude subscription: `claude auth login`.
- **A Telegram bot** (optional — without it results are printed to the console).

## Quick start

```bash
git clone https://github.com/quinnyaa/rent-agent.git
cd rent-agent
npm install
cp .env.example .env                  # then fill in the Telegram values (see below)
cp criteria.example.md criteria.md    # then describe the apartment you want
npm test
npm run once -- --dry-run --limit 3   # trial run: 3 listings, nothing sent to Telegram
```

If the trial run prints verdicts for three listings, everything works. Then:

```bash
npm run once               # a real run: sends matches to Telegram
npm run schedule:install   # run automatically every 60 minutes
npm run bot -- install     # optional: control everything from the Telegram chat
```

**Setting up the Telegram bot**

1. Talk to [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the token into `TELEGRAM_BOT_TOKEN`.
2. Open your new bot, press **Start** and send it any message.
3. Open `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser and copy `message.chat.id` into
   `TELEGRAM_CHAT_ID`. (For a group: add the bot to the group, write something there, and use the group's negative id. The [bot menu](#telegram-bot-menu) works only in a private chat.)

**About the first run.** A search can return 150+ listings. On the first run only the newest `FIRST_RUN_LIMIT` (40) are
analyzed; the rest are marked `skipped_initial`, so you are not flooded and your subscription limit is not burned at once.
From then on only new listings and listings whose price changed are analyzed. The limit applies to each site separately
(a site's first run is the first time it is searched for that city). The summary shows how many are still waiting
(`💤 ще не аналізувались: N`); analyze some of them with `--backlog N` (see [Running](#running)).

## Configuration (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | — | Bot token from @BotFather |
| `TELEGRAM_CHAT_ID` | — | Chat to send to (see above). A private chat also enables the [bot menu](#telegram-bot-menu) |
| `TELEGRAM_OLD_CHAT_ID` | — | The previous group, if you moved to a private chat: your own 👍/👎 under old listings there still count. Nothing is sent to it |
| `CLAUDE_MODEL` | — | Pins the **photo** model and overrides the menu-bar choice — leave it unset unless you want that (see [Models](#models)) |
| `CLAUDE_TEXT_MODEL` | — | Same for the **text** model |
| `CLAUDE_TEXT_EFFORT`, `CLAUDE_PHOTO_EFFORT` | — | Pin the effort level the same way |
| `PHOTO_SCORE_MIN` | `5` | Minimum photo score (1–10) for a listing to be sent |
| `NOTIFY_SCORE_MIN` | `7` | Matches with a lower text score arrive as one list instead of separate messages; `1` — all separately |
| `TOP_PRICE_MAX` | city budget, else `800` | Overrides the [budget](#budget) for the top 12 only — leave it unset to use the budget. The top 12 only includes apartments up to this monthly total, € (with utilities when known). Separate messages are not affected |
| `FIRST_RUN_LIMIT` | `40` | How many listings to analyze on the very first run |
| `HEARTBEAT_HOUR` | `20` | After this hour (0–23) a daily "still alive" report is sent |
| `CLAUDE_PARALLEL` | `4` | Concurrent `claude` calls. Site requests are still strictly sequential |
| `CITY` | `poprad` | Which city from `src/cities.ts` to search (same as `--city`). Overrides the city picked in the menu-bar plugin — leave it unset to use the plugin |
| `DATA_DIR` | `data` | Alternative folder for the database, photos and `settings.env` (handy for experiments) |

### Models

Text and photos are analyzed by separate `claude` calls, and each can use `sonnet`, `opus` or `haiku`. Defaults: text
`sonnet`, photos `haiku`. `opus` uses up the subscription limit fastest, `haiku` slowest.

Pick them in the menu-bar icon (**Text model** / **Photo model**) or from the terminal:

```bash
npm run schedule:model -- text opus     # or: bash scripts/schedule.sh model text opus
npm run schedule:model -- photo sonnet
npm run schedule:model                  # show the current choice
```

**Effort** is set separately for text and photos too: `low`, `medium`, `high`, `xhigh` or `max` (**Text effort** /
**Photo effort** in the menu bar, or the commands below). Defaults: text `max`, photos — whatever the CLI picks for the
model. Both text and photos are analyzed with thinking turned off, so effort makes little difference to cost.

```bash
npm run schedule:effort -- photo high
npm run schedule:effort -- photo default   # back to the default
npm run schedule:effort                    # show the current choice
```

The choice is stored in `data/settings.env` (gitignored, plain `TEXT_MODEL=…` / `PHOTO_EFFORT=…` lines) and read on
every run. Precedence, highest first: command-line flag (`--text-model`, `--model` for photos) → environment
(`CLAUDE_TEXT_MODEL`, `CLAUDE_MODEL`, `CLAUDE_TEXT_EFFORT`, `CLAUDE_PHOTO_EFFORT`, including `.env`) →
`data/settings.env` → default. Effort has no command-line flag. An unknown value is ignored
with a warning in the log. The `старт:` line of each run's log shows which models and effort levels were used.

`sonnet` is an alias: the CLI decides which version it means. The version that actually answered is in the log (every
`← Claude:` line) and in the Telegram summary (`фактично: …`). To pin one, add `SONNET_MODEL_ID=claude-sonnet-5-6` to
`data/settings.env` (it is passed to `claude` as `ANTHROPIC_DEFAULT_SONNET_MODEL`; not set by default).

Changing the photo model or effort does not re-score listings that were already analyzed (their photo score is cached). To
re-evaluate them, use `--recheck <ids>` or reset their status (see [Troubleshooting](#troubleshooting)).

### Budget

Each city has its own maximum monthly price. In the menu bar pick **Budget** → **enter an amount** (it applies to the
currently selected city), or use the terminal:

```bash
npm run schedule:budget -- kosice 950       # 100–10000 €
npm run schedule:budget -- kosice default   # back to the default
npm run schedule:budget -- kosice           # show the current one
```

It is stored in `data/settings.env` as `BUDGET_KOSICE=950` and applies from the next run to the search on both sites,
to `{{budget}}` in `criteria.md` and to the top 12. If `criteria.md` has a fixed number instead of `{{budget}}`, the model
keeps rejecting anything above that number. While no budget is set, the search uses the price from `src/cities.ts`, and
the criteria and the top 12 use 800.

After you raise the budget, everything that newly appears in the search is analyzed in the next run (`FIRST_RUN_LIMIT` does
not apply), which uses your subscription limit. Listings that were already rejected are not re-evaluated.

## Make it yours

The repository ships with the author's setup (Poprad, up to €800). These are the things to change:

| What | Where | Notes |
|---|---|---|
| Apartment requirements | `criteria.md` | Your personal file (gitignored). Plain text, re-read on every run. Replace the wishes and the `[TODO: …]` lines. If the file is missing, `criteria.example.md` is used |
| City, radius, price range | `src/cities.ts` | See below |
| City | menu-bar icon → **City** (Poprad / Košice / Prešov / Liptovský Mikuláš), or `bash scripts/schedule.sh city poprad\|kosice\|presov\|mikulas` (`data/settings.env`); `--city <key>` / `CITY` env override it | Applies to scheduled and manual runs; Telegram messages name the city |
| Budget, per city | menu-bar icon → **Budget**, or `bash scripts/schedule.sh budget <city> <amount>` | See [Budget](#budget) |
| Bot token, thresholds | `.env` | Gitignored |
| Models and effort for text and photos | menu-bar icon or `bash scripts/schedule.sh model\|effort text\|photo <value>` | See [Models](#models) |
| Schedule interval | menu-bar icon or `bash scripts/schedule.sh interval 60\|180\|300\|1440` | 60 by default |
| launchd job name | `LABEL` in `scripts/schedule.sh` **and** `scripts/swiftbar/rent-agent.1m.sh` | `com.rentagent.poprad`. No need to change it; if you do, run `npm run schedule:uninstall` first |
| Message language | `prompts/*.md` and the strings in `src/telegram.ts`, `src/runner.ts` | The prompts ask the model to answer in Ukrainian — change that instruction for another language |
| Another listings site | `src/sources/` | See [Development](#development) |

**Adding your city.** Open reality.bazos.sk, pick *Prenájom → Byty*, set the location, radius and price, and search.
Copy these parameters from the address bar into a new entry in `src/cities.ts`:

```ts
zilina: {
  key: 'zilina',
  name: 'Žilina',                 // goes into the prompt as {{city}}
  bazosQuery: '?hledat=&hlokalita=01001&humkreis=5&cenaod=&cenado=700&order=',
},
```

`hlokalita` is the postal code, `humkreis` the radius in km, `cenaod` / `cenado` the price range. Keep **only** these
six parameters, in this order — extra ones from the browser URL (`rubriky`, `Submit`, `crp`, `kitx`) break pagination.
`cenado` is the default cap until you set a [budget](#budget) for the city. Also add the key to the `city` and `budget`
commands in `scripts/schedule.sh`, to `CITY_KEYS` / `city_name` in the plugin, and to `MENU_CITIES` in `src/actions.ts` (bot menu).

**nehnutelnosti.sk (optional, per city).** Open nehnutelnosti.sk, set the city, *Prenájom*, the categories and the price
range, and copy the path with the query string from the address bar into the same city entry:

```ts
  nehnutelnostiPath: '/vysledky/zilina/prenajom?categories=11&categories=12&priceTo=700',
```

Leave out `page=` (the agent adds it) and don't add `order=` (the site's `robots.txt` disallows sorted result pages).
A city without `nehnutelnostiPath` simply skips this source. The category ids are listed in
`docs/source-nehnutelnosti.md`.

**zoznamrealit.sk (optional, per city).** The search filter goes into the same city entry as one string:

```ts
  zoznamrealitQuery: 'okres-zilina|druh-1-izbovy-byt|druh-2-izbovy-byt|typ-prenajom|cenado-700',
```

It is the `q` parameter from the address bar after a search on the site (`%7C` is `|`). Only Poprad is configured; a
city without it skips this source. Details: `docs/source-zoznamrealit.md`.

**Duplicates.** Agencies often post the same flat on several sites. A listing is treated as a duplicate only when it is
certain: the same price and the same ad text (ignoring whitespace, case and contact details) as a listing from another
site that already has a verdict. One of the texts may contain something extra (bazos ads often start with a table of
parameters), but the shorter one must not have a single word or number of its own. Such a duplicate is not analyzed or sent again — it inherits the verdict and is marked
`дублікат <site>:<id>` in `reject_reason`. Anything less certain is analyzed and sent as usual. The top 12 in the run
summary covers all sites together and shows such a pair once. In the top only, listings
from different sites with the same price, rooms, area and street are also shown once, even if their texts differ.

**Files that stay on your machine** (gitignored): `.env`, `criteria.md`, `shortlist.md`, `data/` (database, photos,
logs), `.claude/settings.local.json`.

## Running

```bash
npm run once                              # one run
npm run once -- --dry-run                 # no Telegram: messages are printed to the console
npm run once -- --limit 5                 # process at most 5 listings
npm run once -- --backlog 20              # also analyze up to 20 listings skipped on the first run
npm run once -- --model sonnet            # another model for photos, this run only
npm run once -- --text-model opus         # another model for text, this run only
npm run once -- --city kosice             # another city (poprad | kosice | presov | mikulas | bratislava)
npm run once -- --city kosice --digest    # no per-listing messages: only a summary with the top 12
npm run once -- --city kosice --digest --top 10   # the same with another top size (1–50)
npm run once -- --recheck 195366854,196650963   # re-analyze these listings from the database
npm run sync                              # normal run + remove listings that disappeared from the site
npm run sync -- --dry-run --limit 0       # only show what would be removed
```

`--backlog N` takes listings with the status `skipped_initial` that are in the current search, in search order, after the
new ones and within `--limit`. The default is 0, because each one uses your subscription limit.

A real run (`npm run once` without `--dry-run`) sends Telegram messages and uses your subscription limit.
To experiment without touching your real database:

```bash
DATA_DIR=/tmp/rent-test npm run once -- --dry-run --limit 3
```

If you use Claude Code, the repository also includes a subagent (`.claude/agents/rent-city-scan.md`) for a one-off scan
of a city: ask Claude Code something like "analyze all apartments in Liptovský Mikuláš and send only the top 12".

## Run it on a schedule (launchd)

```bash
npm run schedule:install          # install and enable (every 60 min, and right after login); runs once right away
npm run schedule:interval -- 180  # change the schedule: 60 | 180 | 300 | 1440 minutes (enables it if disabled)
npm run schedule:status           # enabled / disabled / not installed, interval, last exit code
npm run schedule:run-now          # run now, in the background — works even when the schedule is disabled
npm run schedule:disable          # pause; survives reboots (manual runs and sync still work)
npm run schedule:enable           # resume
npm run schedule:sync             # a run with site sync, in the background
npm run schedule:uninstall        # remove completely
```

- Changing the interval (or `enable`) does **not** trigger a run: the job is reloaded from a copy of the plist without
  `RunAtLoad`, so the first run comes one interval later. The plist on disk keeps `RunAtLoad`, so there is still a run
  right after login. Changing the interval is refused while a scheduled run is in progress (reloading would kill it).

- No API key is involved: `claude` takes the subscription login from the macOS Keychain, which the launchd job can read
  because it runs in your user session.
- If the Mac was asleep, missed runs do not pile up — there is one run after wake-up.
- Logs are written per day to `data/logs/YYYY-MM-DD.log` and kept for 30 days. launchd's own errors go to
  `data/logs/launchd.err.log`.
- A lock file prevents overlapping runs, including a manual run started while a scheduled one is going.
- After wake-up the network may not be ready yet: `run.sh` waits up to 60 s for a default route before starting.
- If you move the project folder, run `npm run schedule:install` again — the path is stored in
  `~/Library/LaunchAgents/com.rentagent.poprad.plist`.

### Site sync (`--sync`)

A normal run only sees what is in the search results, so listings that vanished from the site would stay in the
database. A sync run does a normal run and then checks every stored listing that was not in the search (bazos: a HEAD
request, nehnutelnosti: the page, zoznamrealit: a HEAD request). Gone → removed from the database together with its photos. Still reachable, or could
not be checked → kept. Sync is skipped if the search itself failed.

- **Automatically once a day:** a scheduled (launchd) run also syncs when the last sync was 24 hours ago or more (or
  never happened).
- **Manually any time:** `npm run sync`, `npm run schedule:sync`, or the menu-bar button.

## Telegram bot menu

A small always-on process answers in your private chat with the bot, so you can do from the phone what the menu-bar icon does:

```bash
npm run bot -- install     # install and start (launchd job com.rentagent.bot, restarts itself)
npm run bot -- restart     # needed after changing the code or .env
npm run bot -- status
npm run bot -- stop        # survives reboots; restart brings it back
npm run bot -- uninstall
```

- **🏆 Top** (`/top`) — pick a city, get its top 10 and then places 11–20. It is built from the database as of the city's last complete
  run, within that city's budget; the sites are not contacted.
  **🏙 Several cities** ranks two or more cities together as a top 10, 12 or 15. Score = fit + photos + bonuses (as in the usual top)
  + floor area (1 point per 15 m² above or below 50, at most ±2) − monthly cost. Buttons under the list set how much the price matters:
  💰 €40, ⚖️ €75 (default) or ✨ €150 per point; unknown utilities count as €60. Every entry shows how its score adds up. Each city keeps
  its own budget and last run; a city not scanned for over 2 days is marked `⚠️ застаріло`. There are no quotas: a city with fewer than 2 places gets its best apartments listed below the top with
  their real overall rank. The weights are in `src/telegram.ts` (`MIX_MODES`, `mixScore`).
- **📊 Status** (`/status`) — the same information as in the menu bar, plus the latest run log and `shortlist.md` as files.
- **▶️ Run** (`/run`, `/sync`) — start a run or a site sync. A run keeps going even if the bot is restarted.
- **⚙️ Settings** (`/settings`) — city, budget (presets or any amount), schedule, models and effort. The schedule can't be changed during a run.

The bot replies only while the Mac is awake; presses made while it sleeps are handled after wake-up (Telegram keeps them for 24 hours),
including **Run**. The menu needs `TELEGRAM_CHAT_ID` to be your private chat and ignores everyone else. Logging in to Claude is not
possible from the chat, because it opens a browser on the Mac. The bot and the menu-bar icon work side by side; without the
bot, the menu-bar plugin and the runs still collect votes, links and menu presses, only more slowly. Log: `data/logs/bot.log`.

## Menu-bar icon (SwiftBar)

```bash
brew install --cask swiftbar
PD="$HOME/Library/Application Support/SwiftBar/Plugins"
mkdir -p "$PD"
ln -sfn "$PWD/scripts/swiftbar/rent-agent.1m.sh" "$PD/rent-agent.1m.sh"
defaults write com.ameba.SwiftBar PluginDirectory "$PD"
open -a SwiftBar
```

- The plugin folder is separate because SwiftBar runs every file in it; it holds only a symlink to the script.
- To keep the icon after a reboot, enable SwiftBar → Preferences → General → "Launch at login".
- Icons: ⏳ a run is in progress · ⏸ schedule disabled or not installed · 🔑 Claude is not logged in (the menu offers a
  login button that opens `claude auth login` in a terminal) · ⚠️ the last run had errors · 🏠 all good, waiting.
- The menu shows the schedule state, the last run, the next scheduled run, today's totals, and links to the log, the
  shortlist and the project folder. Menu labels are in Ukrainian.
- Controls:
  - **Run now** — always available unless a run is already in progress, even with the schedule disabled.
  - **Sync with the site** — a run plus removal of listings that are gone (see above).
  - **Schedule** submenu — every hour / 3 h / 5 h / once a day / off; the current one is ticked. Switching does not
    start a run.
  - **Budget** submenu — opens a window to type the maximum price for the selected city (see [Budget](#budget)).
  - **Text model** and **Photo model** submenus — `sonnet` / `opus` / `haiku`, chosen separately (see
    [Models](#models)).
  - **Text effort** and **Photo effort** submenus — `low` … `max`; photos also have "default" (the CLI decides).

## How it works

1. **Collect.** Walks all search pages and de-duplicates by listing id. New listings and listings with a changed price
   go to processing; for the rest only `last_seen` is updated. A listing rejected for having no photos is checked again
   once if a thumbnail appears in the search. If noticeably fewer listings were collected than the site reports, the
   summary says so. A bazos listing re-posted under a new id (same city, price and text, and the old page is gone) keeps
   its old verdict and is not sent again; deleted listings are remembered for 60 days for this.
2. **Text.** Opens the listing page and sends the full description to `claude -p` together with `criteria.md`
   (`prompts/text.md`). The model first checks each must-have requirement, then gives a verdict: `yes`, `maybe` or `no`.
   When in doubt it must answer `maybe`, not `no` — missing a good apartment is worse than looking at an extra one.
3. **Photos.** For `yes` / `maybe`, downloads the first photos (up to 15) to `data/photos/` and sends them to the
   model in a single message (`prompts/photos.md`). Listings without photos are rejected. A missing bathroom or shower
   photo is noted but doesn't lower the score, and price or other terms from the text don't affect it either.
   **Unfurnished apartments are never sent**: they are rejected if the model finds this in the text or sees empty rooms
   in the photos. Partly furnished ones still pass, unless all the rooms in the photos are empty. (To change this, edit `criteria.md` and `isUnfurnished` in
   `src/analyze/index.ts`.)
4. **Deliver.** If the photo score is ≥ `PHOTO_SCORE_MIN` and the apartment is not unfurnished, the listing is sent to Telegram (the 5 best photos plus a
   caption) and appended to `shortlist.md`.

Listings are processed concurrently, but all site requests share one sequential queue (pages 2–5 s apart, photos
0.5–1 s apart; photos go ahead of waiting pages, so the first matches arrive early) and at most `CLAUDE_PARALLEL` Claude calls run at once. The log shows tokens and an approximate cost for
every call. If the subscription limit is hit, processing stops and unfinished listings are picked up by the next run.

State lives in SQLite (`data/rent.db`, table `listings`):

| Status | Meaning |
|---|---|
| `new` | not processed yet |
| `pending_analysis` | an error or a Claude/site limit; retried on the next run (up to 5 attempts) |
| `rejected` | does not fit; the reason is in `reject_reason` |
| `matched` | fits but not sent yet (dry run or Telegram failure); sent by the next normal run, if the page still opens |
| `notified` | sent |
| `skipped_initial` | skipped on the first run; analyzed only with `--backlog` or after a price change |

Listings that no longer open on the site are deleted from the database together with their photos. An unexpected redirect
(a block, a maintenance page) does not count as gone.

## What you get in Telegram

- **A message per matching apartment**: photos and a caption with the price, a block of facts (heating, floor heating,
  dishwasher, washing machine, furniture, air conditioning, balcony, floor, parking, deposit, move-in date and lease term —
  "not stated" when unknown), the price history if the price changed, and pros/cons.
- **👍 / 👎 buttons** in a short reply under each of those messages (Telegram albums cannot carry buttons). Votes never filter
  anything. Once there are 20 rated apartments with at least 5 of each kind, the most recent ones are shown to the model as a
  hint (`prompts/taste.md`): it may shift the score by one point, never the verdict. The summary then also reminds you to
  refine `criteria.md`; `npm run feedback` prints what you liked and disliked, with the facts about each apartment. Telegram keeps a press for 24 hours: the [bot](#telegram-bot-menu) handles it at once while the Mac is
  awake; without the bot, the menu-bar plugin collects presses every minute, and every run does too.
- **Send a link, get a verdict.** Post a listing link from `reality.bazos.sk`, `nehnutelnosti.sk` or `zoznamrealit.sk` in the chat:
  the bot reacts with 👀 and replies with the usual message. If the listing is already in the database, the stored result is
  used (photos are assessed if they had not been); otherwise the page, text and photos are analyzed from scratch.
  You always get an answer: a listing that doesn't fit starts with `❌ Не за критеріями` and the reasons. The city (and its budget) is taken
  from the listing's location, or the selected city if it isn't a known one. The bot picks links up at once while the Mac is awake, the menu-bar plugin within about a
  minute; without either they wait for the next run. During a run a new listing waits until the run
  ends. If the Claude limit is used up, the bot says so and retries for up to a day. In a group the bot must be an
  administrator (or have privacy mode turned off in @BotFather), otherwise Telegram doesn't show it the messages.
- **🤖 AI photos.** If photos look AI-generated or have furniture drawn in, the message, the list and the top say so. The
  listing is not rejected for it.
- **One list of weaker matches** (text score below `NOTIFY_SCORE_MIN`) instead of a message for each.
- **A summary after every run that analyzed something**: how many were analyzed, matched, rejected and postponed, with a
  reason for the postponed ones. If nothing new appeared, a short "no new apartments" note. Matches that Telegram did
  not accept last time are sent first and counted separately (`📨 дослано з минулого разу: N`).
- **One top 12 across all sites** of the matching apartments that are still online, ranked by fit and photo score. Each candidate is
  re-checked before sending; apartments appearing in the top for the first time are marked **NEW**. Reserved ones are
  marked `🔒 зарезервовано` and ranked below all the available ones.
- **Alerts** (at most once per 6 hours per type): the search returned nothing, the parser crashed, several listing pages
  failed to parse, or the Claude CLI login expired (`claude auth login` fixes it).
- **A daily heartbeat** with the day's totals, so you know the agent is alive.

## Troubleshooting

| Symptom | What to do |
|---|---|
| "🔑" in the menu bar / an auth alert in Telegram | The Claude CLI login expired: run `claude auth login` |
| Listings stay `pending_analysis` | Usually the subscription limit; they are retried on the next run. The reason is in the Telegram summary and in `data/logs/` |
| Nothing arrives in Telegram | Check `.env`; try `npm run once -- --dry-run --limit 3` and read the output |
| The search returns 0 listings / the parser fails | The site (bazos, nehnutelnosti or zoznamrealit) may have changed its markup — see [Development](#development) |
| The bot doesn't answer | The Mac may be asleep. Otherwise `npm run bot -- status`, `data/logs/bot.log`, and `bot.err.log` next to it for crashes |
| A run seems stuck | The lock is released automatically when the process is dead; manually: `rm data/run.lock` |
| You changed `criteria.md` and want old listings re-evaluated | Put them back in the queue (below) |

Useful queries:

```bash
# what is in the database
sqlite3 -header -column data/rent.db "SELECT status, COUNT(*) FROM listings GROUP BY status"
sqlite3 -header -column data/rent.db "SELECT id, title, price, status, reject_reason FROM listings ORDER BY last_seen DESC LIMIT 20"
sqlite3 -header -column data/rent.db "SELECT * FROM runs ORDER BY id DESC LIMIT 10"

# the model's full answer for one listing
sqlite3 data/rent.db "SELECT text_result_json FROM listings WHERE id='196497972'" | jq

# re-evaluate one listing, or everything rejected by the text step
sqlite3 data/rent.db "UPDATE listings SET status='new', attempts=0 WHERE id='196497972'"
sqlite3 data/rent.db "UPDATE listings SET status='new', attempts=0 WHERE status='rejected' AND reject_reason LIKE 'текст:%'"
```

(`reject_reason` values are in Ukrainian: `текст:` = rejected by text, `фото N/10` = by photos, `немає фото` = no photos.)

## Development

```bash
npm test            # vitest: parser on saved HTML, pipeline logic, the claude wrapper with a fake CLI
npm run typecheck   # tsc --noEmit
```

- `CLAUDE.md` describes the code structure and the invariants that must not be broken (in Ukrainian).
- **bazos changed its markup:** save fresh HTML into `fixtures/` (replace seller names and phone numbers with
  placeholders first), compare with `docs/source-bazos.md`, fix `src/sources/bazos.ts`, update `tests/bazos.test.ts`.
- **nehnutelnosti changed its page format:** the adapter reads the JSON embedded in the page (Next.js data and JSON-LD),
  not the markup — see `docs/source-nehnutelnosti.md`, `src/sources/nehnutelnosti.ts`, `tests/nehnutelnosti.test.ts`.
  The fixtures are trimmed to that embedded data with seller details replaced by placeholders.
- **zoznamrealit changed its markup:** see `docs/source-zoznamrealit.md`, `src/sources/zoznamrealit.ts`,
  `tests/zoznamrealit.test.ts`.
- **A new listings site:** create `src/sources/<name>.ts` implementing `SourceAdapter` (`src/sources/types.ts`) and
  register it in `src/sources/index.ts`. All site requests must go through `src/http.ts`, which only talks to the
  hosts in `ALLOWED_DOMAINS` — add the new site's page and photo hosts there. If the source is configured per city,
  implement `supports(city)` so other cities skip it.
- **Backfill** of newer extracted fields for old listings: `npm run backfill:extras` (`--dry-run`, `--force`).

## License

[MIT](LICENSE). The HTML files in `fixtures/` are saved pages of reality.bazos.sk, nehnutelnosti.sk and zoznamrealit.sk used only as parser test data; seller
contact details in them are replaced with placeholders.
