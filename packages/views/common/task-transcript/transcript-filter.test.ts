// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { AgentTask } from "@multica/core/types/agent";
import type { TimelineItem } from "./build-timeline";
import {
  buildRedactedDiagnosticBundle,
  filterTranscriptItems,
  isErrorTranscriptItem,
  isFileToolTranscriptItem,
  redactDiagnosticText,
} from "./transcript-filter";

const sampleTask: AgentTask = {
  id: "task-diag-01",
  agent_id: "agent-1",
  runtime_id: "runtime-1",
  issue_id: "issue-40",
  status: "failed",
  priority: 0,
  dispatched_at: "2026-12-25T01:00:00Z",
  started_at: "2026-12-25T01:00:10Z",
  completed_at: "2026-12-25T01:01:40Z",
  result: null,
  error:
    "Request failed with Authorization: Bearer super-secret-bearer-token and DATABASE_URL=postgres://admin:TopSecretPass@db.internal:5432/prod",
  failure_reason: "agent_error_process_failure",
  branch_name: "selfdev/wave6-workbench",
  created_at: "2026-12-25T01:00:00Z",
};

const sampleItems: TimelineItem[] = [
  { seq: 1, type: "thinking", content: "Investigating failing test suite" },
  { seq: 2, type: "tool_use", tool: "Read", input: { file_path: "src/auth.ts" } },
  { seq: 3, type: "tool_result", tool: "Read", output: '"export const ok = true;"' },
  { seq: 4, type: "tool_use", tool: "Edit", input: { file_path: "src/auth.ts", old_string: "a", new_string: "b" } },
  { seq: 5, type: "tool_use", tool: "Bash", input: { command: "pnpm test" } },
  { seq: 6, type: "tool_result", tool: "Bash", output: '"FAIL src/auth.test.ts\\nexit code 1"' },
  { seq: 7, type: "tool_use", tool: "Bash", input: { command: "pnpm lint" } },
  { seq: 8, type: "tool_result", tool: "Bash", output: '"0 errors, 0 failed — all checks passed"' },
  { seq: 9, type: "tool_use", tool: "patch_apply", input: { changes: [{ path: "src/index.ts", kind: "update" }] } },
  { seq: 10, type: "tool_use", tool: "custom_writer", input: { path: "README.md", content: "# Hello" } },
  { seq: 11, type: "error", content: "Process crashed with SIGSEGV" },
  { seq: 12, type: "text", content: "Finished inspecting AuthService" },
];

describe("filterTranscriptItems", () => {
  it("returns all items unchanged when mode is all and query is empty", () => {
    const result = filterTranscriptItems(sampleItems, { mode: "all", query: "" });
    expect(result).toHaveLength(sampleItems.length);
    expect(result).not.toBe(sampleItems);
  });

  it("filters only errors and failing tool outputs without matching zero-error summaries", () => {
    const result = filterTranscriptItems(sampleItems, { mode: "errors", query: "" });
    expect(result.map((item) => item.seq)).toEqual([6, 11]);
  });

  it("filters file read, write, and edit tool calls including shape-matched tools", () => {
    const result = filterTranscriptItems(sampleItems, { mode: "files", query: "" });
    expect(result.map((item) => item.seq)).toEqual([2, 3, 4, 9, 10]);
  });

  it("applies case-insensitive keyword filtering across tool, content, input, and unwrapped output", () => {
    const byContent = filterTranscriptItems(sampleItems, { mode: "all", query: "authservice" });
    expect(byContent.map((item) => item.seq)).toEqual([12]);

    const byInput = filterTranscriptItems(sampleItems, { mode: "all", query: "PNPM LINT" });
    expect(byInput.map((item) => item.seq)).toEqual([7]);

    const byOutput = filterTranscriptItems(sampleItems, { mode: "all", query: "exit code 1" });
    expect(byOutput.map((item) => item.seq)).toEqual([6]);
  });

  it("combines mode and query filters", () => {
    const result = filterTranscriptItems(sampleItems, { mode: "files", query: "readme.md" });
    expect(result.map((item) => item.seq)).toEqual([10]);
  });

  it("ignores hidden tool details for error matching", () => {
    expect(
      isErrorTranscriptItem({
        seq: 99,
        type: "tool_result",
        tool: "Bash",
        output: "FATAL error",
        detailsHidden: true,
      }),
    ).toBe(false);
  });

  it("does not classify plain shell commands as file tool calls", () => {
    expect(
      isFileToolTranscriptItem({
        seq: 1,
        type: "tool_use",
        tool: "Bash",
        input: { command: "cat src/app.ts" },
      }),
    ).toBe(false);
  });
});

