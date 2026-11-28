#!/usr/bin/env bun
// Regenerate the "Built by agents" section of README.md from this repo's own
// local agent logs (Claude Code transcripts + Codex rollouts whose cwd matches).
//
//   bun run usage:self      # or: bun run scripts/usage-self.ts
//
// The section lives between the START/END markers below. If no local logs are
// found (e.g. a fresh clone or CI), the existing section is left untouched so
// the script is safe to run anywhere — including from the pre-commit hook.

import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const START = "<!-- usage:self:start -->";
export const END = "<!-- usage:self:end -->";

export interface UsageStats {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreation: number;
  cacheRead: number;
  activeSeconds: number;
  wallSeconds: number;
  assistantTurns: number;
  toolCalls: number;
  models: string[];
  agents: string[];
  firstDate?: string;
  lastDate?: string;
}

function empty(): UsageStats {
  return {
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreation: 0,
    cacheRead: 0,
    activeSeconds: 0,
    wallSeconds: 0,
    assistantTurns: 0,
    toolCalls: 0,
    models: [],
    agents: [],
  };
}

export function hasData(s: UsageStats): boolean {
  return s.totalTokens > 0;
}

export function formatTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

export function formatDuration(seconds: number): string {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

// Sum the wall-clock span and the "active" time (consecutive gaps under 5 minutes)
// from a sorted list of epoch-millisecond timestamps.
function timeSpans(tsMs: number[]): { activeSeconds: number; wallSeconds: number } {
  if (tsMs.length < 2) return { activeSeconds: 0, wallSeconds: 0 };
  const sorted = [...tsMs].sort((a, b) => a - b);
  let active = 0;
  let prev = sorted[0] as number;
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i] as number;
    const gap = cur - prev;
    if (gap < 300_000) active += gap;
    prev = cur;
  }
  const first = sorted[0] as number;
  const last = sorted[sorted.length - 1] as number;
  return { activeSeconds: active / 1000, wallSeconds: (last - first) / 1000 };
}

function pushIsoTs(target: number[], val: unknown): void {
  if (typeof val !== "string") return;
  const ms = Date.parse(val);
  if (!Number.isNaN(ms)) target.push(ms);
}

// --- Claude Code transcripts ---

export function aggregateClaude(contents: string[]): { stats: UsageStats; tsMs: number[] } {
  const stats = empty();
  const tsMs: number[] = [];
  const models = new Set<string>();
  for (const text of contents) {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let o: Record<string, unknown>;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      pushIsoTs(tsMs, o.timestamp);
      const msg = o.message as Record<string, unknown> | undefined;
      if (o.type === "user") continue;
      if (o.type === "assistant" && msg && typeof msg === "object") {
        stats.assistantTurns++;
        const u = msg.usage as Record<string, number> | undefined;
        if (u) {
          stats.inputTokens += u.input_tokens ?? 0;
          stats.outputTokens += u.output_tokens ?? 0;
          stats.cacheCreation += u.cache_creation_input_tokens ?? 0;
          stats.cacheRead += u.cache_read_input_tokens ?? 0;
        }
        const model = msg.model;
        if (typeof model === "string" && model !== "<synthetic>") models.add(model);
        const content = msg.content;
        if (Array.isArray(content)) {
          for (const c of content) {
            if (c && typeof c === "object" && (c as { type?: string }).type === "tool_use")
              stats.toolCalls++;
          }
        }
      }
    }
  }
  stats.totalTokens =
    stats.inputTokens + stats.outputTokens + stats.cacheCreation + stats.cacheRead;
  stats.models = [...models];
  if (stats.totalTokens > 0) stats.agents.push("Claude Code");
  return { stats, tsMs };
}

// --- Codex rollouts (only sessions whose session_meta cwd matches repoPath) ---

