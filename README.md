# Codex Pulse

Codex Pulse adds a **live, read-only timeline** beside your local Codex conversation on macOS. See which tools ran, which skills Codex read, and which subagents are still working without sending a message or interrupting the current turn.

## Quick start

You need Codex with [conversation panels](https://developers.openai.com/plugins/build/extensions), Git, and Node.js 22.12+ on the desktop app's `PATH`. Choose one way to install the prebuilt plugin from GitHub.

**One-command install with npx**

For the default `~/.codex` directory, run this command to install Pulse only in Codex and skip confirmation prompts.

```sh
npx -y plugins add ai-x-builder/codex-pulse --target codex --yes
```

**Install with the Codex CLI**

Use these commands if you prefer the built-in marketplace or have a custom `CODEX_HOME`.

```sh
codex plugin marketplace add ai-x-builder/codex-pulse
codex plugin add pulse@pulse
```

After either install, open a local conversation and choose **New tab → Open → … → Pulse** on the right. Use **Customize** to pin it.

## Read the timeline

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/preview-dark.webp">
  <img src="docs/images/preview-light.webp" alt="Compact timeline with plan progress, three subagents, a failed type check, and running integration tests" width="340">
</picture>

Pulse loads the thread's history and checks for updates about once a second while visible. The header shows elapsed time for the selected turn. The overview shows its status and activity counts. A plan bar appears only when the log reports steps and their status.

- **Turn usage** appears when the log provides reliable counts. Click the time to the right of Pause to switch to the turn's token count, such as **126.4k**. Click again to return to time. Hover over the count or focus it with Tab for the exact input and output totals. Cached input and reasoning output are included in those totals. Pulse uses the main thread's counts only. When you select a turn without usage data, Pulse shows time and remembers your preference for the next turn with data.
- **Compact** labels common actions such as **Inspect workspace** and **Check types and run tests**. Two consecutive successful file edits collapse into **Edit files · 2 edits**. Other repeated actions group after three successful calls. Expand any group for individual timings or use **Detailed** for the full sequence.
- **Unknown** means that the log does not establish the outcome. Pulse filters out Codex app notifications and keeps genuine unconfirmed calls visible. Failed, waiting, interrupted, running, and unconfirmed tool calls stay separate.
- In **Compact**, wider panels show each event's offset from the start of the turn on the left and its duration on the right. Group headers show **Latest** beside the count, using the time of the newest event in the group, even when collapsed. On narrow panels, expand an event for both times and the underlying tool.
- In **Compact**, hover over a row, focus it with Tab, or expand it to see its arrow and any `<1 ms` duration on a completed event. Group arrows stay visible.
- **All** shows the full timeline, including tool calls.
- Numbers beside **Plugin**, **Subagents**, and **Issues** count matching events in the selected turn and view before grouping. **Detailed** counts wrapper scripts that **Compact** folds into their linked calls. Follow-up runs count separately. Zero counts are hidden.
- **Plugin** combines three types of activity. Blue **Plugin** labels mark plugin selections and other plugin tools, purple **Skill** labels mark skill activity, and teal **MCP** labels mark MCP calls. Skills and MCP calls appear even when the plugin is unknown.
- Selecting a plugin or skill does not establish that it ran. **Read requested** means the log has not confirmed that particular request. Another request for the same file can show **Instructions read**, which confirms only the read. One command can list several skills while counting as one operation.
- Pulse can pick out skill reads from multi-line commands and simple batches, including parallel reads. In a mixed script, **Read requested** can appear for a direct call even if the script stopped before reaching it. An MCP row marked **Requested** identifies a call in a script. Its outcome stays unconfirmed until the log provides separate evidence. Expanding the row shows the parent script.
- Expand **Subagents** to see separate timers and follow-up runs. The group counts each agent once, using its latest run.
- Select **Issues** to see failed, interrupted, and waiting events, even inside collapsed groups. Switching views or filtering leaves the overview counts unchanged.
- Scroll up or use **Turn** to review history. **Jump to latest** moves to the newest event in the selected turn. **Follow latest** switches to the current turn and clears the filter.
- Pause updates or close the panel at any time. Reopen it to catch up.

Pulse reads local logs and shows event summaries. It stops if it cannot verify the thread. Remote, cloud, and archived sessions are unsupported.

## Manage Pulse

<details>
<summary>Move an existing installation to pulse@pulse</summary>

If `codex plugin list --marketplace pulse-local` shows `codex-pulse@pulse-local`, close Pulse and switch to the new names once. Both the marketplace and the plugin are now named `pulse`. The GitHub repository is unchanged.

```sh
codex plugin remove codex-pulse@pulse-local
codex plugin marketplace remove pulse-local
codex plugin marketplace add ai-x-builder/codex-pulse
codex plugin add pulse@pulse
```

</details>

<details>
<summary>Update or uninstall</summary>

Both methods install `pulse@pulse`. To update Pulse, fetch the latest marketplace revision and refresh the installed plugin with the Codex CLI.

```sh
codex plugin marketplace upgrade pulse
codex plugin add pulse@pulse
```

To uninstall, close the panel and run `codex plugin remove pulse@pulse`. To remove the marketplace too, run `codex plugin marketplace remove pulse`. Your conversations stay intact.

</details>

<details>
<summary>Troubleshoot installation or missing events</summary>

- If **the marketplace name is taken**, check `codex plugin marketplace list`. If `pulse` points to an obsolete source, run `codex plugin marketplace remove pulse` and repeat the [quick start](#quick-start).
- If **Pulse is missing**, check `codex plugin list --marketplace pulse`. If Pulse is enabled, let running tasks finish before restarting the desktop app.
- If **the server fails to start**, check `codex mcp list`. The `pulse` server should run Node.js with a path ending in `dist/server.mjs`.
- If **the timeline is empty**, select **(latest)** and **All**, then resume updates. If Codex reports a thread ID error, reopen Pulse in that local conversation.
- If **a skill or plugin is missing**, check whether the parent thread recorded a selection or call. Pulse ignores names in chat text, does not follow child logs and cannot identify every dynamic script.
- If **the previous UI is still visible** after an update, check the footer once Pulse connects. Version 0.1.0 has no version label. If the label is missing or differs from the installed version, let active tasks finish before restarting the desktop app.

</details>

[Architecture and development](ARCHITECTURE.md) · [Agent guide](AGENTS.md) · [MIT license](LICENSE)
