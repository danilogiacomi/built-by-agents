# Gemini CLI & Antigravity Support — Design Spec

**Date:** 2026-11-28
**Status:** Approved

## Intent & Why

Extend `built-by-agents` from a Claude Code / Codex tool into a four-agent tool supporting **Claude Code, Codex, Gemini CLI, and Antigravity** — both when installing/invoking the skill to scaffold a repository and when computing a repository's local coding-agent footprint in `README.md`.

## Goals, Non-Goals, and Anti-Goals

- **Goals**
  - Parse local **Gemini CLI** session logs (`.jsonl` with per-message updates/patches/rewinds, subagent `.jsonl` files, and legacy `.json` files) matched to `repoPath`.
  - Parse local **Antigravity** conversation transcripts (`transcript.jsonl`) matched to `repoPath` via `conversation_summaries.db` (including child subagent conversations).
  - Package manifests so **Claude Code**, **Antigravity (`agy`)**, and **Gemini CLI (`gemini extensions`)** can all install and validate the plugin/extension from a GitHub URL or local checkout.
  - Make `SKILL.md` resolve its bundled `assets/` portably across all four harnesses.
  - Add `bun test` characterization tests covering all four log aggregators and section rendering/replacement.
- **Non-Goals**
  - Node.js runtime support (the generator remains Bun-only).
  - Querying live language-server RPCs or external APIs.
- **Anti-Goals**
  - Writing to, locking, or mutating any agent's logs or SQLite database (all log/DB access must be strictly read-only and fail-open on missing/locked files so git commits never block).
  - Letting `plugins/built-by-agents/skills/built-by-agents/assets/usage-self.ts` and `scripts/usage-self.ts` drift out of byte-for-byte sync.

## Constraints

- Zero npm dependencies and no `package.json` required in this repository.
- Keep `usage-self.ts` small, single-file, and readable (~450–500 LOC ceiling), matching existing style (2-space indent, double quotes, semicolons).
- Never run `git config core.hooksPath …` automatically on a user's behalf.

## Packaging Approaches Considered

