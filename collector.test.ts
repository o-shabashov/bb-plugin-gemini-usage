import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAgyUsageOutput, parseAgyUsageResult } from "./agy-usage.ts";
import {
  FIVE_HOURS_MS,
  SEVEN_DAYS_MS,
  collectLocalGeminiUsage,
  computeFixedWindow,
  parseQuotaExhaustionNotice,
  parseTranscriptContent,
} from "./collector.ts";

function writeTranscript(root: string, convId: string, lines: unknown[]): void {
  const dir = join(
    root,
    ".gemini",
    "antigravity-cli",
    "brain",
    convId,
    ".system_generated",
    "logs",
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "transcript.jsonl"),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    "utf8",
  );
}

test("marks Claude 7d window 100% exhausted on system RESOURCE_EXHAUSTED notice", () => {
  const home = mkdtempSync(join(tmpdir(), "gemini-usage-test-"));
  try {
    writeTranscript(home, "fb80ff40-main", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-12T08:25:00Z",
        content: "Run QA batch",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T08:25:10Z",
        model: "claude-opus-5-5-high",
        input_tokens: 1000,
        cache_read_tokens: 4000,
        output_tokens: 200,
      },
      {
        step_index: 2,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-12T08:27:03Z",
        content:
          'The following is a <SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-12T08:27:01Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent worker A (self) encountered an error: RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 103h4m9s.\n</SYSTEM_MESSAGE>',
      },
    ]);

    const nowMs = Date.parse("2026-12-12T09:00:00Z");
    const usage = collectLocalGeminiUsage({ homeDir: home, nowMs });
    const claude = usage.tiers.find((t) => t.id === "claude")!;
    assert.equal(claude.weeklyExhausted, true);
    assert.equal(claude.weeklyPercent, 100);
    assert.equal(claude.weeklyResetsAt, "2026-12-16T15:31:10.000Z");
    assert.equal(claude.fiveHourExhausted, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("distinguishes 5-hour quota exhaustion from 7-day quota even with <5h left", () => {
  const ts = Date.parse("2026-12-11T09:11:40Z");
  const fiveHourEv = parseQuotaExhaustionNotice(
    "[Message] timestamp=2026-12-11T09:11:40Z sender=system priority=MESSAGE_PRIORITY_HIGH content=RESOURCE_EXHAUSTED (code 429): 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 1h39m1s.",
    ts,
    "claude-opus-5-5-high",
    { requireSystemSender: true },
  );
  assert.ok(fiveHourEv);
  assert.equal(fiveHourEv.window, "five-hour");
  assert.deepEqual(fiveHourEv.tiers, ["claude"]);
  assert.equal(
    new Date(fiveHourEv.resetsAtMs).toISOString(),
    "2026-12-11T10:50:41.000Z",
  );

  const weeklyTailEv = parseQuotaExhaustionNotice(
    "[Message] timestamp=2026-12-16T13:31:10Z sender=system content=RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 2h0m0s.",
    Date.parse("2026-12-16T13:31:10Z"),
    "claude-opus-5-5-high",
    { requireSystemSender: true },
  );
  assert.ok(weeklyTailEv);
  assert.equal(weeklyTailEv.window, "weekly");
});

test("ignores quoted quota strings in non-system agent prompts and normal assistant prose", () => {
  const parsed = parseTranscriptContent(
    [
      JSON.stringify({
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-12T08:30:00Z",
        content:
          "[Message] timestamp=2026-12-12T08:30:00Z sender=873859ca-6685-4424-9a27-db87b77ec2f4 content=Investigate RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Resets in 103h4m9s.",
      }),
      JSON.stringify({
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T08:30:10Z",
        model: "claude-opus-5-5-high",
        input_tokens: 500,
        output_tokens: 100,
        content:
          "Found in logs: RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Resets in 103h4m9s.",
      }),
    ].join("\n"),
  );
  assert.equal(parsed.quotaEvents.length, 0);
  // Subagent conversation (no USER_INPUT) still counts 1 prompt and 600 tokens.
  assert.equal(parsed.prompts.length, 1);
  assert.equal(parsed.prompts[0]?.tier, "claude");
  assert.equal(parsed.tokens[0]?.tokens, 600);
});

test("counts a multi-message swarm/subagent transcript without USER_INPUT as 1 prompt", () => {
  const parsed = parseTranscriptContent(
    [
      JSON.stringify({
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-12T07:00:00Z",
        content: "[Message] timestamp=2026-12-12T07:00:00Z sender=coordinator content=Task 1",
      }),
      JSON.stringify({
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T07:00:05Z",
        model: "gemini-4-carbon-high",
        input_tokens: 1000,
        output_tokens: 200,
      }),
      JSON.stringify({
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-12T07:01:00Z",
        content: "[Message] timestamp=2026-12-12T07:01:00Z sender=peer-worker content=Board ping",
      }),
      JSON.stringify({
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T07:01:05Z",
        model: "gemini-4-carbon-high",
        input_tokens: 1200,
        output_tokens: 100,
      }),
    ].join("\n"),
  );
  assert.equal(parsed.prompts.length, 1);
  assert.equal(parsed.prompts[0]?.tier, "carbon");
  assert.equal(parsed.tokens.length, 2);
});

test("clears exhaustion automatically when a newer planner turn succeeds after account switch", () => {
  const home = mkdtempSync(join(tmpdir(), "gemini-usage-switch-"));
  try {
    writeTranscript(home, "conv-exhausted", [
      {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T08:30:00Z",
        model: "claude-opus-5-5-high",
        content:
          "\u26a0 Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 80h0m0s.",
      },
    ]);
    writeTranscript(home, "conv-new-account", [
      {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-12T09:10:00Z",
        content: "Hello from fresh account",
      },
      {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T09:10:05Z",
        model: "claude-opus-5-5-high",
        input_tokens: 1200,
        output_tokens: 150,
      },
    ]);

    const usage = collectLocalGeminiUsage({
      homeDir: home,
      nowMs: Date.parse("2026-12-12T09:15:00Z"),
    });
    const claude = usage.tiers.find((t) => t.id === "claude")!;
    assert.equal(claude.weeklyExhausted, false);
    assert.ok(claude.weeklyPercent < 100);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("uses fixed-cycle 5h and 7d windows anchored to first prompt after previous reset", () => {
  const t1 = Date.parse("2026-12-10T12:58:49Z");
  const t2 = Date.parse("2026-12-14T01:55:02Z");
  const t3 = Date.parse("2026-12-14T04:10:00Z");

  // During active 7d cycle started Dec 10 12:58:49Z -> ends Dec 17 12:58:49Z.
  const w7Active = computeFixedWindow([t1, t2, t3], SEVEN_DAYS_MS, Date.parse("2026-12-14T04:29:00Z"));
  assert.deepEqual(w7Active, {
    startMs: t1,
    endMs: Date.parse("2026-12-17T12:58:49Z"),
  });

  // Immediately after 5h window started at 01:55:02Z expires at 06:55:02Z, window resets cleanly (not rolling).
  const w5Active = computeFixedWindow([t1, t2, t3], FIVE_HOURS_MS, Date.parse("2026-12-14T04:29:00Z"));
  assert.deepEqual(w5Active, {
    startMs: t2,
    endMs: Date.parse("2026-12-14T06:55:02Z"),
  });
  const w5Expired = computeFixedWindow([t1, t2, t3], FIVE_HOURS_MS, Date.parse("2026-12-14T06:56:00Z"));
  assert.equal(w5Expired, null);
});

test("excludes pre-cutoff transcripts and internal flash sub-worker sessions from prompt counts", () => {
  const home = mkdtempSync(join(tmpdir(), "gemini-usage-cutoff-"));
  try {
    writeTranscript(home, "old-pre-account", [
      {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-07T04:38:53Z",
        content: "The user changed setting `Model Selection` from None to Gemini 4 Neon (High).",
      },
      {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-07T04:39:00Z",
        input_tokens: 500,
        output_tokens: 100,
      },
    ]);
    writeTranscript(home, "current-cycle", [
      {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-10T12:58:49Z",
        content: "Start current cycle",
      },
      {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-10T12:58:55Z",
        model: "gemini-4-carbon-high",
        input_tokens: 800,
        output_tokens: 200,
      },
    ]);
    writeTranscript(home, "internal-flash-worker", [
      {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T10:31:23Z",
        model: "gemini-flash-worker-agy",
        input_tokens: 1000,
        output_tokens: 200,
      },
    ]);

    const usage = collectLocalGeminiUsage({
      homeDir: home,
      nowMs: Date.parse("2026-12-14T04:29:00Z"),
      accountCutoffMs: Date.parse("2026-12-09T15:21:32Z"),
    });
    const carbon = usage.tiers.find((t) => t.id === "carbon")!;
    const neon = usage.tiers.find((t) => t.id === "neon")!;
    const flash = usage.tiers.find((t) => t.id === "flash")!;

    assert.equal(carbon.weeklyUsed, 1);
    assert.equal(neon.weeklyUsed, 0);
    assert.equal(flash.weeklyUsed, 0);
    assert.equal(carbon.weeklyResetsAt, "2026-12-17T12:58:49.000Z");
    assert.equal(neon.weeklyResetsAt, "2026-12-17T12:58:49.000Z");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("parses agy usage --json and drives pool quotas with transcript model breakdown", () => {
  const sampleAgyJson = JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.00119332829490304,
                reset_time: "2026-12-17T12:58:51Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.959986686706543,
                reset_time: "2026-12-16T07:50:52Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0,
                reset_time: "2026-12-16T15:31:09Z",
              },
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                disabled: true,
                remaining_fraction: 1,
              },
            ],
          },
        ],
      },
    },
  });

  const nowMs = Date.parse("2026-12-16T03:05:00Z");
  const agy = parseAgyUsageOutput(sampleAgyJson, nowMs);
  assert.ok(agy);
  assert.equal(agy.groups.length, 2);

  const gGroup = agy.groups[0]!;
  assert.equal(gGroup.poolId, "gemini");
  assert.equal(gGroup.weekly?.exhausted, false);
  assert.equal(Math.round(gGroup.weekly?.usedPercent ?? 0), 99);
  assert.equal(gGroup.weekly?.resetsAt, "2026-12-17T12:58:51.000Z");
  assert.equal(Math.round(gGroup.fiveHour?.usedPercent ?? 0), 4);
  assert.equal(gGroup.fiveHour?.resetsAt, "2026-12-16T07:50:52.000Z");

  const cGroup = agy.groups[1]!;
  assert.equal(cGroup.poolId, "claude");
  assert.equal(cGroup.weekly?.exhausted, true);
  assert.equal(cGroup.weekly?.usedPercent, 100);
  assert.equal(cGroup.fiveHour?.disabled, true);

  const home = mkdtempSync(join(tmpdir(), "gemini-usage-agy-"));
  try {
    writeTranscript(home, "conv-carbon", [
      {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-16T02:55:00Z",
        content: "Carbon prompt inside 5h",
      },
      {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-16T02:55:05Z",
        model: "gemini-4-carbon-high",
        input_tokens: 10_000,
        output_tokens: 2_000,
      },
    ]);
    writeTranscript(home, "conv-neon", [
      {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-14T10:00:00Z",
        content: "Neon prompt in weekly cycle",
      },
      {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-14T10:00:05Z",
        model: "gemini-4-neon-xhigh",
        input_tokens: 20_000,
        output_tokens: 5_000,
      },
    ]);

    const usage = collectLocalGeminiUsage({
      homeDir: home,
      nowMs,
      agyUsage: agy,
    });
    assert.equal(usage.source, "agy");
    assert.equal(usage.pools.length, 2);

    const geminiPool = usage.pools.find((p) => p.id === "gemini")!;
    assert.equal(Math.round(geminiPool.weeklyPercent), 99);
    assert.equal(geminiPool.weeklyExhausted, false);
    assert.equal(Math.round(geminiPool.fiveHourPercent), 4);
    assert.equal(geminiPool.fiveHourPrompts, 1);
    assert.equal(geminiPool.weeklyPrompts, 2);
    assert.deepEqual(
      geminiPool.models.map((m) => [m.label, m.weeklyPrompts]),
      [
        ["Carbon", 1],
        ["Neon", 1],
      ],
    );

    const claudePool = usage.pools.find((p) => p.id === "claude")!;
    assert.equal(claudePool.weeklyExhausted, true);
    assert.equal(claudePool.weeklyPercent, 100);
    assert.equal(claudePool.fiveHourDisabled, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("parseAgyUsageResult returns explicit error when agy usage --json returns no usable data", () => {
  const empty = parseAgyUsageResult("   ");
  assert.equal(empty.ok, false);
  assert.match(empty.error, /пустой ответ/);

  const badJson = parseAgyUsageResult("not json");
  assert.equal(badJson.ok, false);
  assert.match(badJson.error, /некорректный JSON/);

  const errStatus = parseAgyUsageResult(
    JSON.stringify({
      status: "ERROR",
      error: { message: "Not authenticated" },
      command: { name: "usage", data: { groups: [] } },
    }),
  );
  assert.equal(errStatus.ok, false);
  assert.match(errStatus.error, /Not authenticated/);

  const noGroups = parseAgyUsageResult(
    JSON.stringify({
      status: "SUCCESS",
      command: { name: "usage", data: { groups: [] } },
    }),
  );
  assert.equal(noGroups.ok, false);
  assert.match(noGroups.error, /ни по одному пулу/);
});
