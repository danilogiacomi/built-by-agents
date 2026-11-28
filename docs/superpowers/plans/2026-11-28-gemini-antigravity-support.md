# Gemini CLI & Antigravity Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable `built-by-agents` to install/run natively in Gemini CLI and Antigravity and aggregate local Gemini CLI and Antigravity session logs alongside Claude Code and Codex.

**Architecture:** Extend the single-file Bun generator (`assets/usage-self.ts`, mirrored byte-identically to `scripts/usage-self.ts`) with pure `aggregateGemini` and `aggregateAntigravity` parsers plus read-only project/conversation discovery helpers (`projects.json` / `.project_root` / SHA-256 for Gemini CLI; read-only `bun:sqlite` on `conversation_summaries.db` for Antigravity), merged via a variadic `mergeStats(...sources)`. Add native Antigravity (`plugin.json`) and Gemini CLI (`gemini-extension.json` + root `skills` symlink) manifests and make `SKILL.md` resolve `assets/` relative to itself first.

**Tech Stack:** Bun (`Bun.Glob`, `Bun.file`, `Bun.write`, `bun:sqlite`, `bun:test`), TypeScript, Node built-ins (`node:crypto`, `node:os`, `node:path`, `node:url`).

**Spec:** `docs/superpowers/specs/2026-11-28-gemini-antigravity-support-design.md`

## Global Constraints

- Zero npm dependencies and no `package.json` in this repository.
- Generator is strictly read-only against agent logs/DBs and makes zero network calls; missing or unreadable log dirs/DBs must fail open silently and never block a commit.
- `plugins/built-by-agents/skills/built-by-agents/assets/usage-self.ts` and `scripts/usage-self.ts` must remain byte-identical.
- `.githooks/pre-commit` keeps its single-line dogfood diff (`bun run --silent scripts/usage-self.ts` vs `bun run --silent usage:self`).
- TypeScript style: 2-space indent, double quotes, semicolons; keep `usage-self.ts` under ~500 LOC.
- Never run `git config core.hooksPath …` automatically.

## Review Focus

1. **Gemini CLI JSONL message re-pushes, `$patch` removals, and `$rewindTo` truncations:** `ChatRecordingService` writes a `type: "gemini"` message first with `tokens: null` and appends the same message `id` again once `tokens` arrive — `aggregateGemini` must deduplicate by message `id` (and honor `$patch.removeIds` + `$rewindTo`) so turns and tool calls are never double-counted.
2. **Gemini CLI `tokens: null` on interrupted turns or `cached > input` edge records:** `aggregateGemini` must clamp `Math.max(0, input - cached)` without producing negative `inputTokens`, count `tokens: null` turns without crashing, and only push `"Gemini CLI"` to `agents` when `totalTokens > 0`.
3. **Antigravity URL-encoded `workspace_uris` (spaces/Unicode, trailing slashes) and nested subagent conversations (`workspace_uris: "[]"` with `parent_conversation_id`):** `antigravityConversationIds` must decode `file://` URIs via `fileURLToPath`, strip trailing slashes, and transitively include child/grandchild conversations via `parent_conversation_id` and `conversation_parents`.
4. **Missing, unreadable, or corrupt `conversation_summaries.db` in CI or fresh clones:** `antigravityConversationIds` must catch all SQLite/filesystem errors and return `[]` cleanly.
5. **Drift between `assets/usage-self.ts` and `scripts/usage-self.ts` or across manifest `version` fields:** automated tests must assert byte-identity of the two `.ts` files and version parity (`"0.2.0"`) across all four manifests.

---

### Task 1: Characterization Tests, Variadic `mergeStats`, and Gemini CLI Log Aggregation

**Files:**
- Create: `scripts/usage-self.test.ts`
- Modify: `plugins/built-by-agents/skills/built-by-agents/assets/usage-self.ts`
- Modify: `scripts/usage-self.ts` (copy from `assets/usage-self.ts`)

**Interfaces:**
- Consumes: existing `UsageStats`, `aggregateClaude`, `aggregateCodex`, `renderSection`, `replaceSection`
- Produces:
  - `mergeStats(...sources: Array<{ stats: UsageStats; tsMs: number[] }>): UsageStats`
  - `geminiProjectHash(repoPath: string): string`
  - `geminiProjectDirs(repoPath: string, geminiRoot?: string): Promise<string[]>`
  - `aggregateGemini(contents: string[], expectedProjectHash?: string): { stats: UsageStats; tsMs: number[] }`

- [ ] **Step 1: Write failing unit & characterization tests in `scripts/usage-self.test.ts`**

