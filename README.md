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
codex plugin add codex-pulse@pulse-local
```

After either install, open a local conversation and choose **New tab → Open → … → Pulse** on the right. Use **Customize** to pin it.

## Read the timeline

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/preview-dark.webp">
  <img src="docs/images/preview-light.webp" alt="Sample timeline showing two subagents, a failed command, and a running command" width="320">
</picture>

Pulse loads the thread's history and checks for updates about once a second while visible.

- Select **Issues** to find failed, interrupted, or waiting steps. Expand a row for timing and status details.
- Use the **Turn** dropdown to review earlier turns. Choose **(latest)** and **All** to follow current activity again.
- Scroll up to hold your place, even when a new turn starts. **Jump to latest** returns to the newest event in the selected turn. Choose **(latest)** in the dropdown to follow new turns again.
- Pause updates or close the panel at any time. Reopen it to catch up.

Pulse reads local logs and shows event summaries. It stops if it cannot verify the thread. Remote, cloud, and archived sessions are unsupported.

## Manage Pulse

<details>
<summary>Update or uninstall</summary>

Both methods install `codex-pulse@pulse-local`. To update Pulse, fetch the latest marketplace revision and refresh the installed plugin with the Codex CLI.

```sh
codex plugin marketplace upgrade pulse-local
codex plugin add codex-pulse@pulse-local
```

To uninstall, close the panel and run `codex plugin remove codex-pulse@pulse-local`. To remove the marketplace too, run `codex plugin marketplace remove pulse-local`. Your conversations stay intact.

</details>

<details>
<summary>Troubleshoot installation or missing events</summary>

- If **the marketplace name is taken**, check `codex plugin marketplace list`. If `pulse-local` points to an obsolete source, run `codex plugin marketplace remove pulse-local` and repeat the [quick start](#quick-start).
- If **Pulse is missing**, check `codex plugin list --marketplace pulse-local`. If Pulse is enabled, let running tasks finish before restarting the desktop app.
- If **the server fails to start**, check `codex mcp list`. The `pulse` server should run Node.js with a path ending in `dist/server.mjs`.
- If **the timeline is empty**, select **(latest)** and **All**, then resume updates. If Codex reports a thread ID error, reopen Pulse in that local conversation.

</details>

[Architecture and development](ARCHITECTURE.md) · [Agent guide](AGENTS.md) · [MIT license](LICENSE)