export function aggregateCodex(
  contents: string[],
  repoPath: string,
): { stats: UsageStats; tsMs: number[] } {
  const stats = empty();
  const tsMs: number[] = [];
  let matched = false;
  for (const text of contents) {
    const lines = text.split("\n").filter((l) => l.trim());
    if (lines.length === 0) continue;
    let cwd: string | undefined;
    let lastTotals: Record<string, number> | undefined;
    const sessionTs: number[] = [];
    for (const line of lines) {
      let o: Record<string, unknown>;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      const payload = o.payload as Record<string, unknown> | undefined;
      if (o.type === "session_meta" && payload && typeof payload.cwd === "string")
        cwd = payload.cwd;
      pushIsoTs(sessionTs, o.timestamp);
      // token_count events carry the cumulative total_token_usage for the session.
      if (payload?.type === "token_count") {
        const info = payload.info as Record<string, unknown> | undefined;
        const totals = info?.total_token_usage as Record<string, number> | undefined;
        if (totals) lastTotals = totals;
      }
    }
    if (cwd !== repoPath || !lastTotals) continue;
    matched = true;
    tsMs.push(...sessionTs);
    stats.inputTokens += lastTotals.input_tokens ?? 0;
    stats.outputTokens +=
      (lastTotals.output_tokens ?? 0) + (lastTotals.reasoning_output_tokens ?? 0);
    stats.cacheRead += lastTotals.cached_input_tokens ?? 0;
  }
  stats.totalTokens =
    stats.inputTokens + stats.outputTokens + stats.cacheCreation + stats.cacheRead;
  if (matched && stats.totalTokens > 0) stats.agents.push("Codex");
  return { stats, tsMs };
}

// --- Gemini CLI sessions (.jsonl and legacy .json under ~/.gemini/tmp/<project>/chats) ---

export function geminiProjectHash(repoPath: string): string {
  return createHash("sha256").update(repoPath).digest("hex");
}

export async function geminiProjectDirs(
  repoPath: string,
  geminiRoot = join(process.env.GEMINI_CLI_HOME ?? homedir(), ".gemini"),
): Promise<string[]> {
  const tmpRoot = join(geminiRoot, "tmp");
  const candidates = new Set<string>([join(tmpRoot, geminiProjectHash(repoPath))]);
  try {
    const reg = JSON.parse(await Bun.file(join(geminiRoot, "projects.json")).text()) as {
      projects?: Record<string, unknown>;
    };
    const slug = reg.projects?.[repoPath];
    if (typeof slug === "string" && slug) candidates.add(join(tmpRoot, slug));
  } catch {
    // projects.json missing or unreadable
  }
  try {
    const glob = new Bun.Glob("*/.project_root");
    for await (const rel of glob.scan({ cwd: tmpRoot, onlyFiles: true, dot: true })) {
      const rootText = (await Bun.file(join(tmpRoot, rel)).text()).trim();
      if (rootText === repoPath) candidates.add(join(tmpRoot, dirname(rel)));
    }
  } catch {
    // tmp directory missing
  }
  const existing: string[] = [];
  for (const dir of candidates) {
    try {
      if ((await stat(dir)).isDirectory()) existing.push(dir);
    } catch {
      // candidate absent
    }
  }
  return existing;
}

