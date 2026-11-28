import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  END,
  START,
  aggregateAntigravity,
  aggregateClaude,
  aggregateCodex,
  aggregateGemini,
  antigravityConversationIds,
  geminiProjectDirs,
  geminiProjectHash,
  mergeStats,
  renderSection,
  replaceSection,
} from "./usage-self";

const REPO_ROOT = join(import.meta.dir, "..");

describe("asset <-> dogfood mirror", () => {
  test("assets/usage-self.ts and scripts/usage-self.ts are byte-identical", async () => {
    const asset = await Bun.file(
      join(REPO_ROOT, "plugins/built-by-agents/skills/built-by-agents/assets/usage-self.ts"),
    ).text();
    const dogfood = await Bun.file(join(REPO_ROOT, "scripts/usage-self.ts")).text();
    expect(dogfood).toBe(asset);
  });
});

describe("characterization: existing aggregators & section replacement", () => {
  test("aggregateClaude sums assistant usage, tool_use blocks, and non-synthetic models", () => {
    const jsonl = [
      JSON.stringify({ type: "user", timestamp: "2026-11-28T06:00:00Z" }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-28T06:01:00Z",
        message: {
          model: "claude-opus-4-8",
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_creation_input_tokens: 200,
            cache_read_input_tokens: 1000,
          },
          content: [{ type: "text", text: "hi" }, { type: "tool_use", name: "Bash" }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-28T06:02:00Z",
        message: {
          model: "<synthetic>",
          usage: { input_tokens: 0, output_tokens: 0 },
          content: [],
        },
      }),
    ].join("\n");

    const { stats, tsMs } = aggregateClaude([jsonl]);
    expect(stats.inputTokens).toBe(100);
    expect(stats.outputTokens).toBe(50);
    expect(stats.cacheCreation).toBe(200);
    expect(stats.cacheRead).toBe(1000);
    expect(stats.totalTokens).toBe(1350);
    expect(stats.assistantTurns).toBe(2);
    expect(stats.toolCalls).toBe(1);
    expect(stats.models).toEqual(["claude-opus-4-8"]);
    expect(stats.agents).toEqual(["Claude Code"]);
    expect(tsMs.length).toBe(3);
  });

  test("aggregateCodex filters by session_meta.cwd and uses cumulative total_token_usage", () => {
    const matched = [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-11-28T06:00:00Z",
        payload: { cwd: "/repo/a" },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-11-28T06:01:00Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 400,
              output_tokens: 100,
              reasoning_output_tokens: 60,
              cached_input_tokens: 2000,
            },
          },
        },
      }),
    ].join("\n");
    const other = [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-11-28T06:00:00Z",
        payload: { cwd: "/repo/other" },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-11-28T06:01:00Z",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 9999, output_tokens: 9999 } },
        },
      }),
    ].join("\n");

    const { stats } = aggregateCodex([matched, other], "/repo/a");
    expect(stats.inputTokens).toBe(400);
    expect(stats.outputTokens).toBe(160);
    expect(stats.cacheRead).toBe(2000);
    expect(stats.totalTokens).toBe(2560);
    expect(stats.agents).toEqual(["Codex"]);
  });

  test("replaceSection updates existing block or inserts before ## License", () => {
    const fresh = "# Title\n\nIntro\n\n## License\n\nMIT\n";
    const block = `${START}\nNEW\n${END}`;
    const inserted = replaceSection(fresh, block);
    expect(inserted).toContain(block);
    expect(inserted.indexOf(block)).toBeLessThan(inserted.indexOf("## License"));

    const updated = replaceSection(inserted, `${START}\nNEWER\n${END}`);
    expect(updated).toContain(`${START}\nNEWER\n${END}`);
    expect(updated).not.toContain("NEW\n");

    // Inline backtick documentation of markers in prose must NOT be treated as the marker block
    const withInlineDocs = [
      "# Built by agents",
      "",
      `- Markers (\`${START}\` … \`${END}\`) in prose.`,
      "",
      START,
      "OLD BLOCK",
      END,
      "",
      "## License",
    ].join("\n");
    const replaced = replaceSection(withInlineDocs, `${START}\nFRESH BLOCK\n${END}`);
    expect(replaced).toContain(`- Markers (\`${START}\` … \`${END}\`) in prose.`);
    expect(replaced).toContain(`${START}\nFRESH BLOCK\n${END}`);
    expect(replaced).not.toContain("OLD BLOCK");
  });

  test("mergeStats combines 3+ sources, deduplicates models/agents, and computes dates", () => {
    const s1 = {
      stats: {
        totalTokens: 100,
        inputTokens: 60,
        outputTokens: 40,
        cacheCreation: 0,
        cacheRead: 0,
        activeSeconds: 0,
        wallSeconds: 0,
        assistantTurns: 1,
        toolCalls: 2,
        models: ["m1"],
        agents: ["Claude Code"],
      },
      tsMs: [Date.parse("2026-11-27T10:00:00Z")],
    };
    const s2 = {
      stats: {
        ...s1.stats,
        models: ["m1", "m2"],
        agents: ["Gemini CLI"],
      },
      tsMs: [Date.parse("2026-11-27T10:02:00Z")],
    };
    const s3 = {
      stats: {
        ...s1.stats,
        models: ["m3"],
        agents: ["Antigravity"],
      },
      tsMs: [Date.parse("2026-11-28T10:00:00Z")],
    };

    const merged = mergeStats(s1, s2, s3);
    expect(merged.totalTokens).toBe(300);
    expect(merged.assistantTurns).toBe(3);
    expect(merged.toolCalls).toBe(6);
    expect(merged.models).toEqual(["m1", "m2", "m3"]);
    expect(merged.agents).toEqual(["Claude Code", "Gemini CLI", "Antigravity"]);
    expect(merged.activeSeconds).toBe(120);
    expect(merged.firstDate).toBe("2026-11-27");
    expect(merged.lastDate).toBe("2026-11-28");
  });
});

