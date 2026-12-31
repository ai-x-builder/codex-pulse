# Codex Pulse architecture

Pulse runs as a local [MCP app](https://developers.openai.com/plugins/build/chatgpt-ui). A React panel communicates with Codex through the MCP Apps SDK. Codex launches a Node.js server over stdio. The server reads one thread's session log on demand. It needs no open port, database, or global hooks.

## Adapter boundary

Codex is the only supported host. The [server entrypoint](app/src/server/index.ts) selects the [Codex adapter](app/src/server/adapters/codex/index.ts) at startup. The [panel entrypoint](app/src/panel/main.tsx) supplies [Codex messages](app/src/panel/adapters/codex.ts) to the React view. Tool arguments cannot select a source, session or file.

- The [MCP layer](app/src/server/mcp.ts) registers the panel and both tools. It owns the strict argument schemas, app-only visibility and read-only annotations. The adapter supplies the host's entrypoint metadata and resource URI.
- The [session layer](app/src/server/session.ts) calls [`ActivitySource.bind`](app/src/server/source.ts) on every request. The returned binding pairs a private session key with a factory for a fresh reader. A refresh checks that key against the cursor owner before resuming the existing reader. Only the session layer issues cursors and public session aliases.
- Each reader converts host records into a [`TimelineDelta`](app/src/shared/protocol.ts) with normalized turns and events, replay flags and a skipped-record count. The adapter verifies ownership, constructs summaries from allowlisted values and maps source errors to public problem codes.
- The session layer validates each delta and strips unknown fields from the batch, turns, events, nested plans and token counts before issuing a cursor. The [panel](app/src/panel/feed.ts) reuses the same schema to validate the host response before merging changes. Both sides derive their TypeScript types from these schemas.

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

1. Codex opens `open_pulse` as a [thread entrypoint](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#thread-entrypoint) with the panel resource `ui://codex-pulse/timeline.html` in the current conversation.
2. The [Codex adapter](app/src/server/adapters/codex/index.ts) validates `params._meta.threadId` or the compatibility field `thread_id` on every request. Missing, malformed, or conflicting IDs stop the read. These fields and the log format depend on the host version.
3. The [reader](app/src/server/adapters/codex/rollout.ts) locates a unique `sessions/YYYY/MM/DD/rollout-*-<threadId>.jsonl` across date directories. It checks the first `session_meta` record's `payload.id` and rejects ambiguous matches, links, and nonregular files.
4. The [timeline](app/src/server/adapters/codex/timeline/index.ts) checks thread ownership on both the event envelope and the nested item before grouping activity by turn and call ID. The [panel](app/src/panel/feed.ts) merges changes by row ID, replaces its data on `reset`, and requests the next batch when `more` is true.

Host entrypoint results and cancellations carry no request ID. The panel accepts them only for its first entry. When a new input arrives in the same panel, it clears the previous timeline, ignores anonymous notifications and calls `open_pulse({})` through the host. It waits for any outstanding call to settle and discards replies from earlier bindings.

## Thread isolation and privacy

The host supplies the thread ID separately from tool arguments. Each panel has its own reader and byte offset. The server checks cursor ownership before consuming a cursor, then issues a fresh one. It retains up to 32 cursors in memory, each valid for five minutes. After expiry or a server restart, the panel requests a new snapshot.

Both tools are app-only and return an empty `content` array with no `structuredContent`. The [response format](app/src/shared/protocol.ts) places summaries in [component-only metadata](https://developers.openai.com/plugins/reference#tool-results) under `_meta.pulse`. The short thread label comes from a SHA-256 digest. Prompts, chat text, reasoning, raw tool inputs and outputs, command arguments, environment values, absolute paths, and source code stay out of the response.

## Log reading and recovery

The server uses `CODEX_HOME` when available. Some hosts omit it for plugin processes. If the installation path matches both `PLUGIN_ROOT` and `plugins/cache/pulse/pulse/<version>`, Pulse derives the Codex home from that path. Otherwise it falls back to `~/.codex`.

| Condition | Behavior |
| --- | --- |
| Long history | Read 64 KiB chunks in batches of roughly 1 MiB or 512 lines. Close the file after each request. |
| Partial or corrupt data | Wait for a newline before decoding UTF-8. Skip and count malformed body lines and lines over 4 MiB. Stop on an invalid header. |
| Invalid adapter output | If a batch fails the shared timeline schema, return `invalid_data` without a new cursor. The panel clears the timeline and stops polling until reopened. |
| File changes | Recheck the cached location when its directory changes or after a minute. Replay on detected replacement or truncation. |
| Live updates | Poll serially about once a second while visible and at least 12 seconds apart while hidden. Back off from 1 to 16 seconds on recoverable errors. Stop polling on teardown. |
| Paused updates | Stop scheduling polls. Keep a validated in-flight update and its new cursor for resume. A binding failure still clears the screen immediately. |

The reader expects an append-only log. It checks file identity, size, change time, and hashes of the header and bytes near the cursor. An edit to older content can go undetected if the file grows while both sampled regions stay unchanged.

## Event semantics

- The [classifier](app/src/server/adapters/codex/timeline/semantics.ts) maps recognized programs and subcommands to a fixed set of English actions. A shell sequence can receive a shared inspection label when all segments are recognized, or when the host supplies only supported structured command descriptions. Shell operands stay on the server. Unknown code-mode calls display **Run script** in Compact.
- Pulse filters the exact agent notifications for app context, sessions and state on both calls and named outputs, including outputs that have no request or call ID. A context record alone does not create a visible turn. Hidden requests keep their call IDs within that context so anonymous replies stay hidden. A notification can interrupt an outstanding command without changing the context for the next request. Other tools, including similarly named MCP tools, keep their normal outcome handling. Missing outcome evidence stays visible as **Unknown**.
- Known package scripts, workspace options and a small set of complete build sequences have fixed labels. Custom npm script names never leave the server. For a directly recognized script such as a patch request, the script status describes only the wrapper. A separate file change needs independent evidence.
- [Command matching](app/src/server/adapters/codex/timeline/commands.ts) uses explicit parent call IDs when available. Current Codex can assign different IDs to a script and the commands it launches. Acorn parses bounded, straight-line wrappers without evaluation. A command can match a single open wrapper in its turn by an exact literal command digest and the host's unified execution record. Ambiguous matches stay separate. A command that ends after the script returns additionally needs its process ID. Digests, process IDs, and host call IDs never leave the reducer.
- A turn ends on an explicit completion, failure, or interruption record. Silence leaves its state unchanged. Waits, plan counts, and durations require supporting records.
- A process or script that yields control stays active until a terminal record arrives. A matching code-mode wait can continue a script within its turn. Empty stdin polls with matching process evidence update the existing command. Rejected polls remain separate failures. The host's execution header determines script status independently of the data the script prints. Unrecognized output alone leaves the outcome unknown.
- The [skill parser](app/src/server/adapters/codex/timeline/skill-reads.ts) recognizes literal `SKILL.md` operands of supported readers, including quoted paths and multi-file commands. A successful multi-file read or an all-success `&&` chain can confirm individual reads. A command that reads multiple files keeps its own outcome and links each named skill as an `observation`. Only an explicit skill result establishes execution.
- When another command uses a pipe, glob or redirection, Pulse can still recognize independent reads separated by newlines or semicolons. A single unquoted brace list can specify up to 16 literal paths. These reads, structured descriptions without the original command and reads in command lists are requests only. The parser skips ambiguous boundaries, control flow and here documents. It never expands a glob or runs a command.
- The [script parser](app/src/server/adapters/codex/timeline/commands.ts) supports direct calls, static `Promise.all` batches, simple maps and `for…of` loops over literal strings. It validates the full wrapper before reporting requests, with a combined limit of 16 tool and helper calls per script. The script can also describe up to 16 file reads in shell commands.
- Mixed scripts keep their own result. The parser accepts simple top-level helper calls by bare name or `tools[identifier]` with static arguments or bare identifiers other than `tools`. Progress output such as `text("Done")` counts as a helper. A saved helper result stays opaque. Awaiting a saved call, copying its binding or reusing it in a static batch never counts it again. Explicit batches and literal iteration lists each have a 16-element limit even when every element reuses one promise.
- Some syntax limits observations across the entire script to direct top-level skill reads. This applies to helpers, actions alongside other calls, unawaited top-level tool calls, empty top-level statements, an outer `await` on `text(...)`, and copying or returning saved results. A single numeric sign in static data, options, a slice bound or a batch index has the same effect. For example, changing `text(r.contents.slice(2))` to `text(r.contents.slice(-2))` after a batch suppresses the batch observations. A separate direct read still appears.
- A partial skill response or a successful batch cannot confirm individual reads or MCP outcomes. A linked MCP request uses the `mcpRequested` phase and stays unconfirmed.
- The [identifier parser](app/src/server/adapters/codex/timeline/identifiers.ts) retains short plugin and skill names separately. Pulse recognizes structured `plugin://` mentions in user input, qualified skill names, plugin cache and repository skill paths, MCP plugin IDs, and connector names in the `codex_apps` namespace. It never scans chat text for mentions or treats an arbitrary server name as a plugin. A **Script** label on an MCP request describes the wrapper's status. The actual tool can have a separate result.
- Subagent activity requires an explicit association in the parent log. After an agent finishes, a `followup_task` call and a matching interaction in the same turn start a separate interval. Sending a message alone cannot restart the timer. Pulse never follows child threads automatically or sums parallel durations. When a rollout declares an inherited history boundary, the reader skips records before it.

### Turn usage

The [token counter](app/src/server/adapters/codex/timeline/usage.ts) reads cumulative `event_msg.token_count` snapshots in the bound log. A fresh log starts at zero. The counter subtracts the baseline at turn start from the latest verified totals. Each update replaces the selected turn's usage without adding timeline events or changing activity counts. Repeated snapshots add nothing. The optional cached and reasoning counts are subsets of input and output, respectively.

When present, `last_token_usage` checks the increase since the previous snapshot. A turn with no new count leaves the next baseline unconfirmed until a matching request establishes continuity. Inherited history, skipped records, conflicting increases and counter resets can leave usage unavailable. The reader retains only normalized counts across batches and resets them on replay. The panel reads no child logs and makes no additional calls to display [the header and breakdown](app/src/panel/components/TurnMetric.tsx).

### Panel views and counts

The [panel projection](app/src/panel/projection.ts) works on a single turn after merging updates by event ID. Compact folds a completed wrapper into its verified commands, retaining the wrapper in the expanded evidence. A failed command keeps its own outcome. Detailed shows the separate underlying rows. Logs without sufficient linkage can still show both calls.

Activity counts cover individual operations, including separate agent runs. They exclude redundant wrappers, turn markers, plan updates, selections and observations within a counted command. A standalone skill read counts as a read operation. The optional plan bar uses only structured step counts and never exposes step text.

Both views prefer a linked host record over the corresponding skill or MCP request in a script. Each record replaces at most one observation within that wrapper and turn. The adapter links a matching direct read to the host call, which links back to the wrapper. Only local event IDs leave the adapter for these links.

When a matching execution header confirms a script wait, Pulse moves direct skill reads already reported under that wait to the original script. Earlier ordinary MCP calls stay under the wait. Later records can use the resolved wait ID as an alias for the script. A pending or rejected wait cannot displace a known script owner of a direct read.

Direct reads match by a private digest that includes the revision. An explicit plugin qualifier takes precedence over host metadata even without a parent link. An omitted or invalid target on a later record leaves the validated identity intact. A bare name matches a bare request first. Host metadata can also identify a qualified request for the same name and revision. A call reporting both spellings prefers the qualified request. The adapter revisits these choices as evidence arrives, so a second call that can match only the qualified request leaves the first free to cover the bare one.

File reads match by plugin and skill, separately from direct requests and related scripts. MCP requests match by a turn-local alias for the server and method so a later plugin attribution can change the display label without duplicating the request.

The All filter includes tool calls alongside other events. The Plugin filter labels every skill as **Skill** and every tool in the `mcp` family as **MCP**, regardless of plugin attribution. Plugin selections and other tools with a known plugin source get the **Plugin** label. Each event appears once in this filter. Issues also includes explicit turn failures and interruptions.

Compact groups consecutive successful file edits in pairs or longer runs. Other repeated tools require three consecutive successes. It also groups otherwise generic script and shell entries under **Scripts & commands**. Groups contain up to 50 entries, each with its own result and duration. Grouping changes only presentation. It does not establish a parent relationship, add up durations, or change the counts. A different kind of activity or any unresolved or unsuccessful result breaks the run, even when filtered out. Widths of 440 CSS pixels and above show relative times alongside durations.

Subagent rows attach to an earlier parent only with an explicit connection. Other agents share a turn-level group. Its denominator counts distinct agent aliases and its numerator counts those whose latest run completed. A named skill group collects related evidence without inferring that the skill executed successfully. Compact orders branches by their newest event before paginating. **Jump to latest** expands the path to that event, preserving the other groups' expansion state.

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
| `npm run test:integration` | Exercise stdio MCP, concurrent threads, lifecycle events, output-only notifications, compound skill reads and two file edits inside a disposable workspace. |
| `npm run test:repository` | Check both marketplace catalogs, then verify installation, upgrade, installed files, and removal with the Codex CLI. |
| `npm run test:e2e` | Exercise the panel, SDK bridge, and marketplace plugin with default and custom Codex homes. |

### What the tests establish

The [session tests](app/tests/unit/session.test.ts) use an in-memory source to exercise independent panel readers, revoked bindings and cursor ownership without Codex files or UUIDs. The [rollout tests](app/tests/unit/rollout.test.ts) exercise the Codex adapter with synthetic log files.

The [two-thread experiment](app/tests/e2e/app-server.mjs) keeps two real App Server turns running in one directory. It alternates A → B → A → B, supplies only the App Server routing ID, and uses a [stdio probe](app/tests/e2e/experiment/probe.mjs) to check the metadata that reaches MCP. It verifies that observation leaves turn IDs, messages, and log sizes unchanged.

The [marketplace experiment](app/tests/e2e/experiment/marketplace.mjs) runs the documented GitHub commands. A temporary Git configuration maps the GitHub URL to two test revisions of the plugin, so the CLI can exercise installation and upgrade without contacting GitHub. After upgrading, it compares every installed plugin file in the [distribution file list](app/scripts/verify.mjs) byte for byte with the current build. It then checks that removing the plugin and marketplace clears the test installation.

The [browser experiment](app/tests/e2e/experiment/panel.mjs) uses the bundled UI with a test host and scripted model responses. It reuses one iframe for another active thread and delivers a stale notification to check the new binding.

To capture the sample panel with synthetic data, run `PULSE_PREVIEWS=1 node --import tsx --test --test-name-pattern='compact timestamps' tests/e2e/panel.test.ts` inside `app/` after building. The PNG files go to `app/dist/`.

### Desktop acceptance

After [installing Pulse from GitHub](README.md#quick-start), check these interactions in the Codex desktop app.

1. Open and pin Pulse in a local conversation. Verify that history loads and the connected panel's footer shows the installed version. When the switch icon appears beside the time, switch to usage, hover for the breakdown, and check the value follows the selected turn.
2. Switch between **Compact** and **Detailed**. Check that activity counts stay the same and **Issues** shows failed, interrupted and waiting actions.
3. Expand **Subagents** and check the individual timers. Verify that reading a skill is distinct from executing it.
4. Switch between two active local conversations. Confirm that each has its own label and timeline. Close and reopen Pulse and check that updates resume without a new message or turn.

## Distribution

Both installers fetch `ai-x-builder/codex-pulse` from GitHub. The Codex CLI reads the [Codex marketplace catalog](.agents/plugins/marketplace.json) directly. The `npx plugins` installer first discovers Pulse through [`.plugin/marketplace.json`](.plugin/marketplace.json), then matches the plugin name in the Codex catalog. The [distribution check](app/scripts/verify.mjs) verifies that the discovery index's `source` string matches the Codex entry's `source.path`.

Both methods cache [the prebuilt plugin](plugins/codex-pulse/) as `pulse@pulse`. Codex uses [`mcp.json`](plugins/codex-pulse/mcp.json) to launch `${PLUGIN_ROOT}/dist/server.mjs`, which serves the adjacent `index.html`.

[CI](.github/workflows/ci.yml) runs the marketplace check before installing development dependencies, then rebuilds and checks for changes to tracked plugin files. Users can [update Pulse](README.md#manage-pulse) once the new revision is available on GitHub.