Create `scripts/usage-self.test.ts` using `bun:test` (`describe`, `expect`, `test`) with `mkdtemp`/`rm` temp fixtures covering:
- Existing behavior characterization: `aggregateClaude`, `aggregateCodex` (matching vs non-matching `cwd`), `replaceSection` (updating markers vs inserting before `## License`), and byte-identity between `assets/usage-self.ts` and `scripts/usage-self.ts`.
- `mergeStats` with 3+ sources combining tokens, deduplicating `models`/`agents`, and computing `firstDate`/`lastDate`.
- `aggregateGemini` on legacy `.json` (`{ projectHash, messages: [{ id: "m1", type: "gemini", timestamp: "2026-11-28T06:00:00Z", model: "gemini-2.5-pro", toolCalls: [{ id: "t1" }], tokens: { input: 1000, output: 200, cached: 700, thoughts: 50, tool: 30, total: 1280 } }] }`): expects `inputTokens: 330`, `outputTokens: 250`, `cacheRead: 700`, `totalTokens: 1280`, `assistantTurns: 1`, `toolCalls: 1`, `models: ["gemini-2.5-pro"]`, `agents: ["Gemini CLI"]`.
- `aggregateGemini` on `.jsonl` with Review Focus #1 & #2: header `{ sessionId, projectHash }` (skipping mismatched `expectedProjectHash`), message `"m1"` pushed first with `tokens: null` then re-pushed with `tokens` (expects `assistantTurns === 1`, not `2`), a message `"m2"` removed via `{ $patch: { removeIds: ["m2"] } }`, messages `"m3"`/`"m4"` truncated via `{ $rewindTo: "m3" }`, and an interrupted turn with `tokens: null` + `cached > input` clamping cleanly at `0`.
- `geminiProjectDirs(repoPath, tmpGeminiRoot)` resolving project temp dirs from `projects.json` (`{ projects: { [repoPath]: "my-slug" } }`), `tmp/<sha256(repoPath)>`, and `tmp/other/.project_root` containing `repoPath` (deduplicated).

- [ ] **Step 2: Run `bun test` to verify failure**

Run: `bun test scripts/usage-self.test.ts`
Expected: FAIL (`aggregateGemini` / `geminiProjectHash` / `geminiProjectDirs` not exported, `mergeStats` arity mismatch).

- [ ] **Step 3: Implement variadic `mergeStats` and Gemini CLI functions in `assets/usage-self.ts` and sync `scripts/usage-self.ts`**

In `plugins/built-by-agents/skills/built-by-agents/assets/usage-self.ts`:
- Change `mergeStats(...sources: Array<{ stats: UsageStats; tsMs: number[] }>): UsageStats` to fold any number of sources.
- Export `geminiProjectHash(repoPath: string): string` (`createHash("sha256").update(repoPath).digest("hex")` from `node:crypto`).
- Export `geminiProjectDirs(repoPath: string, geminiRoot = join(process.env.GEMINI_CLI_HOME ?? homedir(), ".gemini")): Promise<string[]>` checking `projects.json`, `join(geminiRoot, "tmp", geminiProjectHash(repoPath))`, and `tmp/*/.project_root` (trimmed exact match to `repoPath`), returning existing/candidate `tmp/<id>` paths deduplicated.
- Export `aggregateGemini(contents: string[], expectedProjectHash?: string)` parsing both single-JSON (`messages` array) and JSONL (header metadata `projectHash` check when `expectedProjectHash` is provided; `Map<string, Record<string, unknown>>` keyed by message `id` supporting re-pushes, `$patch.updates` toolCalls, `$patch.removeIds`, and `$rewindTo` deleting from the target `id` onward).
- Copy `plugins/built-by-agents/skills/built-by-agents/assets/usage-self.ts` → `scripts/usage-self.ts`.

- [ ] **Step 4: Run `bun test` to verify all Task 1 tests pass**

Run: `bun test scripts/usage-self.test.ts`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit Task 1**

```bash
git add scripts/usage-self.test.ts scripts/usage-self.ts plugins/built-by-agents/skills/built-by-agents/assets/usage-self.ts
git commit -m "feat: add characterization tests and Gemini CLI log aggregation"
```

---

### Task 2: Antigravity Log Aggregation, SQLite Workspace Discovery, and `main()` Wiring

**Files:**
- Modify: `scripts/usage-self.test.ts`
- Modify: `plugins/built-by-agents/skills/built-by-agents/assets/usage-self.ts`
- Modify: `scripts/usage-self.ts` (copy from `assets/usage-self.ts`)

**Interfaces:**
- Consumes: `UsageStats`, `mergeStats`, `geminiProjectHash`, `geminiProjectDirs`, `aggregateGemini` from Task 1
- Produces:
  - `antigravityConversationIds(dbPath: string, repoPath: string): Promise<string[]>`
  - `aggregateAntigravity(contents: string[]): { stats: UsageStats; tsMs: number[] }`

