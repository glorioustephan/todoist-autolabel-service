# @glorioustephan/todoist-autolabel

[![CI](https://github.com/glorioustephan/todoist-autolabel-service/actions/workflows/ci.yml/badge.svg)](https://github.com/glorioustephan/todoist-autolabel-service/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@glorioustephan/todoist-autolabel.svg)](https://www.npmjs.com/package/@glorioustephan/todoist-autolabel)
[![Docs](https://img.shields.io/badge/docs-online-DC4C3E.svg)](https://glorioustephan.github.io/todoist-autolabel-service/)
[![License: MIT](https://img.shields.io/badge/License-MIT-DC4C3E.svg)](./LICENSE)

📖 **Full documentation:** <https://glorioustephan.github.io/todoist-autolabel-service/>

> Automatically classify and label Todoist Inbox tasks with Claude AI using **Structured Outputs** — guaranteed-valid label assignments, no retry parsing, no malformed JSON.

This package ships both a turn-key **CLI** you can run as a long-lived daemon, and a **library** you can embed in your own Node process.

```bash
npx @glorioustephan/todoist-autolabel
```

---

## Features

- **Inbox-only classification** — leaves your organized projects alone, attacks the bottom of the funnel.
- **Claude Structured Outputs** — labels are constrained to your taxonomy at decode time, so the model can never invent a label or return malformed JSON.
- **Cursor-paginated sync** — talks to the new Todoist API v1 (the v9 REST API was deprecated in February 2026).
- **Stateful retries** — a local SQLite DB tracks attempts so transient failures don't get stuck or duplicated.
- **CLI + library** — `npx`-runnable daemon, or `import` the pieces you need.
- **Cheap** — defaults to **Claude Haiku 4.5**, ~$1 / $5 per 1M input/output tokens.

## Architecture

```mermaid
graph TB
    subgraph Service["Autolabel Service"]
        SyncLoop["Sync Loop"]
        Claude["Claude AI<br/>Classifier"]
        Todoist["Todoist API v1"]

        SyncLoop -->|Classify new tasks| Claude
        Claude -->|Apply labels| Todoist

        subgraph DB["SQLite (local)"]
            Tasks[(tasks)]
            SyncState[(sync_state)]
            ErrorLogs[(error_logs)]
        end

        SyncLoop -.->|Read/Write| DB
        Claude -.->|Log errors| DB
        Todoist -.->|Update state| DB
    end

    style Service fill:#ffffff,stroke:#DC4C3E,stroke-width:2px,color:#202020
    style DB fill:#ffffff,stroke:#202020,stroke-width:1px
    style SyncLoop fill:#DC4C3E,stroke:#A02E20,color:#ffffff
    style Claude fill:#ffffff,stroke:#DC4C3E,stroke-width:2px,color:#202020
    style Todoist fill:#DC4C3E,stroke:#A02E20,color:#ffffff
```

## Quick start (CLI)

### 1. Install

```bash
# As a one-off:
npx @glorioustephan/todoist-autolabel

# Or pinned in a project:
pnpm add @glorioustephan/todoist-autolabel
```

### 2. Scaffold `.env` and `labels.json`

```bash
npx @glorioustephan/todoist-autolabel init
```

This drops a starter `.env` and `labels.json` into the current directory (won't clobber existing files — pass `--force` to overwrite). Skip this step if you'd rather hand-roll them as below.

### 2b. Or create them manually

`.env`:

```bash
TODOIST_API_TOKEN=your_todoist_api_token
ANTHROPIC_API_KEY=your_anthropic_api_key

# All optional:
ANTHROPIC_MODEL=claude-haiku-4-5-20251001
MAX_LABELS_PER_TASK=5
POLL_INTERVAL_MS=300000
LOG_LEVEL=info
```

`labels.json` (copy [`labels.example.json`](./labels.example.json) as a starting point):

```json
{
  "labels": [
    { "name": "urgent",   "color": "red" },
    { "name": "waiting",  "color": "grey" },
    { "name": "errands",  "color": "red" }
  ]
}
```

> Every label here must already exist in Todoist with the same name. The example file uses Todoist's `red` / `berry_red` / `grey` / `charcoal` named colors to match the Todoist brand palette.

#### Optional: descriptions and instructions

Label names alone leave the model guessing. Two optional fields let you say what each label means:

```json
{
  "instructions": "Pick the label for what the action is. Add a context label only if the task needs it.",
  "labels": [
    { "name": "waiting", "color": "grey", "description": "Blocked until someone else acts" },
    { "name": "errands", "color": "red",  "description": "Needs a trip out of the house" }
  ]
}
```

- `description` (string, per label). Sent with the label list. When any label has one, the list is written one label per line as `name: description`; a label without a description appears as its bare name. Line breaks inside a description are collapsed to spaces.
- `instructions` (string, top level). Added to the system prompt after the built-in guidelines. Use it for rules that span labels, such as which label to prefer when two apply.

Both are optional. A file with only names and colors produces exactly the same prompt as before. A field of the wrong type (for example a numeric `description`) makes the file invalid and the service refuses to start. The output schema still limits answers to the names in the file, whatever the descriptions say.

Descriptions and instructions are sent on every request, so a long file costs more input tokens per task.

### 3. Run

```bash
npx @glorioustephan/todoist-autolabel
```

The CLI runs forever, polling Todoist every `POLL_INTERVAL_MS`. Stop it with `Ctrl+C`.

### CLI reference

```text
todoist-autolabel [options]
todoist-autolabel init [--force]

Options
  -l, --labels <path>   Path to your labels file (default: ./labels.json)
  -h, --help            Show help and exit
  -v, --version         Print version and exit
```

You can point at any labels file you like:

```bash
npx @glorioustephan/todoist-autolabel --labels ./taxonomies/work.json
# or
LABELS_PATH=./taxonomies/work.json npx @glorioustephan/todoist-autolabel
```

## Quick start (library)

```ts
import {
  loadConfig,
  initDatabase,
  initTodoistApi,
  initClassifier,
  initSyncManager,
  getSyncManager,
} from '@glorioustephan/todoist-autolabel';

const config = loadConfig();           // pulls from process.env + CWD .env
initDatabase(config);
await initTodoistApi(config);

const classifier = await initClassifier(config);
if (!classifier.success) throw new Error(classifier.error);

initSyncManager(config);
await getSyncManager().sync();         // run one cycle
```

Every function returns either a value or a `Result<T, E>` — there's no surprise throwing.

## Configuration

All configuration is environment-driven. The CLI looks for a `.env` file in the **current working directory** (`process.cwd()`), not the install location.

| Variable              | Default                                    | Description                                                |
| --------------------- | ------------------------------------------ | ---------------------------------------------------------- |
| `TODOIST_API_TOKEN`   | **required**                               | Todoist API token (Settings → Integrations → Developer)    |
| `ANTHROPIC_API_KEY`   | **required**                               | Anthropic API key                                          |
| `ANTHROPIC_MODEL`     | `claude-haiku-4-5-20251001`                | Any Claude model that supports Structured Outputs          |
| `MAX_LABELS_PER_TASK` | `5`                                        | Hard cap on labels applied per task                        |
| `POLL_INTERVAL_MS`    | `15000`                                    | Polling interval in ms (raise for less Todoist API churn)  |
| `MAX_ERROR_LOGS`      | `1000`                                     | FIFO cap on the local error log                            |
| `DB_PATH`             | `<cwd>/data/todoist.db`                    | SQLite database location                                   |
| `LABELS_PATH`         | `<cwd>/labels.json`                        | Path to your label taxonomy                                |
| `LOG_LEVEL`           | `info`                                     | `debug` &#124; `info` &#124; `warn` &#124; `error`         |
| `BACKFILL_ON_START`   | `true`                                     | On boot, retry every still-unlabelled Inbox task that previously failed |
| `BACKFILL_INTERVAL_MS`| `86400000` (24h)                           | Periodic sweep cadence for the same retry. `0` disables.   |
| `BACKFILL_COOLDOWN_MS`| `3600000` (1h)                             | Minimum gap between successive retries of the same task    |

### Supported Claude models

Structured Outputs is supported on **Claude Haiku 4.5+, Sonnet 4.5+, and Opus 4+**. ([Anthropic docs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs))

| Model                            | Speed   | Cost (in/out per 1M tok) | Best for                       |
| -------------------------------- | ------- | ------------------------ | ------------------------------ |
| `claude-haiku-4-5-20251001`      | Fastest | ~$1 / ~$5                | Recommended default            |
| `claude-sonnet-4-5-20250929`     | Fast    | ~$3 / ~$15               | Higher-accuracy classification |
| `claude-opus-4-20250514`         | Slower  | ~$15 / ~$75              | Large or ambiguous taxonomies  |

## How it works

1. **Poll** — Every `POLL_INTERVAL_MS`, fetch the Inbox via the Todoist API v1.
2. **Filter** — Skip completed tasks and tasks that already have any labels.
3. **Classify** — Send `(content, description, available_labels[])` to Claude, plus any label descriptions and `instructions` from your labels file, with a JSON-schema-constrained `output_format`. The model can only emit names from your taxonomy.
4. **Apply** — Patch labels back to Todoist.
5. **Track** — Record the attempt in SQLite (success, retry, or permanent fail after 3 tries).

The classifier uses Claude's Structured Outputs beta header, so JSON parsing is guaranteed — no schema-violation retries needed.

### Retries and backfill

After 3 failed classification attempts a task is marked `failed` in the local DB and the regular sync loop stops re-trying it — otherwise a malformed or temporarily-broken task would burn classifier calls forever. Two safety valves bring those tasks back without manual intervention:

- **On boot (`BACKFILL_ON_START=true`, default)** — Every previously-failed task that's still sitting unlabelled in the Inbox is reset to `pending`, so the very next sync cycle gives it another chance. If the API was down for a week, the next service restart will catch your week-old tasks up.
- **On a slow periodic sweep (`BACKFILL_INTERVAL_MS=86400000`, default 24h)** — Same reset, run again on a separate timer while the service is running.

`BACKFILL_COOLDOWN_MS` (default 1h) caps how often a single task can be retried — a genuinely-unclassifiable task settles into ~1 attempt per cooldown interval rather than spinning. To opt out of the periodic sweep entirely set `BACKFILL_INTERVAL_MS=0`; to opt out of startup backfill set `BACKFILL_ON_START=false`.

If a task is truly unclassifiable and you want to stop attempts, the pragmatic move is to either delete it from Todoist or label it manually — both make the sync loop skip it on the next pass.

## Project layout (for embedders)

```
src/
├── service.ts        # CLI entry point (#!/usr/bin/env node)
├── index.ts          # Library public surface (exports below)
├── config.ts         # Env-driven configuration
├── database.ts       # SQLite persistence
├── todoist-api.ts    # @doist/todoist-sdk wrapper
├── classifier.ts     # Claude classifier (Structured Outputs)
├── sync.ts           # Sync orchestration
├── logger.ts         # Levelled logger (chalk)
└── types.ts          # Branded IDs, Result<T,E>, domain types
```

Public exports: `loadConfig`, `getConfig`, `resetConfig`, `createLogger`, `getLogger`, `initDatabase`, `getDatabase`, `closeDatabase`, `TodoistApiManager`, `initTodoistApi`, `getTodoistApi`, `resetTodoistApi`, `initClassifier`, `getClassifier`, `resetClassifier`, `SyncManager`, `initSyncManager`, `getSyncManager`, `resetSyncManager`, plus all domain types from `./types.js`.

## Running as a daemon (optional)

The CLI is just a long-running Node process — pair it with whatever process manager you already use (systemd, launchd, pm2, Docker). The repo includes a sample `ecosystem.config.cjs` for [PM2](https://pm2.keymetrics.io/); see [`docs/deployment.md`](./docs/deployment.md) for details. The PM2 config is **not** published to npm.

## Contributing

See [`CONTRIBUTING.md`](./CONTRIBUTING.md). TL;DR:

- Conventional Commits (`pnpm run commit` opens a Commitizen prompt).
- `pnpm typecheck && pnpm test` before opening a PR.
- Releases are automated via [release-please](https://github.com/googleapis/release-please).

## License

[MIT](./LICENSE) © glorioustephan
