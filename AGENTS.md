# Working on Codex Pulse

Pulse is a read-only MCP app for local Codex threads on macOS. See [README.md](README.md) for the user workflow and [ARCHITECTURE.md](ARCHITECTURE.md) for runtime behavior.

## Where to edit

- Work in `app/src/server/` for MCP tools, session binding, and log processing. Edit `app/src/panel/` for the React UI. Keep user-facing text and documentation in English.
- When changing the wire format, update the shared schemas in `app/src/shared/protocol.ts` and the corresponding tests together. Check validation and error handling in `app/src/server/session.ts` and `app/src/panel/feed.ts`.
- Edit source files and run the build to regenerate `plugins/codex-pulse/dist/`. Include changed bundles and license notices with the source so users can install without npm.
- Distribute Pulse through the GitHub marketplace at `ai-x-builder/codex-pulse`. The catalog in `.agents/plugins/marketplace.json` names both the marketplace and plugin `pulse` and resolves the plugin relative to the repository root.
- For a version bump, update `app/package.json`, `app/package-lock.json`, and `plugins/codex-pulse/plugin.json` together.

## Behavior to preserve

- Opening, refreshing, pausing, and closing Pulse must never send chat messages, create turns, or control a running task. Keep both tools read-only and app-only.
- Validate the host's thread metadata on every call. Never accept thread IDs or file paths from the panel, guess a session from its directory or recency, or reuse another thread's cursor.
- Treat logs as untrusted input. Return only allowlisted summaries in `_meta.pulse`. Keep real session data out of diagnostics, fixtures, and screenshots. Never execute logged code.
- Use explicit evidence for outcomes. A skill read alone cannot establish execution. Pair calls within their turn and use only the parent log for subagent activity.

## Verification

Run npm commands inside `app/`. The [development workflow](ARCHITECTURE.md#development-workflow) covers setup and the full suite.

- For parser changes, run `npm test`. For server or UI changes, rebuild before running individual integration or browser tests.
- For marketplace changes, run `node app/tests/e2e/repository.mjs` from the repository root. This uses a temporary Git source to test the GitHub commands before publication.
- Use synthetic data and disposable `HOME`, `CODEX_HOME`, and workspace directories for experiments. Keep the user's client and existing sessions untouched unless explicitly authorized.
- Report what ran and what remains unverified. Distinguish CLI and SDK checks from desktop menu, pinning, and thread-switching checks.