- [ ] **Step 1: Add failing Antigravity + `renderSection` tests to `scripts/usage-self.test.ts`**

Add tests in `scripts/usage-self.test.ts` covering:
- `aggregateAntigravity` on `transcript.jsonl` lines (`USER_INPUT`, `PLANNER_RESPONSE` with `created_at`, `model: "gemini-4-carbon-medium"`, `input_tokens: 23521`, `cache_read_tokens: 10000`, `output_tokens: 503`, `tool_calls: [{ name: "read_file" }, { name: "edit_file" }]`, and `GENERIC` tool responses): expects `inputTokens: 23521`, `cacheRead: 10000`, `outputTokens: 503`, `totalTokens: 34024`, `assistantTurns: 1`, `toolCalls: 2`, `models: ["gemini-4-carbon-medium"]`, `agents: ["Antigravity"]`.
- `antigravityConversationIds` against a temporary SQLite DB (`bun:sqlite`) exercising Review Focus #3 & #4:
  - Matches root conversation when `workspace_uris` has URL-encoded spaces (`file:///tmp/my%20repo`) or trailing slash (`file:///tmp/my%20repo/`).
  - Transitively includes child (`parent_conversation_id = root`) and grandchild (via `conversation_parents` or `parent_conversation_id = child`) even when their `workspace_uris` is `"[]"`.
  - Excludes unrelated conversations (`["file:///tmp/other"]`).
  - Returns `[]` without throwing when `dbPath` does not exist or contains non-SQLite bytes.
- `renderSection` mentions `(Claude Code, Codex, Gemini CLI, and Antigravity)`.

- [ ] **Step 2: Run `bun test` to verify failure**

Run: `bun test scripts/usage-self.test.ts`
Expected: FAIL (`aggregateAntigravity` / `antigravityConversationIds` missing, `renderSection` copy mismatch).

- [ ] **Step 3: Implement Antigravity functions, update `renderSection` + `main()`, and sync `scripts/usage-self.ts`**

In `plugins/built-by-agents/skills/built-by-agents/assets/usage-self.ts`:
- Export `antigravityConversationIds(dbPath: string, repoPath: string): Promise<string[]>`:
  - Dynamically load `bun:sqlite` (`await import("bun:sqlite" as string)`) and open `new Database(dbPath, { readonly: true })` inside `try / finally` (`db.close()`), catching any error and returning `[]`.
  - Normalize `repoPath` (strip trailing `/` except root) and compare against each URI in `JSON.parse(workspace_uris)` converted via `fileURLToPath`.
  - Walk `parent_conversation_id` on `conversation_summaries` (and `conversation_parents` if present) to fixed point so nested subagent conversations are included.
- Export `aggregateAntigravity(contents: string[])`: parse JSONL lines, push `Date.parse(created_at)` to `tsMs`, and for `source === "MODEL" && type === "PLANNER_RESPONSE"` accumulate `assistantTurns`, `inputTokens` (`input_tokens`), `cacheRead` (`cache_read_tokens`), `outputTokens` (`output_tokens`), `toolCalls` (`Array.isArray(tool_calls) ? tool_calls.length : 0`), and `models` (`model`), pushing `"Antigravity"` to `agents` when `totalTokens > 0`.
- Update `renderSection` lines 235–236 from `(Claude Code transcripts and Codex rollouts)` to `(Claude Code, Codex, Gemini CLI, and Antigravity)`.
- Update `main()` to:
  - Resolve Gemini CLI dirs via `geminiProjectDirs(repoPath)` (checking `.cache/.gemini` as well when present), globbing `chats/**/*.{jsonl,json}` across matched dirs into `aggregateGemini(files, geminiProjectHash(repoPath))`.
  - Resolve Antigravity app data dir (`process.env.ANTIGRAVITY_APP_DATA_DIR ?? join(homedir(), ".gemini", "antigravity")`), look up `antigravityConversationIds(join(agyRoot, "conversation_summaries.db"), repoPath)`, read `brain/<id>/.system_generated/logs/transcript.jsonl` for each matched ID, and pass to `aggregateAntigravity`.
  - Merge all four via `mergeStats(claude, codex, gemini, antigravity)`.
- Copy `plugins/built-by-agents/skills/built-by-agents/assets/usage-self.ts` → `scripts/usage-self.ts`.

- [ ] **Step 4: Run `bun test` to verify all tests pass**

Run: `bun test scripts/usage-self.test.ts`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit Task 2**

```bash
git add scripts/usage-self.test.ts scripts/usage-self.ts plugins/built-by-agents/skills/built-by-agents/assets/usage-self.ts
git commit -m "feat: add Antigravity transcript aggregation and workspace DB lookup"
```

