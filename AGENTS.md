# AGENTS.md

Primary instructions for coding agents working in **built-by-agents**. This is the canonical,
vendor-neutral instruction file; `CLAUDE.md` is a symlink to it.

## What this repo is

A multi-agent plugin / extension (**Claude Code**, **Antigravity**, and **Gemini CLI**) that
scaffolds a self-updating "Built by agents" section into any repo's `README.md`. The section
reports that repo's own coding-agent footprint (tokens, active time, turns, tool calls,
models) read from local **Claude Code, Codex, Gemini CLI, and Antigravity** logs.

It is small and documentation-heavy: one Bun/TypeScript generator, a git hook, a Skill,
tests, and manifests. There is no application server and no external API.

## Stack & tooling

- **Runtime**: [Bun](https://bun.sh) — the generator uses Bun-only APIs (`Bun.Glob`,
  `Bun.file`, `Bun.write`, `bun:sqlite`). It is **not** Node-compatible.
- **Language**: TypeScript (executed directly by Bun; no build step, no transpile).
- **No `package.json`** in this repo — commands are run directly against the `.ts` files.
- **Packaging**:
  - Claude Code: `.claude-plugin/marketplace.json` + `plugins/built-by-agents/.claude-plugin/plugin.json`
  - Antigravity: `plugins/built-by-agents/plugin.json`
  - Gemini CLI: `gemini-extension.json` (root + `plugins/built-by-agents/`) + `skills` symlink

## Commands

```sh
# Run the unit & characterization test suite (also checks asset <-> dogfood sync and manifests).
bun test scripts/usage-self.test.ts

# Run the generator (rewrites the README "Built by agents" block in place).
# No-ops cleanly when this machine has no local agent logs for this repo.
bun run scripts/usage-self.ts

# Validate the Antigravity plugin manifest and bundled skill.
agy plugin validate plugins/built-by-agents
```

## Structure

```
.claude-plugin/marketplace.json          # Claude Code marketplace catalog
AGENTS.md                                # canonical agent instructions
CLAUDE.md -> AGENTS.md                   # Claude Code instruction bridge
gemini-extension.json                    # Gemini CLI extension manifest (repo root)
skills -> plugins/built-by-agents/skills # root skill symlink for Gemini CLI URL installs
plugins/built-by-agents/
  .claude-plugin/plugin.json             # Claude Code plugin manifest
  plugin.json                            # Antigravity plugin manifest
  gemini-extension.json                  # Gemini CLI extension manifest
  skills/built-by-agents/
    SKILL.md                             # the scaffold procedure
    assets/
      usage-self.ts                      # Bun generator (copied into target repos)
      pre-commit                         # git hook (copied into target repos)
scripts/
  usage-self.ts                          # this repo's own copy (dogfood)
  usage-self.test.ts                     # Bun unit & characterization tests
.githooks/pre-commit                     # this repo's own copy (dogfood, patched)
docs/superpowers/                        # design specs & implementation plans
```

## Critical convention — the asset ↔ root mirror & manifest parity

The repo **dogfoods its own plugin**, so mirrored files must stay in sync:

| Source of truth (shipped to users) | Dogfood / root copy |
|---|---|
| `plugins/.../assets/usage-self.ts` | `scripts/usage-self.ts` — **byte-identical** |
| `plugins/.../assets/pre-commit` | `.githooks/pre-commit` — **patched** |
| `plugins/built-by-agents/gemini-extension.json` | `gemini-extension.json` — **identical**, version-matched across all manifests |

- `usage-self.ts`: the two copies are identical (enforced by `scripts/usage-self.test.ts`).
  **Edit the asset, then copy it to `scripts/`** (or vice-versa) — never let them drift.
- `pre-commit`: the dogfood copy differs by exactly one line. The asset calls
  `bun run --silent usage:self` (an npm script); since this repo has no `package.json`, the
  root hook calls `bun run --silent scripts/usage-self.ts` directly. Preserve that one-line
  difference when updating either.

## Conventions

- TypeScript, 2-space indent, double quotes, semicolons (match `usage-self.ts`).
- Keep files small and single-purpose (`usage-self.ts` stays ~500 LOC).
- The generator is **read-only** against agent logs/DBs and makes **no network calls**.
  Preserve both properties — they are load-bearing safety guarantees stated in the README
  and SKILL.

## Safe to run

`bun test scripts/usage-self.test.ts`, `bun run scripts/usage-self.ts`, and all read-only
git/inspection commands are safe and side-effect-light (the generator only rewrites the
marked block in `README.md`).

**Do not** run `git config core.hooksPath …` on a user's behalf — the design deliberately
leaves enabling the hook to the human (it could clobber an existing husky/lefthook setup).
