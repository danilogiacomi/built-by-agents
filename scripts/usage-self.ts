#!/usr/bin/env bun
// Regenerate the "Built by agents" section of README.md from this repo's own
// local agent logs (Claude Code, Codex, Gemini CLI, and Antigravity).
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
import { fileURLToPath } from "node:url";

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

const NUMERIC_KEYS = [
  "inputTokens",
  "outputTokens",
  "cacheCreation",
  "cacheRead",
  "assistantTurns",
  "toolCalls",
] as const;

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
    if (cur - prev < 300_000) active += cur - prev;
    prev = cur;
  }
  return {
    activeSeconds: active / 1000,
    wallSeconds: ((sorted[sorted.length - 1] as number) - (sorted[0] as number)) / 1000,
  };
}

function pushIsoTs(target: number[], val: unknown): void {
  if (typeof val !== "string") return;
  const ms = Date.parse(val);
  if (!Number.isNaN(ms)) target.push(ms);
}

function* parseJsonLines(text: string): Generator<Record<string, unknown>> {
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") yield parsed as Record<string, unknown>;
    } catch {}
  }
}

function normalizeRepoPath(p: string): string {
  return p.replace(/\/+$/, "") || "/";
}

function finalize(stats: UsageStats, models: Set<string>, agent: string, matched = true): void {
  stats.totalTokens =
    stats.inputTokens + stats.outputTokens + stats.cacheCreation + stats.cacheRead;
  stats.models = [...models];
  if (matched && stats.totalTokens > 0) stats.agents.push(agent);
}

// --- Claude Code transcripts ---

export function aggregateClaude(contents: string[]): { stats: UsageStats; tsMs: number[] } {
  const stats = empty();
  const tsMs: number[] = [];
  const models = new Set<string>();
  for (const text of contents) {
    for (const o of parseJsonLines(text)) {
      pushIsoTs(tsMs, o.timestamp);
      const msg = o.message as Record<string, unknown> | undefined;
      if (o.type === "assistant" && msg && typeof msg === "object") {
        stats.assistantTurns++;
        const u = msg.usage as Record<string, number> | undefined;
        if (u) {
          stats.inputTokens += u.input_tokens ?? 0;
          stats.outputTokens += u.output_tokens ?? 0;
          stats.cacheCreation += u.cache_creation_input_tokens ?? 0;
          stats.cacheRead += u.cache_read_input_tokens ?? 0;
        }
        if (typeof msg.model === "string" && msg.model !== "<synthetic>") models.add(msg.model);
        if (Array.isArray(msg.content)) {
          for (const c of msg.content) {
            if (c && typeof c === "object" && (c as { type?: string }).type === "tool_use")
              stats.toolCalls++;
          }
        }
      }
    }
  }
  finalize(stats, models, "Claude Code");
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
    let cwd: string | undefined;
    let lastTotals: Record<string, number> | undefined;
    const sessionTs: number[] = [];
    for (const o of parseJsonLines(text)) {
      const payload = o.payload as Record<string, unknown> | undefined;
      if (o.type === "session_meta" && typeof payload?.cwd === "string") cwd = payload.cwd;
      pushIsoTs(sessionTs, o.timestamp);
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
  finalize(stats, new Set(), "Codex", matched);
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
  } catch {}
  try {
    const glob = new Bun.Glob("*/.project_root");
    for await (const rel of glob.scan({ cwd: tmpRoot, onlyFiles: true, dot: true })) {
      if ((await Bun.file(join(tmpRoot, rel)).text()).trim() === repoPath)
        candidates.add(join(tmpRoot, dirname(rel)));
    }
  } catch {}
  const existing: string[] = [];
  for (const dir of candidates) {
    try {
      if ((await stat(dir)).isDirectory()) existing.push(dir);
    } catch {}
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
    let parsedWhole: Record<string, unknown> | undefined;
    try {
      const c = JSON.parse(trimmed);
      if (c && typeof c === "object" && Array.isArray(c.messages)) parsedWhole = c;
    } catch {}
    if (parsedWhole) {
      if (
        expectedProjectHash &&
        typeof parsedWhole.projectHash === "string" &&
        parsedWhole.projectHash !== expectedProjectHash
      )
        continue;
      const sessionTs: number[] = [];
      pushIsoTs(sessionTs, parsedWhole.startTime);
      pushIsoTs(sessionTs, parsedWhole.lastUpdated);
      for (const m of parsedWhole.messages as unknown[]) {
        if (m && typeof m === "object") applyMessage(m as Record<string, unknown>, sessionTs);
      }
      tsMs.push(...sessionTs);
      continue;
    }

    let sessionHash: string | undefined;
    const sessionTs: number[] = [];
    const messagesMap = new Map<string, Record<string, unknown>>();
    const applyPatchItem = (item: Record<string, unknown>) => {
      if (typeof item.id !== "string") return;
      const existing = messagesMap.get(item.id);
      if (!existing) return;
      for (const k of ["tokens", "model", "timestamp"] as const) {
        if (k in item && item[k] !== undefined) existing[k] = item[k];
      }
      if (Array.isArray(item.toolCalls)) {
        if (!Array.isArray(existing.toolCalls)) {
          existing.toolCalls = item.toolCalls;
        } else {
          const byId = new Map<string, Record<string, unknown>>();
          for (const tc of existing.toolCalls as Array<Record<string, unknown>>) {
            if (tc && typeof tc.id === "string") byId.set(tc.id, tc);
          }
          for (const tc of item.toolCalls as Array<Record<string, unknown>>) {
            if (tc && typeof tc.id === "string")
              byId.set(tc.id, { ...(byId.get(tc.id) ?? {}), ...tc });
            else if (tc && typeof tc === "object") (existing.toolCalls as unknown[]).push(tc);
          }
          if (byId.size > 0) existing.toolCalls = [...byId.values()];
        }
      }
    };
    for (const o of parseJsonLines(trimmed)) {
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
        if (found) for (const id of toDelete) messagesMap.delete(id);
        else messagesMap.clear();
      } else if (o.$patch && typeof o.$patch === "object") {
        const patch = o.$patch as Record<string, unknown>;
        applyPatchItem(patch);
        if (Array.isArray(patch.updates)) {
          for (const u of patch.updates) {
            if (u && typeof u === "object") applyPatchItem(u as Record<string, unknown>);
          }
        }
        if (Array.isArray(patch.removeIds)) {
          for (const id of patch.removeIds) if (typeof id === "string") messagesMap.delete(id);
        }
      } else if (typeof o.type === "string") {
        messagesMap.set(typeof o.id === "string" && o.id ? o.id : `__anon_${anonIdx++}`, o);
      }
    }
    if (expectedProjectHash && sessionHash && sessionHash !== expectedProjectHash) continue;
    for (const msg of messagesMap.values()) applyMessage(msg, sessionTs);
    tsMs.push(...sessionTs);
  }
  finalize(stats, models, "Gemini CLI");
  return { stats, tsMs };
}