describe("buildRedactedDiagnosticBundle", () => {
  it("builds valid JSON and Markdown with task metadata, failure excerpts, and tool counts", () => {
    const fixedNow = new Date("2026-12-25T02:00:00Z");
    const messages: TimelineItem[] = [
      { seq: 1, type: "tool_use", tool: "Bash", input: { command: "pnpm test" } },
      { seq: 2, type: "tool_use", tool: "Read", input: { file_path: "src/db.ts" } },
      { seq: 3, type: "tool_use", tool: "Bash", input: { command: "curl -H 'Authorization: Bearer tok_123'" } },
      {
        seq: 4,
        type: "tool_result",
        tool: "Bash",
        output:
          '"Error: connect failed\\nAuthorization: Bearer my-live-bearer-token\\npostgres://pguser:s3cr3tPass@db.prod.local:5432/app\\nOPENAI_API_KEY=sk-1234567890abcdefghij12345\\nDB_PASSWORD=my-db-pass\\n{\\"API_KEY\\": \\"quoted-json-secret\\"}"',
      },
      {
        seq: 5,
        type: "error",
        content: "Fatal error connecting to postgresql://root:rootpass@10.0.0.1:5432/main with AUTH_TOKEN=abc-secret-token",
      },
    ];

    const bundle = buildRedactedDiagnosticBundle(sampleTask, messages, fixedNow);

    expect(bundle.filename).toBe("run-diagnostics-task-diag-01.json");
    expect(bundle.json.schema_version).toBe(1);
    expect(bundle.json.generated_at).toBe("2026-12-25T02:00:00.000Z");
    expect(bundle.json.task.duration_ms).toBe(90_000);
    expect(bundle.json.summary).toEqual({
      message_count: 5,
      error_count: 2,
      tool_call_count: 3,
      tool_counts: { Bash: 2, Read: 1 },
    });
    expect(bundle.json.failures).toHaveLength(2);

    const parsed = JSON.parse(bundle.jsonText) as typeof bundle.json;
    expect(parsed.task.id).toBe("task-diag-01");

    for (const surface of [bundle.jsonText, bundle.markdown]) {
      expect(surface).not.toContain("super-secret-bearer-token");
      expect(surface).not.toContain("my-live-bearer-token");
      expect(surface).not.toContain("TopSecretPass");
      expect(surface).not.toContain("s3cr3tPass");
      expect(surface).not.toContain("rootpass");
      expect(surface).not.toContain("postgres://");
      expect(surface).not.toContain("postgresql://");
      expect(surface).not.toContain("sk-1234567890abcdefghij12345");
      expect(surface).not.toContain("my-db-pass");
      expect(surface).not.toContain("quoted-json-secret");
      expect(surface).not.toContain("abc-secret-token");
    }

    expect(bundle.markdown).toContain("## Run Diagnostic Bundle");
    expect(bundle.markdown).toContain("`Bash`: 2");
    expect(bundle.markdown).toContain("`Read`: 1");
    expect(bundle.markdown).toContain("### Failure Excerpts");
    expect(bundle.markdown).toContain("[REDACTED");
  });

  it("redacts escaped JSON secrets in truncated outputs, tool_use inputs, and values containing escaped quotes", () => {
    const truncatedOutput = '"Error: env dump\\n{\\"API_KEY\\": \\"leaked-in-truncated\\"}';
    const nestedInput = JSON.stringify({
      command: 'echo {"API_KEY": "leaked-in-input", "PASSWORD": "part1\\"part2"}',
    });
    const unescapedWithEscapedQuote = '{"API_KEY": "first\\"second", "DB_PASSWORD": "tail\\\\"}';

    const redactedTruncated = redactDiagnosticText(truncatedOutput);
    const redactedInput = redactDiagnosticText(nestedInput);
    const redactedUnescaped = redactDiagnosticText(unescapedWithEscapedQuote);

    expect(redactedTruncated).not.toContain("leaked-in-truncated");
    expect(redactedTruncated).toContain("[REDACTED_CREDENTIAL]");

    expect(redactedInput).not.toContain("leaked-in-input");
    expect(redactedInput).not.toContain("part1");
    expect(redactedInput).not.toContain("part2");
    expect(JSON.parse(redactedInput)).toEqual({
      command: 'echo {"API_KEY": "[REDACTED_CREDENTIAL]", "PASSWORD": "[REDACTED_CREDENTIAL]"}',
    });

    expect(redactedUnescaped).not.toContain("first");
    expect(redactedUnescaped).not.toContain("second");
    expect(redactedUnescaped).not.toContain("tail");
    expect(JSON.parse(redactedUnescaped)).toEqual({
      API_KEY: "[REDACTED_CREDENTIAL]",
      DB_PASSWORD: "[REDACTED_CREDENTIAL]",
    });

    const bundle = buildRedactedDiagnosticBundle(
      sampleTask,
      [
        {
          seq: 1,
          type: "tool_result",
          tool: "Bash",
          output: truncatedOutput,
        },
        {
          seq: 2,
          type: "tool_use",
          tool: "Bash",
          input: {
            command: 'FAIL echo {"API_KEY": "leaked-in-bundle-input", "TOKEN": "head\\"tail"}',
          },
        },
      ],
      new Date("2026-12-25T02:00:00Z"),
    );

    for (const surface of [bundle.jsonText, bundle.markdown]) {
      expect(surface).not.toContain("leaked-in-truncated");
      expect(surface).not.toContain("leaked-in-bundle-input");
      expect(surface).not.toContain("head");
      expect(surface).not.toContain("tail");
    }
  });

  it("redacts truncated JSON secret values without closing quotes", () => {
    const unescapedTruncated = '{"API_KEY": "truncated-without-closing';
    const escapedTruncated = '"Error: env dump\\n{\\"API_KEY\\": \\"truncated-escaped-no-close';
    const nestedOuterClosed = '{"command":"echo {\\"API_KEY\\": \\"cut-before-outer"}';

    const r1 = redactDiagnosticText(unescapedTruncated);
    const r2 = redactDiagnosticText(escapedTruncated);
    const r3 = redactDiagnosticText(nestedOuterClosed);

    expect(r1).toBe('{"API_KEY": "[REDACTED_CREDENTIAL]');
    expect(r2).toBe('"Error: env dump\\n{\\"API_KEY\\": \\"[REDACTED_CREDENTIAL]');
    expect(JSON.parse(r3)).toEqual({
      command: 'echo {"API_KEY": "[REDACTED_CREDENTIAL]',
    });

    for (const output of [r1, r2, r3]) {
      expect(output).not.toContain("truncated-without-closing");
      expect(output).not.toContain("truncated-escaped-no-close");
      expect(output).not.toContain("cut-before-outer");
    }
  });

  it("handles long unclosed backslash runs in linear time without backtracking", () => {
    const pathological1 = `\\"API_KEY\\": \\"${"\\\\".repeat(1000)}UNCLOSED`;
    const pathological2 = `\\"API_KEY\\": \\"${"\\\\x".repeat(1000)}UNCLOSED`;

    const start = performance.now();
    const out1 = redactDiagnosticText(pathological1);
    const out2 = redactDiagnosticText(pathological2);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(200);
    expect(out1).toBe('\\"API_KEY\\": \\"[REDACTED_CREDENTIAL]');
    expect(out2).toBe('\\"API_KEY\\": \\"[REDACTED_CREDENTIAL]');
  });

  it("fully redacts DSN variants and prevents placeholder splitting or hostname leaks", () => {
    const cases = [
      "DATABASE_URL=postgres://admin:TopSecretPass@db.internal:5432/prod",
      "postgres://admin:TopSecretPass@db.internal:5432/prod?sslmode=require",
      "mongodb+srv://user:pass@cluster.mongodb.net/db",
      "rediss://:secret@redis.internal:6380/0",
      "amqps://user:pass@mq.internal:5671/vhost",
      "mariadb://root:secret@maria.internal:3306/app",
    ];

    const redacted = cases.map((line) => redactDiagnosticText(line));
    expect(redacted[0]).toBe("[REDACTED CREDENTIAL]");
    for (let i = 1; i < redacted.length; i += 1) {
      expect(redacted[i]).toBe("[REDACTED_CONNECTION_STRING]");
    }

    const joined = redacted.join("\n");
    for (const forbidden of [
      "TopSecretPass",
      "db.internal",
      "cluster.mongodb.net",
      "redis.internal",
      "mq.internal",
      "maria.internal",
      "mongodb+srv://",
      "rediss://",
      "amqps://",
      "mariadb://",
      "postgres://",
      "CONNECTION STRING]",
    ]) {
      expect(joined).not.toContain(forbidden);
    }

    // Truncated JSON-escaped output should not consume trailing escaped newline text.
    const escapedLine = redactDiagnosticText(
      '"Error: postgres://u:p@db.internal:5432/prod\\nstill-visible"',
    );
    expect(escapedLine).toBe('"Error: [REDACTED_CONNECTION_STRING]\\nstill-visible"');
  });

  it("redacts secrets before clipping long failure excerpts", () => {
    const padding = "x".repeat(385);
    const secret = "Bearer very_long_secret_token_spanning_the_clip_boundary_12345";
    const bundle = buildRedactedDiagnosticBundle(
      sampleTask,
      [{ seq: 1, type: "error", content: `${padding} ${secret}` }],
      new Date("2026-12-25T02:00:00Z"),
    );

    expect(bundle.jsonText).not.toContain("very_long_secret");
    expect(bundle.markdown).not.toContain("very_long_secret");
  });

  it("sanitizes filename stems and handles empty message lists", () => {
    const bundle = buildRedactedDiagnosticBundle(
      { ...sampleTask, id: "../bad/id:1", error: null, failure_reason: "", completed_at: null },
      [],
      new Date("2026-12-25T02:00:00Z"),
    );

    expect(bundle.filename).toBe("run-diagnostics-badid1.json");
    expect(bundle.json.task.duration_ms).toBeNull();
    expect(bundle.json.summary.tool_call_count).toBe(0);
    expect(bundle.json.failures).toEqual([]);
    expect(bundle.markdown).toContain("- None");
  });
});