describe("Gemini CLI log aggregation & project discovery", () => {
  test("aggregateGemini parses legacy .json and subtracts cached from input", () => {
    const hash = geminiProjectHash("/repo/demo");
    const legacyJson = JSON.stringify({
      sessionId: "s1",
      projectHash: hash,
      startTime: "2026-11-28T06:00:00Z",
      lastUpdated: "2026-11-28T06:03:00Z",
      messages: [
        { id: "u1", type: "user", timestamp: "2026-11-28T06:00:00Z", content: "hello" },
        {
          id: "m1",
          type: "gemini",
          timestamp: "2026-11-28T06:01:00Z",
          model: "gemini-2.5-pro",
          toolCalls: [{ id: "t1", name: "read_file" }],
          tokens: {
            input: 1000,
            output: 200,
            cached: 700,
            thoughts: 50,
            tool: 30,
            total: 1280,
          },
        },
      ],
    });

    const { stats, tsMs } = aggregateGemini([legacyJson], hash);
    expect(stats.inputTokens).toBe(330);
    expect(stats.outputTokens).toBe(250);
    expect(stats.cacheRead).toBe(700);
    expect(stats.totalTokens).toBe(1280);
    expect(stats.assistantTurns).toBe(1);
    expect(stats.toolCalls).toBe(1);
    expect(stats.models).toEqual(["gemini-2.5-pro"]);
    expect(stats.agents).toEqual(["Gemini CLI"]);
    expect(tsMs.length).toBeGreaterThanOrEqual(2);

    // Mismatched projectHash is ignored
    const mismatched = aggregateGemini([legacyJson], geminiProjectHash("/repo/other"));
    expect(mismatched.stats.totalTokens).toBe(0);
    expect(mismatched.stats.agents).toEqual([]);
  });

  test("aggregateGemini deduplicates JSONL message re-pushes and honors $patch and $rewindTo", () => {
    const hash = geminiProjectHash("/repo/demo");
    const jsonl = [
      JSON.stringify({ sessionId: "s2", projectHash: hash, startTime: "2026-11-28T07:00:00Z" }),
      // First push without tokens
      JSON.stringify({
        id: "m1",
        type: "gemini",
        timestamp: "2026-11-28T07:01:00Z",
        model: "gemini-2.5-flash",
        toolCalls: [{ id: "tc1" }, { id: "tc2" }],
        tokens: null,
      }),
      // Re-push of same id once tokens arrive — must NOT double-count turn or toolCalls
      JSON.stringify({
        id: "m1",
        type: "gemini",
        timestamp: "2026-11-28T07:01:02Z",
        model: "gemini-2.5-flash",
        toolCalls: [{ id: "tc1" }, { id: "tc2" }],
        tokens: { input: 500, output: 100, cached: 300, thoughts: 20, tool: 0, total: 620 },
      }),
      // Removed via $patch.removeIds
      JSON.stringify({
        id: "m2",
        type: "gemini",
        timestamp: "2026-11-28T07:02:00Z",
        model: "gemini-2.5-pro",
        tokens: { input: 9000, output: 9000, cached: 0, thoughts: 0, tool: 0, total: 18000 },
      }),
      JSON.stringify({ $patch: { removeIds: ["m2"] } }),
      // Truncated via $rewindTo
      JSON.stringify({
        id: "m3",
        type: "gemini",
        timestamp: "2026-11-28T07:03:00Z",
        tokens: { input: 5000, output: 5000, cached: 0, thoughts: 0, tool: 0, total: 10000 },
      }),
      JSON.stringify({
        id: "m4",
        type: "gemini",
        timestamp: "2026-11-28T07:04:00Z",
        tokens: { input: 5000, output: 5000, cached: 0, thoughts: 0, tool: 0, total: 10000 },
      }),
      JSON.stringify({ $rewindTo: "m3" }),
    ].join("\n");

    const { stats } = aggregateGemini([jsonl], hash);
    expect(stats.assistantTurns).toBe(1);
    expect(stats.toolCalls).toBe(2);
    expect(stats.inputTokens).toBe(200);
    expect(stats.outputTokens).toBe(120);
    expect(stats.cacheRead).toBe(300);
    expect(stats.totalTokens).toBe(620);
    expect(stats.models).toEqual(["gemini-2.5-flash"]);
  });

  test("aggregateGemini applies $patch updates to toolCalls and tokens", () => {
    const hash = geminiProjectHash("/repo/demo");
    const jsonl = [
      JSON.stringify({ sessionId: "s3", projectHash: hash }),
      JSON.stringify({
        id: "m1",
        type: "gemini",
        timestamp: "2026-11-28T07:10:00Z",
        model: "gemini-2.5-pro",
        tokens: null,
      }),
      JSON.stringify({
        $patch: {
          id: "m1",
          tokens: { input: 400, output: 80, cached: 100, thoughts: 20, tool: 10, total: 510 },
        },
      }),
      JSON.stringify({
        $patch: {
          updates: [{ id: "m1", toolCalls: [{ id: "tc1" }, { id: "tc2" }, { id: "tc3" }] }],
        },
      }),
    ].join("\n");

    const { stats } = aggregateGemini([jsonl], hash);
    expect(stats.assistantTurns).toBe(1);
    expect(stats.toolCalls).toBe(3);
    expect(stats.inputTokens).toBe(310);
    expect(stats.outputTokens).toBe(100);
    expect(stats.cacheRead).toBe(100);
    expect(stats.totalTokens).toBe(510);
  });

  test("aggregateGemini handles tokens: null and clamps cached > input at 0", () => {
    const nullOnly = JSON.stringify({
      messages: [{ id: "m1", type: "gemini", timestamp: "2026-11-28T07:00:00Z", tokens: null }],
    });
    const r1 = aggregateGemini([nullOnly]);
    expect(r1.stats.assistantTurns).toBe(1);
    expect(r1.stats.totalTokens).toBe(0);
    expect(r1.stats.agents).toEqual([]);

    const malformed = JSON.stringify({
      messages: [
        {
          id: "m2",
          type: "gemini",
          timestamp: "2026-11-28T07:01:00Z",
          tokens: { input: 100, cached: 250, output: 10, thoughts: 0, tool: 5 },
        },
      ],
    });
    const r2 = aggregateGemini([malformed]);
    expect(r2.stats.inputTokens).toBe(5);
    expect(r2.stats.cacheRead).toBe(250);
    expect(r2.stats.outputTokens).toBe(10);
  });

  test("geminiProjectDirs resolves projects.json slug, sha256 dir, and .project_root", async () => {
    const root = await mkdtemp(join(tmpdir(), "bba-gemini-"));
    try {
      const repo = "/Users/example/my-repo";
      const hash = geminiProjectHash(repo);
      await mkdir(join(root, "tmp", "my-slug", "chats"), { recursive: true });
      await mkdir(join(root, "tmp", hash, "chats"), { recursive: true });
      await mkdir(join(root, "tmp", "custom-dir", "chats"), { recursive: true });
      await mkdir(join(root, "tmp", "unrelated", "chats"), { recursive: true });

      await writeFile(
        join(root, "projects.json"),
        JSON.stringify({ projects: { [repo]: "my-slug" } }),
      );
      await writeFile(join(root, "tmp", "custom-dir", ".project_root"), `${repo}\n`);
      await writeFile(join(root, "tmp", "unrelated", ".project_root"), "/Users/example/other\n");

      const dirs = await geminiProjectDirs(repo, root);
      expect(dirs.sort()).toEqual(
        [
          join(root, "tmp", "my-slug"),
          join(root, "tmp", hash),
          join(root, "tmp", "custom-dir"),
        ].sort(),
      );

      const missing = await geminiProjectDirs(repo, join(root, "does-not-exist"));
      expect(missing).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Antigravity log aggregation & workspace SQLite discovery", () => {
  test("aggregateAntigravity sums PLANNER_RESPONSE tokens, turns, tool_calls, and models", () => {
    const transcript = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-28T06:18:14Z",
        content: "hi",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-28T06:18:20Z",
        model: "gemini-4-carbon-medium",
        input_tokens: 23521,
        cache_read_tokens: 10000,
        output_tokens: 503,
        tool_calls: [{ name: "read_file" }, { name: "edit_file" }],
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        created_at: "2026-11-28T06:18:23Z",
        content: "OK",
      }),
    ].join("\n");

    const { stats, tsMs } = aggregateAntigravity([transcript]);
    expect(stats.inputTokens).toBe(23521);
    expect(stats.cacheRead).toBe(10000);
    expect(stats.outputTokens).toBe(503);
    expect(stats.totalTokens).toBe(34024);
    expect(stats.assistantTurns).toBe(1);
    expect(stats.toolCalls).toBe(2);
    expect(stats.models).toEqual(["gemini-4-carbon-medium"]);
    expect(stats.agents).toEqual(["Antigravity"]);
    expect(tsMs.length).toBe(3);
  });

  test("antigravityConversationIds decodes file:// URIs, walks child subagents, and fails open", async () => {
    const root = await mkdtemp(join(tmpdir(), "bba-agy-"));
    try {
      const dbPath = join(root, "conversation_summaries.db");
      const db = new Database(dbPath);
      db.run(`
        CREATE TABLE conversation_summaries (
          conversation_id text PRIMARY KEY,
          workspace_uris text NOT NULL,
          parent_conversation_id text NOT NULL DEFAULT ""
        );
      `);
      db.run(`
        CREATE TABLE conversation_parents (
          conversation_id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL
        );
      `);
      db.run(
        `INSERT INTO conversation_summaries VALUES
          ('root-1', '["file:///tmp/my%20repo/"]', ''),
          ('child-1', '[]', 'root-1'),
          ('grandchild-1', '[]', ''),
          ('other-1', '["file:///tmp/other"]', '');`,
      );
      db.run(`INSERT INTO conversation_parents VALUES ('grandchild-1', 'child-1');`);
      db.close();

      const ids = await antigravityConversationIds(dbPath, "/tmp/my repo");
      expect(ids.sort()).toEqual(["child-1", "grandchild-1", "root-1"]);

      // Missing DB returns [] cleanly
      expect(await antigravityConversationIds(join(root, "missing.db"), "/tmp/my repo")).toEqual([]);

      // Corrupt / non-SQLite bytes return [] cleanly
      const corruptPath = join(root, "corrupt.db");
      await writeFile(corruptPath, "not a sqlite database");
      expect(await antigravityConversationIds(corruptPath, "/tmp/my repo")).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("antigravityConversationIds continues matching valid URIs after a malformed URI in workspace_uris", async () => {
    const root = await mkdtemp(join(tmpdir(), "bba-agy-multi-"));
    try {
      const dbPath = join(root, "conversation_summaries.db");
      const db = new Database(dbPath);
      db.run(`
        CREATE TABLE conversation_summaries (
          conversation_id text PRIMARY KEY,
          workspace_uris text NOT NULL,
          parent_conversation_id text NOT NULL DEFAULT ""
        );
      `);
      db.run(
        `INSERT INTO conversation_summaries VALUES
          ('multi-1', '["file://remote-host/share", "file:///tmp/my%20repo"]', '');`,
      );
      db.close();

      expect(await antigravityConversationIds(dbPath, "/tmp/my repo")).toEqual(["multi-1"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("renderSection names all four supported agents", () => {
    const rendered = renderSection({
      totalTokens: 1000,
      inputTokens: 500,
      outputTokens: 500,
      cacheCreation: 0,
      cacheRead: 0,
      activeSeconds: 60,
      wallSeconds: 60,
      assistantTurns: 1,
      toolCalls: 1,
      models: ["gemini-4-carbon-medium"],
      agents: ["Antigravity"],
      firstDate: "2026-11-28",
      lastDate: "2026-11-28",
    });
    expect(rendered).toContain("(Claude Code, Codex, Gemini CLI, and Antigravity)");
  });
});

describe("plugin packaging", () => {
  test("Claude, Antigravity, and Gemini CLI manifests exist, parse, and share version 0.2.0", async () => {
    const marketplace = JSON.parse(
      await Bun.file(join(REPO_ROOT, ".claude-plugin/marketplace.json")).text(),
    ) as { plugins: Array<{ name: string; version: string }> };
    expect(marketplace.plugins[0]?.name).toBe("built-by-agents");
    expect(marketplace.plugins[0]?.version).toBe("0.2.0");

    for (const rel of [
      "plugins/built-by-agents/.claude-plugin/plugin.json",
      "plugins/built-by-agents/plugin.json",
      "plugins/built-by-agents/gemini-extension.json",
      "gemini-extension.json",
    ]) {
      const manifest = JSON.parse(await Bun.file(join(REPO_ROOT, rel)).text()) as {
        name: string;
        version: string;
      };
      expect(manifest.name).toBe("built-by-agents");
      expect(manifest.version).toBe("0.2.0");
    }
  });

  test("root skills symlink resolves to plugins/built-by-agents/skills", async () => {
    const viaRoot = await Bun.file(join(REPO_ROOT, "skills/built-by-agents/SKILL.md")).text();
    const canonical = await Bun.file(
      join(REPO_ROOT, "plugins/built-by-agents/skills/built-by-agents/SKILL.md"),
    ).text();
    expect(viaRoot).toBe(canonical);
  });

  test("SKILL.md fallback find command uses -L so symlinked extensions resolve assets", async () => {
    const skillMd = await Bun.file(
      join(REPO_ROOT, "plugins/built-by-agents/skills/built-by-agents/SKILL.md"),
    ).text();
    expect(skillMd).toContain("find -L ");
  });

  test("CLAUDE.md symlink resolves to AGENTS.md", async () => {
    const claudeMd = await Bun.file(join(REPO_ROOT, "CLAUDE.md")).text();
    const agentsMd = await Bun.file(join(REPO_ROOT, "AGENTS.md")).text();
    expect(claudeMd).toBe(agentsMd);
  });
});