export function aggregateGemini(
  contents: string[],
  expectedProjectHash?: string,
): { stats: UsageStats; tsMs: number[] } {
  const stats = empty();
  const tsMs: number[] = [];
  const models = new Set<string>();
  let anonIdx = 0;

  const applyMessage = (msg: Record<string, unknown>, sessionTs: number[]) => {
    pushIsoTs(sessionTs, msg.timestamp);
    if (msg.type !== "gemini") return;
    stats.assistantTurns++;
    if (Array.isArray(msg.toolCalls)) stats.toolCalls += msg.toolCalls.length;
    if (typeof msg.model === "string" && msg.model) models.add(msg.model);
    const tok = msg.tokens as Record<string, number> | null | undefined;
    if (tok && typeof tok === "object") {
      // In Gemini's usageMetadata, promptTokenCount (input) includes cachedContentTokenCount (cached).
      const cached = tok.cached ?? 0;
      stats.cacheRead += cached;
      stats.inputTokens += Math.max(0, (tok.input ?? 0) - cached) + (tok.tool ?? 0);
      stats.outputTokens += (tok.output ?? 0) + (tok.thoughts ?? 0);
    }
  };

  for (const raw of contents) {
    const trimmed = raw.trim();
    if (!trimmed) continue;

    // Legacy single-JSON format: { projectHash, messages: [...] }
    let parsedWhole: Record<string, unknown> | undefined;
    try {
      const candidate = JSON.parse(trimmed);
      if (candidate && typeof candidate === "object" && Array.isArray(candidate.messages))
        parsedWhole = candidate as Record<string, unknown>;
    } catch {
      // multi-line JSONL — parse line by line below
    }
    if (parsedWhole) {
      if (
        expectedProjectHash &&
        typeof parsedWhole.projectHash === "string" &&
        parsedWhole.projectHash !== expectedProjectHash
      ) {
        continue;
      }
      const sessionTs: number[] = [];
      pushIsoTs(sessionTs, parsedWhole.startTime);
      pushIsoTs(sessionTs, parsedWhole.lastUpdated);
      for (const m of parsedWhole.messages as unknown[]) {
        if (m && typeof m === "object") applyMessage(m as Record<string, unknown>, sessionTs);
      }
      tsMs.push(...sessionTs);
      continue;
    }

    // Current JSONL format: metadata header + message snapshots / $patch / $rewindTo
    let sessionHash: string | undefined;
    const sessionTs: number[] = [];
    const messagesMap = new Map<string, Record<string, unknown>>();
    for (const line of trimmed.split("\n")) {
      if (!line.trim()) continue;
      let o: Record<string, unknown>;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      pushIsoTs(sessionTs, o.startTime);
      pushIsoTs(sessionTs, o.lastUpdated);
      if (typeof o.projectHash === "string") sessionHash = o.projectHash;

      if (typeof o.$rewindTo === "string") {
        let found = false;
        const toDelete: string[] = [];
        for (const id of messagesMap.keys()) {
          if (id === o.$rewindTo) found = true;
          if (found) toDelete.push(id);
        }
        if (found) {
          for (const id of toDelete) messagesMap.delete(id);
        } else {
          messagesMap.clear();
        }
      } else if (o.$patch && typeof o.$patch === "object") {
        const patch = o.$patch as Record<string, unknown>;
        if (Array.isArray(patch.removeIds)) {
          for (const id of patch.removeIds) {
            if (typeof id === "string") messagesMap.delete(id);
          }
        }
      } else if (typeof o.type === "string") {
        const key = typeof o.id === "string" && o.id ? o.id : `__anon_${anonIdx++}`;
        messagesMap.set(key, o);
      }
    }
    if (expectedProjectHash && sessionHash && sessionHash !== expectedProjectHash) continue;
    for (const msg of messagesMap.values()) applyMessage(msg, sessionTs);
    tsMs.push(...sessionTs);
  }

  stats.totalTokens =
    stats.inputTokens + stats.outputTokens + stats.cacheCreation + stats.cacheRead;
  stats.models = [...models];
  if (stats.totalTokens > 0) stats.agents.push("Gemini CLI");
  return { stats, tsMs };
}

export function mergeStats(
  ...sources: Array<{ stats: UsageStats; tsMs: number[] }>
): UsageStats {
  const merged = empty();
  const models = new Set<string>();
  const agents = new Set<string>();
  const allTs: number[] = [];
  for (const src of sources) {
    for (const k of [
      "inputTokens",
      "outputTokens",
      "cacheCreation",
      "cacheRead",
      "assistantTurns",
      "toolCalls",
    ] as const) {
      merged[k] += src.stats[k];
    }
    for (const m of src.stats.models) models.add(m);
    for (const a of src.stats.agents) agents.add(a);
    allTs.push(...src.tsMs);
  }
  merged.totalTokens =
    merged.inputTokens + merged.outputTokens + merged.cacheCreation + merged.cacheRead;
  merged.models = [...models];
  merged.agents = [...agents];
  const spans = timeSpans(allTs);
  merged.activeSeconds = spans.activeSeconds;
  merged.wallSeconds = spans.wallSeconds;
  if (allTs.length > 0) {
    const sorted = [...allTs].sort((x, y) => x - y);
    const first = sorted[0] as number;
    const last = sorted[sorted.length - 1] as number;
    merged.firstDate = new Date(first).toISOString().slice(0, 10);
    merged.lastDate = new Date(last).toISOString().slice(0, 10);
  }
  return merged;
}

