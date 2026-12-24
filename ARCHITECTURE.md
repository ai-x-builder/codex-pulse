# Codex Pulse architecture

Pulse runs as a local [MCP app](https://developers.openai.com/plugins/build/chatgpt-ui). A React panel communicates with Codex through the MCP Apps SDK. Codex launches a Node.js server over stdio. The server reads one thread's session log on demand. It needs no open port, database, or global hooks.

## Request flow

```mermaid
sequenceDiagram
    participant Panel as Pulse panel
    participant Host as Codex
    participant Server as MCP server
    participant Log as Local log
    Host->>Server: open_pulse({}) with thread metadata
    Server->>Log: Verify the header and read the first batch
    Server-->>Host: Snapshot and cursor
    Host-->>Panel: Initial tool result
    loop While the panel is open and updates are enabled
        Panel->>Host: get_pulse_updates({cursor})
        Host->>Server: Forward call with thread metadata
        Server->>Log: Read after verifying cursor ownership
        Server-->>Host: Changes and new cursor
        Host-->>Panel: Refresh result
    end
```

1. The [server](app/src/server/index.ts) registers `open_pulse` as a [thread entrypoint](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#thread-entrypoint) with the panel resource `ui://codex-pulse/timeline.html`. Codex opens an instance in the current conversation.
2. The [session handler](app/src/server/session.ts) validates `params._meta.threadId` or the compatibility field `thread_id` on every request. Missing, malformed, or conflicting IDs stop the read. These fields and the log format depend on the host version.
3. The [reader](app/src/server/rollout.ts) locates a unique `sessions/YYYY/MM/DD/rollout-*-<threadId>.jsonl` across date directories. It checks the first `session_meta` record's `payload.id` and rejects ambiguous matches, links, and nonregular files.
4. The [timeline](app/src/server/timeline/index.ts) checks thread ownership on both the event envelope and the nested item before grouping activity by turn and call ID. The [panel](app/src/panel/feed.ts) merges changes by row ID, replaces its data on `reset`, and requests the next batch when `more` is true.

Host entrypoint results and cancellations carry no request ID. The panel accepts them only for its first entry. When a new input arrives in the same panel, it clears the previous timeline, ignores anonymous notifications and calls `open_pulse({})` through the host. It waits for any outstanding call to settle and discards replies from earlier bindings.

## Thread isolation and privacy

The host supplies the thread ID separately from tool arguments. Each panel has its own reader and byte offset. The server checks cursor ownership before consuming a cursor, then issues a fresh one. It retains up to 32 cursors in memory, each valid for five minutes. After expiry or a server restart, the panel requests a new snapshot.

Both tools are app-only and return an empty `content` array with no `structuredContent`. The [response format](app/src/shared/protocol.ts) places summaries in [component-only metadata](https://developers.openai.com/plugins/reference#tool-results) under `_meta.pulse`. The short thread label comes from a SHA-256 digest. Prompts, chat text, reasoning, raw tool inputs and outputs, command arguments, environment values, absolute paths, and source code stay out of the response.

## Log reading and recovery

The server uses `CODEX_HOME` when available. Some hosts omit it for plugin processes. If the installation path matches both `PLUGIN_ROOT` and `plugins/cache/pulse-local/codex-pulse/<version>`, Pulse derives the Codex home from that path. Otherwise it falls back to `~/.codex`.

| Condition | Behavior |
| --- | --- |
| Long history | Read 64 KiB chunks in batches of roughly 1 MiB or 512 lines. Close the file after each request. |
| Partial or corrupt data | Wait for a newline before decoding UTF-8. Skip and count malformed body lines and lines over 4 MiB. Stop on an invalid header. |
| File changes | Recheck the cached location when its directory changes or after a minute. Replay on detected replacement or truncation. |
| Live updates | Poll serially about once a second while visible and at least 12 seconds apart while hidden. Back off from 1 to 16 seconds on recoverable errors. Stop polling on teardown. |
| Paused updates | Stop scheduling polls. Keep a validated in-flight update and its new cursor for resume. A binding failure still clears the screen immediately. |

The reader expects an append-only log. It checks file identity, size, change time, and hashes of the header and bytes near the cursor. An edit to older content can go undetected if the file grows while both sampled regions stay unchanged.

## Event semantics

- A turn ends on an explicit completion, failure, or interruption record. Silence leaves its state unchanged. Waits, plan counts, and durations require supporting records.
- A process or script that yields control stays active until a terminal record arrives. A matching code-mode wait can continue a script within its turn. The host's execution header determines script status independently of the data the script prints. Unrecognized output alone leaves the outcome unknown.
- The [skill parser](app/src/server/timeline/evidence.ts) recognizes direct reads, simple wrappers, and some `SKILL.md` commands. The optional `phase` field distinguishes selection, a read request, a confirmed read, and a related script. Only an explicit skill result establishes its outcome.
- Subagent activity requires an explicit association in the parent log. After an agent finishes, a `followup_task` call and a matching interaction in the same turn start a separate interval. Sending a message alone cannot restart the timer. Pulse never follows child threads automatically or sums parallel durations. When a rollout declares an inherited history boundary, the reader skips records before it.

## Development workflow

Use macOS, Git, Node.js 22.12+, npm, and a Codex CLI with plugin support. Set `CODEX_BIN` to select a specific CLI. Start at the repository root.

```sh
cd app
npm ci
npx playwright install chromium
npm run verify
```

The full check runs type checking, the build, unit tests, integration tests, and end-to-end tests. For a focused check, run the following commands inside [`app/`](app/).

| Command | Purpose |
| --- | --- |
| `npm run dev` | Rebuild when source, plugin assets, or build settings change. |
| `npm run build` | Bundle the panel with Vite and the server with esbuild. |
| `npm test` | Check log handling, privacy, thread binding, and event interpretation. |
| `npm run test:integration` | Exercise MCP over stdio, concurrent threads, and turn lifecycles. |
| `npm run test:repository` | Check the marketplace manifest, installation, upgrade, and removal using the Codex CLI. |
| `npm run test:e2e` | Exercise the panel, SDK bridge, and marketplace plugin with default and custom Codex homes. |

### What the tests establish

The [two-thread experiment](app/tests/e2e/app-server.mjs) keeps two real App Server turns running in one directory. It alternates A → B → A → B, supplies only the App Server routing ID, and uses a [stdio probe](app/tests/e2e/experiment/probe.mjs) to check the metadata that reaches MCP. It verifies that observation leaves turn IDs, messages, and log sizes unchanged.

The [marketplace experiment](app/tests/e2e/experiment/marketplace.mjs) runs the documented GitHub commands. A temporary Git configuration maps the GitHub URL to two test revisions of the plugin, so the CLI can exercise installation and upgrade without contacting GitHub. This checks the current build independently of the published branch.

The [browser experiment](app/tests/e2e/experiment/panel.mjs) uses the bundled UI with a test host and scripted model responses. It reuses one iframe for another active thread and delivers a stale notification to check the new binding. Desktop acceptance still requires opening and pinning Pulse, switching between active conversations, and closing and reopening the tab in Codex.

## Distribution

Both installers fetch `ai-x-builder/codex-pulse` from GitHub. The Codex CLI reads the [Codex marketplace catalog](.agents/plugins/marketplace.json) directly. The `npx plugins` installer first discovers Pulse through [`.plugin/marketplace.json`](.plugin/marketplace.json), then matches the plugin name in the Codex catalog. The [distribution check](app/scripts/verify.mjs) verifies that the discovery index's `source` string matches the Codex entry's `source.path`.

Both methods cache [the prebuilt plugin](plugins/codex-pulse/) as `codex-pulse@pulse-local`. Codex uses [`mcp.json`](plugins/codex-pulse/mcp.json) to launch `${PLUGIN_ROOT}/dist/server.mjs`, which serves the adjacent `index.html`.

[CI](.github/workflows/ci.yml) runs the marketplace check before installing development dependencies, then rebuilds and checks for changes to tracked plugin files. Users can [update Pulse](README.md#manage-pulse) once the new revision is available on GitHub.