// --- Antigravity transcripts (matched via read-only conversation_summaries.db) ---

interface SqliteDb {
  query(sql: string): { all(): unknown[] };
  close(): void;
}

export async function antigravityConversationIds(
  dbPath: string,
  repoPath: string,
): Promise<string[]> {
  try {
    if (!(await stat(dbPath)).isFile()) return [];
    const { Database } = (await import("bun:sqlite" as string)) as {
      Database: new (path: string, opts: { readonly: boolean }) => SqliteDb;
    };
    const db = new Database(dbPath, { readonly: true });
    try {
      const target = normalizeRepoPath(repoPath);
      const matched = new Set<string>();
      const edges: Array<[string, string]> = [];
      const sql =
        "SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries";
      for (const r of db.query(sql).all() as Array<Record<string, unknown>>) {
        const id = r.conversation_id;
        if (typeof id !== "string" || !id) continue;
        if (typeof r.parent_conversation_id === "string" && r.parent_conversation_id)
          edges.push([id, r.parent_conversation_id]);
        if (typeof r.workspace_uris !== "string" || !r.workspace_uris) continue;
        try {
          const uris = JSON.parse(r.workspace_uris) as unknown;
          if (!Array.isArray(uris)) continue;
          for (const u of uris) {
            if (typeof u !== "string") continue;
            try {
              const fsPath = u.startsWith("file://") ? fileURLToPath(u) : u;
              if (normalizeRepoPath(fsPath) === target) matched.add(id);
            } catch {}
          }
        } catch {}
      }
      try {
        const pSql = "SELECT conversation_id, parent_id FROM conversation_parents";
        for (const p of db.query(pSql).all() as Array<Record<string, unknown>>) {
          if (typeof p.conversation_id === "string" && typeof p.parent_id === "string")
            edges.push([p.conversation_id, p.parent_id]);
        }
      } catch {}
      for (let added = true; added; ) {
        added = false;
        for (const [child, parent] of edges) {
          if (matched.has(parent) && !matched.has(child)) {
            matched.add(child);
            added = true;
          }
        }
      }
      return [...matched];
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

export function aggregateAntigravity(contents: string[]): { stats: UsageStats; tsMs: number[] } {
  const stats = empty();
  const tsMs: number[] = [];
  const models = new Set<string>();
  for (const text of contents) {
    for (const o of parseJsonLines(text)) {
      pushIsoTs(tsMs, o.created_at);
      if (o.source === "MODEL" && o.type === "PLANNER_RESPONSE") {
        stats.assistantTurns++;
        stats.inputTokens += typeof o.input_tokens === "number" ? o.input_tokens : 0;
        stats.cacheRead += typeof o.cache_read_tokens === "number" ? o.cache_read_tokens : 0;
        stats.outputTokens += typeof o.output_tokens === "number" ? o.output_tokens : 0;
        if (Array.isArray(o.tool_calls)) stats.toolCalls += o.tool_calls.length;
        if (typeof o.model === "string" && o.model) models.add(o.model);
      }
    }
  }
  finalize(stats, models, "Antigravity");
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
    for (const k of NUMERIC_KEYS) merged[k] += src.stats[k];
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
    merged.firstDate = new Date(sorted[0] as number).toISOString().slice(0, 10);
    merged.lastDate = new Date(sorted[sorted.length - 1] as number).toISOString().slice(0, 10);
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
    "development footprint, read from the local agent logs (Claude Code, Codex, Gemini CLI, and Antigravity)",
    "on the machine that generated this section.",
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

const START_LINE = /(?:^|\n)<!-- usage:self:start -->(?=\r?\n|$)/;
const END_LINE = /(?:^|\n)<!-- usage:self:end -->(?=\r?\n|$)/;

export function replaceSection(readme: string, section: string): string {
  const sMatch = START_LINE.exec(readme);
  if (sMatch) {
    const start = sMatch.index + (sMatch[0].startsWith("\n") ? 1 : 0);
    const rest = readme.slice(start + START.length);
    const eMatch = END_LINE.exec(rest);
    if (eMatch) {
      const end = start + START.length + eMatch.index + (eMatch[0].startsWith("\n") ? 1 : 0);
      return readme.slice(0, start) + section + readme.slice(end + END.length);
    }
  }
  const licenseIdx = readme.indexOf("\n## License");
  if (licenseIdx !== -1)
    return `${readme.slice(0, licenseIdx)}\n\n${section}\n${readme.slice(licenseIdx)}`;
  return `${readme.replace(/\s*$/, "")}\n\n${section}\n`;
}

export function claudeProjectDir(repoPath: string): string {
  return repoPath.replace(/[/.]/g, "-");
}

async function readAll(glob: string, cwd: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for await (const rel of new Bun.Glob(glob).scan({ cwd, onlyFiles: true }))
      out.push(await Bun.file(join(cwd, rel)).text());
  } catch {}
  return out;
}

async function main(): Promise<void> {
  const repoPath = process.cwd();
  const claudeRoot = join(homedir(), ".claude", "projects", claudeProjectDir(repoPath));
  const codexRoot = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
  const claude = aggregateClaude(await readAll("*.jsonl", claudeRoot));
  const codex = aggregateCodex(await readAll("**/rollout-*.jsonl", codexRoot), repoPath);

  const geminiHome = process.env.GEMINI_CLI_HOME ?? homedir();
  const geminiDirs = new Set([
    ...(await geminiProjectDirs(repoPath, join(geminiHome, ".gemini"))),
    ...(await geminiProjectDirs(repoPath, join(geminiHome, ".cache", ".gemini"))),
  ]);
  const geminiFiles: string[] = [];
  for (const dir of geminiDirs) geminiFiles.push(...(await readAll("chats/**/*.{jsonl,json}", dir)));
  const gemini = aggregateGemini(geminiFiles, geminiProjectHash(repoPath));

  const agyRoot =
    process.env.ANTIGRAVITY_APP_DATA_DIR ?? join(homedir(), ".gemini", "antigravity");
  const agyIds = await antigravityConversationIds(
    join(agyRoot, "conversation_summaries.db"),
    repoPath,
  );
  const agyFiles: string[] = [];
  for (const id of agyIds) {
    try {
      const p = join(agyRoot, "brain", id, ".system_generated", "logs", "transcript.jsonl");
      if (await Bun.file(p).exists()) agyFiles.push(await Bun.file(p).text());
    } catch {}
  }
  const antigravity = aggregateAntigravity(agyFiles);
  const stats = mergeStats(claude, codex, gemini, antigravity);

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