1. **Selected — Keep `plugins/built-by-agents/` + root `gemini-extension.json` & `skills` symlink**
   - Add `plugins/built-by-agents/plugin.json` (Antigravity native manifest) and `plugins/built-by-agents/gemini-extension.json` alongside `.claude-plugin/plugin.json`.
   - Add root `gemini-extension.json` and a git-tracked symlink `skills -> plugins/built-by-agents/skills` (matching the repo's `CLAUDE.md -> AGENTS.md` bridge).
   - *Trade-off:* Adds two small entries at repo root, in exchange for working out-of-the-box with `gemini extensions install <github-url>`, `agy plugin install`, and Claude Code marketplaces while preserving the `plugins/<name>/` layout.
2. **Flatten to repo root**
   - Move `skills/` to root and set `"source": "./"` in `.claude-plugin/marketplace.json`.
   - *Rejected:* Drops the multi-plugin marketplace structure in `plugins/`.
3. **Subfolder manifests only**
   - Put manifests only under `plugins/built-by-agents/`.
   - *Rejected:* `gemini extensions install <github-url>` clones the repo root and does not read `marketplace.json`, so GitHub-URL installs in Gemini CLI would fail.

## Technical Design

### 1. Multi-Agent Manifests & Skill Portability (User-chosen Option 1 + Builder Calls)

- `plugins/built-by-agents/plugin.json` *(Builder call)*: Antigravity-valid manifest (`name`, `displayName`, `version`, `description`, `author`, `homepage`, `repository`) restricted to fields accepted by `agy plugin validate`.
- `plugins/built-by-agents/gemini-extension.json` and root `gemini-extension.json` *(Builder call)*: Gemini CLI extension manifest (`name: "built-by-agents"`, `version: "0.2.0"`, `description`), bump `.claude-plugin/{plugin,marketplace}.json` to `0.2.0` to match.
- Root `skills` symlink → `plugins/built-by-agents/skills` so Gemini CLI discovers `skills/built-by-agents/SKILL.md` when installed from the repo root.
- `SKILL.md` asset resolution *(Builder call)*:
  1. Resolve `./assets` relative to the `SKILL.md` file just loaded by the agent (works natively in Antigravity, Gemini CLI, Codex, and Claude Code).
  2. Fall back to `$CLAUDE_PLUGIN_ROOT/skills/built-by-agents/assets` if set.
  3. Fall back to searching `~/.gemini/config/plugins`, `~/.gemini/extensions`, and `~/.claude/plugins` for `*built-by-agents/skills/built-by-agents/assets`.

### 2. Log Aggregation in `usage-self.ts` *(Builder Calls)*

- **`mergeStats(sources: Array<{ stats: UsageStats; tsMs: number[] }>)`**: Generalize from 2 arguments to a variadic/array merge across Claude Code, Codex, Gemini CLI, and Antigravity.
- **`aggregateGemini(contents: string[], expectedProjectHash?: string)`**:
  - Directory resolution in `main()`: check `$GEMINI_CLI_HOME` (default `homedir()`) under `.gemini` (and `.cache/.gemini` if present). Resolve candidate project temp dirs under `tmp/` via:
    1. `projects.json` (`projects[repoPath]` slug),
    2. `sha256(repoPath)` legacy hash dir, and
    3. any `tmp/*/.project_root` matching `repoPath`.
  - Read `chats/session-*.{jsonl,json}` and subagent `chats/*/*.{jsonl,json}` in matched project dirs.
  - Support both JSONL (tracking messages in a `Map<id, msg>` to handle token-update re-pushes, `$patch` `removeIds` / `toolCalls`, and `$rewindTo`, verifying `projectHash` when present) and legacy single-JSON `{ projectHash, messages: [...] }`.
  - For each final `type === "gemini"` message:
    - `assistantTurns++`, `toolCalls += msg.toolCalls?.length ?? 0`, collect `msg.model` and `msg.timestamp`.
    - Token mapping (matching Google `usageMetadata` where `input` includes `cached`):
      - `cacheRead += tokens.cached ?? 0`
      - `inputTokens += Math.max(0, (tokens.input ?? 0) - (tokens.cached ?? 0)) + (tokens.tool ?? 0)`
      - `outputTokens += (tokens.output ?? 0) + (tokens.thoughts ?? 0)`
  - Agent label: `"Gemini CLI"`.
- **`aggregateAntigravity(contents: string[])` + workspace discovery**:
  - App data root in `main()`: `$ANTIGRAVITY_APP_DATA_DIR` ?? `~/.gemini/antigravity`.
  - Query `conversation_summaries.db` read-only via `bun:sqlite` (`new Database(dbPath, { readonly: true })`, wrapped in `try/catch` so missing/locked DB is a silent no-op):
    - Find `conversation_id`s where `workspace_uris` (JSON array of `file://` URIs) contains `repoPath` (normalized via `fileURLToPath`).
    - Transitively include child subagent conversations via `parent_conversation_id` / `conversation_parents`.
  - Read `brain/<conversation_id>/.system_generated/logs/transcript.jsonl` for matched IDs.
  - For each line: collect `created_at` timestamps; on `source === "MODEL"` and `type === "PLANNER_RESPONSE"`, increment `assistantTurns`, add `input_tokens` (already uncached in Antigravity transcripts), `cache_read_tokens` → `cacheRead`, `output_tokens` → `outputTokens`, `tool_calls.length` → `toolCalls`, and `model`.
  - Agent label: `"Antigravity"`.
- **Rendered prose (`renderSection`)**: Update the intro sentence from `(Claude Code transcripts and Codex rollouts)` to `(Claude Code, Codex, Gemini CLI, and Antigravity)` so it accurately describes all supported sources.
- **Asset ↔ Dogfood mirror**: Copy updated `assets/usage-self.ts` byte-identically to `scripts/usage-self.ts`.

### 3. Documentation & Tests *(Builder Calls)*

- Add `scripts/usage-self.test.ts` (runnable via `bun test`) testing `aggregateClaude`, `aggregateCodex`, `aggregateGemini` (JSON + JSONL updates/rewinds), `aggregateAntigravity`, `mergeStats`, and `replaceSection`.
- Update `README.md` (install instructions for Claude Code, Antigravity `agy`, and Gemini CLI + supported log sources) and `AGENTS.md` (updated structure, test command, and multi-manifest sync note).