export function renderSection(s: UsageStats): string {
  const agents = s.agents.length ? s.agents.join(" · ") : "—";
  const models = s.models.length ? s.models.join(", ") : "—";
  const dates = s.firstDate
    ? s.firstDate === s.lastDate
      ? s.firstDate
      : `${s.firstDate} → ${s.lastDate}`
    : "—";
  return [
    START,
    "",
    "## 🤖 Built by agents",
    "",
    "This project is built largely by coding agents. The numbers below are this repo's own",
    "development footprint, read from the local agent logs (Claude Code transcripts and",
    "Codex rollouts) on the machine that generated this section.",
    "",
    "| Metric | Value |",
    "|---|---|",
    `| **Total tokens** | **${formatTokens(s.totalTokens)}** |`,
    `| Token breakdown | ${formatTokens(s.outputTokens)} output · ${formatTokens(s.inputTokens)} input · ${formatTokens(s.cacheCreation)} cache-write · ${formatTokens(s.cacheRead)} cache-read |`,
    `| Agent time | ~${formatDuration(s.activeSeconds)} active (${formatDuration(s.wallSeconds)} wall-clock) |`,
    `| Turns | ${s.assistantTurns.toLocaleString("en-US")} assistant turns · ${s.toolCalls.toLocaleString("en-US")} tool calls |`,
    `| Agents / models | ${agents} — ${models} |`,
    `| As of | ${dates} |`,
    "",
    "> 💡 Most of those tokens are *cache reads* — re-reading the growing conversation each",
    "> turn — which is why the total dwarfs the tokens actually written.",
    "",
    "_Regenerated by `bun run usage:self` (kept fresh via the repo's pre-commit hook)._",
    "",
    END,
  ].join("\n");
}

export function replaceSection(readme: string, section: string): string {
  const start = readme.indexOf(START);
  const end = readme.indexOf(END);
  if (start !== -1 && end !== -1 && end > start) {
    return readme.slice(0, start) + section + readme.slice(end + END.length);
  }
  // No markers yet — append before the License heading if present, else at the end.
  const licenseIdx = readme.indexOf("\n## License");
  if (licenseIdx !== -1) {
    return `${readme.slice(0, licenseIdx)}\n\n${section}\n${readme.slice(licenseIdx)}`;
  }
  return `${readme.replace(/\s*$/, "")}\n\n${section}\n`;
}

// Claude encodes a project's log dir by replacing path separators/dots with "-".
export function claudeProjectDir(repoPath: string): string {
  return repoPath.replace(/[/.]/g, "-");
}

async function readAll(glob: string, cwd: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for await (const rel of new Bun.Glob(glob).scan({ cwd, onlyFiles: true })) {
      out.push(await Bun.file(join(cwd, rel)).text());
    }
  } catch {
    // directory missing — return what we have (possibly nothing)
  }
  return out;
}

async function main(): Promise<void> {
  const repoPath = process.cwd();
  const claudeRoot = join(homedir(), ".claude", "projects", claudeProjectDir(repoPath));
  const codexRoot = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");

  const claude = aggregateClaude(await readAll("*.jsonl", claudeRoot));
  const codex = aggregateCodex(await readAll("**/rollout-*.jsonl", codexRoot), repoPath);
  const stats = mergeStats(claude, codex);

  const readmePath = join(repoPath, "README.md");
  const readme = await Bun.file(readmePath).text();

  if (!hasData(stats)) {
    console.log("usage:self — no local agent logs for this repo; README left unchanged.");
    return;
  }

  const next = replaceSection(readme, renderSection(stats));
  if (next === readme) {
    console.log("usage:self — README already up to date.");
    return;
  }
  await Bun.write(readmePath, next);
  console.log(
    `usage:self — updated README: ${formatTokens(stats.totalTokens)} tokens, ` +
      `~${formatDuration(stats.activeSeconds)} active, ${stats.agents.join(" · ") || "no agents"}.`,
  );
}

if (import.meta.main) await main();