---

### Task 3: Multi-Agent Plugin Manifests, Portable `SKILL.md`, and Documentation

**Files:**
- Create: `plugins/built-by-agents/plugin.json`
- Create: `plugins/built-by-agents/gemini-extension.json`
- Create: `gemini-extension.json`
- Create: `skills` (symlink → `plugins/built-by-agents/skills`)
- Modify: `plugins/built-by-agents/.claude-plugin/plugin.json`
- Modify: `.claude-plugin/marketplace.json`
- Modify: `plugins/built-by-agents/skills/built-by-agents/SKILL.md`
- Modify: `README.md`
- Modify: `AGENTS.md`
- Modify: `scripts/usage-self.test.ts`

**Interfaces:**
- Consumes: completed `usage-self.ts` from Task 2
- Produces: valid Claude Code, Antigravity (`agy plugin validate`), and Gemini CLI (`gemini-extension.json` + `skills` symlink) manifests at version `"0.2.0"`

- [ ] **Step 1: Add failing manifest & packaging checks to `scripts/usage-self.test.ts`**

Add a `describe("plugin packaging")` block in `scripts/usage-self.test.ts` asserting:
- `.claude-plugin/marketplace.json`, `plugins/built-by-agents/.claude-plugin/plugin.json`, `plugins/built-by-agents/plugin.json`, `plugins/built-by-agents/gemini-extension.json`, and root `gemini-extension.json` all exist, parse as JSON, and share `version: "0.2.0"` and `name: "built-by-agents"` (for plugin/extension manifests).
- `skills/built-by-agents/SKILL.md` resolves via the root `skills` symlink to the exact same content as `plugins/built-by-agents/skills/built-by-agents/SKILL.md`.

- [ ] **Step 2: Run `bun test` to verify failure**

Run: `bun test scripts/usage-self.test.ts`
Expected: FAIL (`plugins/built-by-agents/plugin.json` / `gemini-extension.json` / `skills` missing).

- [ ] **Step 3: Create manifests + `skills` symlink, update `SKILL.md`, `README.md`, and `AGENTS.md`**

- Create `plugins/built-by-agents/plugin.json`:
  ```json
  {
    "name": "built-by-agents",
    "displayName": "Built by Agents",
    "version": "0.2.0",
    "description": "Scaffold a self-updating 'Built by agents' README section into any repo from local Claude Code, Codex, Gemini CLI, and Antigravity logs.",
    "author": { "name": "Danilo Giacomi", "url": "https://github.com/danilogiacomi" },
    "homepage": "https://github.com/danilogiacomi/built-by-agents",
    "repository": "https://github.com/danilogiacomi/built-by-agents"
  }
  ```
- Create `plugins/built-by-agents/gemini-extension.json` and identical root `gemini-extension.json`:
  ```json
  {
    "name": "built-by-agents",
    "version": "0.2.0",
    "description": "Scaffold a self-updating 'Built by agents' README section into any repo from local Claude Code, Codex, Gemini CLI, and Antigravity logs."
  }
  ```
- Update `plugins/built-by-agents/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` to `version: "0.2.0"` and multi-agent descriptions.
- Create symlink `ln -s plugins/built-by-agents/skills skills`.
- Update `plugins/built-by-agents/skills/built-by-agents/SKILL.md`:
  - Update frontmatter `description` and `Notes` to list Claude Code, Codex, Gemini CLI, and Antigravity.
  - Update `Bundled assets` resolution order:
    1. `./assets` next to the loaded `SKILL.md` file itself.
    2. `$CLAUDE_PLUGIN_ROOT/skills/built-by-agents/assets` if `$CLAUDE_PLUGIN_ROOT` is set.
    3. Search `~/.gemini/config/plugins`, `~/.gemini/extensions`, and `~/.claude/plugins` for `*built-by-agents/skills/built-by-agents/assets`.
- Update `README.md` (`Install`, `Use`, `Layout`) to cover Claude Code, Antigravity (`agy plugin install`), and Gemini CLI (`gemini extensions install`), and update `AGENTS.md` (`What this repo is`, `Commands` with `bun test`, `Structure`, and manifest sync notes).

- [ ] **Step 4: Run `bun test` and `agy plugin validate`**

Run: `bun test && agy plugin validate plugins/built-by-agents --json`
Expected: all `bun test` assertions PASS and `agy plugin validate` exits 0 with 0 errors and `"skills": 1`.

- [ ] **Step 5: Commit Task 3**

```bash
git add .claude-plugin/marketplace.json gemini-extension.json skills plugins/built-by-agents/ README.md AGENTS.md scripts/usage-self.test.ts docs/superpowers/
git commit -m "feat: package plugin for Antigravity and Gemini CLI and update docs"
```
