import type { AgentTask } from "@multica/core/types/agent";
import type { TraceStep } from "./build-steps";
import type { TimelineItem } from "./build-timeline";
import { redactSecrets } from "./redact";
import { unwrapToolOutput } from "./trace-event-presenter";

export type TranscriptFilterMode = "all" | "errors" | "files";

export interface TranscriptFilterOptions {
  mode: TranscriptFilterMode;
  query: string;
}

export interface DiagnosticBundleFailureExcerpt {
  seq: number;
  type: TimelineItem["type"];
  tool?: string;
  created_at?: string;
  excerpt: string;
}

export interface DiagnosticBundleJson {
  schema_version: 1;
  generated_at: string;
  task: {
    id: string;
    status: AgentTask["status"];
    agent_id: string;
    runtime_id: string;
    issue_id: string;
    failure_reason?: string | null;
    error?: string | null;
    branch_name?: string | null;
    created_at: string;
    started_at: string | null;
    completed_at: string | null;
    duration_ms: number | null;
  };
  summary: {
    message_count: number;
    error_count: number;
    tool_call_count: number;
    tool_counts: Record<string, number>;
  };
  failures: DiagnosticBundleFailureExcerpt[];
}

export interface RedactedDiagnosticBundle {
  filename: string;
  json: DiagnosticBundleJson;
  jsonText: string;
  markdown: string;
}

const MAX_QUERY_OUTPUT_CHARS = 4000;
const MAX_FAILURE_EXCERPTS = 20;
const MAX_FAILURE_EXCERPT_CHARS = 400;

const FILE_TOOL_NAMES = new Set([
  "read",
  "read_file",
  "view",
  "view_file",
  "write",
  "write_file",
  "edit",
  "edit_file",
  "multi_edit",
  "multiedit",
  "notebook_edit",
  "notebookedit",
  "replace_file_content",
  "multi_replace_file_content",
  "str_replace",
  "str_replace_editor",
  "patch",
  "patch_apply",
  "apply_patch",
  "create_file",
  "delete_file",
  "remove_file",
  "append_file",
  "save_file",
  "glob",
]);

const BENIGN_ZERO_COUNTS_RE = /\b(?:0\s+(?:errors?|failures?|failed|failing)|no\s+errors?)\b/gi;
const JSON_IS_ERROR_RE = /"is_error"\s*:\s*true/i;
const NON_ZERO_EXIT_RE = /\bexit(?:ed with)?(?:\s+(?:code|status))?[\s:=]+[1-9]\d*\b/i;
const ERROR_KEYWORD_RE =
  /\b(?:error|failed|failure|exception|traceback|panic|fatal|stderr|errno|enoent|eacces|eaddrinuse|segfault|command not found|permission denied|syntaxerror|typeerror|referenceerror|assertionerror)\b/i;
const ERROR_MARKER_RE = /(?:^|\s)(?:FAIL|ERR!)(?:\s|:|$)/m;

// Pre-pass runs before redactSecrets so full DSNs (including host/port/db and
// +srv / TLS variants) collapse to a space-free placeholder that \S+ rules
// cannot split. Post-pass scans JSON-quoted secrets (both unescaped `"` and
// escaped `\"`) in O(n) linear time to avoid regex backtracking on truncated
// values containing long backslash runs, and also redacts values truncated
// before their closing quote.
const DSN_URL_RE =
  /(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s"'`),;\\]+/gi;
const SECRET_KEY_NAMES =
  "[A-Z0-9_]*?(?:API_KEY|API_SECRET|SECRET_KEY|SECRET|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|DATABASE_URL|DB_PASSWORD|DB_URL|REDIS_URL|PASSWORD|TOKEN|AUTHORIZATION)";
const JSON_SECRET_KEY_OPEN_RE = new RegExp(
  `(\\\\"|")${SECRET_KEY_NAMES}\\1\\s*:\\s*\\1`,
  "gi",
);

function redactJsonSecretValues(text: string): string {
  JSON_SECRET_KEY_OPEN_RE.lastIndex = 0;
  let result = "";
  let cursor = 0;

  while (cursor < text.length) {
    JSON_SECRET_KEY_OPEN_RE.lastIndex = cursor;
    const match = JSON_SECRET_KEY_OPEN_RE.exec(text);
    if (!match) {
      result += text.slice(cursor);
      break;
    }

    const quote = match[1]!;
    const valueStart = match.index + match[0].length;
    result += text.slice(cursor, valueStart);

    let i = valueStart;
    let closed = false;

    if (quote === '"') {
      while (i < text.length) {
        const ch = text[i]!;
        if (ch === "\\") {
          i += i + 1 < text.length ? 2 : 1;
          continue;
        }
        if (ch === '"') {
          result += '[REDACTED_CREDENTIAL]"';
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        result += "[REDACTED_CREDENTIAL]";
      }
    } else {
      while (i < text.length) {
        const ch = text[i]!;
        if (ch === '"') {
          // Unescaped outer quote: inner escaped value was truncated before closing `\"`.
          result += "[REDACTED_CREDENTIAL]";
          closed = true;
          break;
        }
        if (ch === "\\") {
          let bsEnd = i;
          while (bsEnd < text.length && text[bsEnd] === "\\") bsEnd += 1;
          const bsCount = bsEnd - i;

          if (bsEnd < text.length && text[bsEnd] === '"') {
            if (bsCount % 2 === 0) {
              // Even backslashes before `"` means the quote is unescaped (outer JSON boundary).
              result += "[REDACTED_CREDENTIAL]";
              i = bsEnd;
              closed = true;
              break;
            }
            if (bsCount % 4 === 1) {
              // 1, 5, 9, ... backslashes before `"` closes the 1-layer escaped JSON value.
              result += '[REDACTED_CREDENTIAL]\\"';
              i = bsEnd + 1;
              closed = true;
              break;
            }
            // 3, 7, 11, ... backslashes before `"` is an escaped quote inside the inner value.
            i = bsEnd + 1;
            continue;
          }

          i = bsEnd;
          continue;
        }
        i += 1;
      }
      if (!closed) {
        result += "[REDACTED_CREDENTIAL]";
      }
    }

    cursor = i;
  }

  return result;
}

/** Redact secrets, Bearer tokens, connection strings, and sensitive env values. */
export function redactDiagnosticText(text: string): string {
  const withoutDsns = text.replace(DSN_URL_RE, "[REDACTED_CONNECTION_STRING]");
  return redactJsonSecretValues(redactSecrets(withoutDsns));
}

function normalizedOutput(item: TimelineItem): string {
  if (!item.output) return "";
  return item.type === "tool_result" ? unwrapToolOutput(item.output) : item.output;
}

/** Returns true when a timeline item represents an error or failing tool output. */
export function isErrorTranscriptItem(item: TimelineItem): boolean {
  if (item.detailsHidden) return false;
  if (item.type === "error") return true;
  if (item.type !== "tool_result" && item.type !== "tool_use") return false;

  const text = `${normalizedOutput(item)}\n${item.content ?? ""}`.trim();
  if (!text) return false;
  if (JSON_IS_ERROR_RE.test(text)) return true;
  if (NON_ZERO_EXIT_RE.test(text)) return true;

  const scrubbed = text.replace(BENIGN_ZERO_COUNTS_RE, "");
  return ERROR_KEYWORD_RE.test(scrubbed) || ERROR_MARKER_RE.test(scrubbed);
}

/** Returns true when a timeline item is a file read/write/edit tool call. */
export function isFileToolTranscriptItem(item: TimelineItem): boolean {
  if (item.type !== "tool_use" && item.type !== "tool_result") return false;

  const toolName = (item.tool ?? "").trim().toLowerCase();
  if (FILE_TOOL_NAMES.has(toolName)) return true;

  if (item.type === "tool_use" && item.input) {
    const { input } = item;
    if (
      typeof input.file_path === "string" ||
      typeof input.path === "string" ||
      typeof input.old_string === "string" ||
      typeof input.new_string === "string" ||
      typeof input.notebook_path === "string" ||
      Array.isArray(input.changes)
    ) {
      return true;
    }
  }

  return false;
}

function itemSearchHaystack(item: TimelineItem): string {
  const parts: string[] = [];
  if (item.tool) parts.push(item.tool);
  if (item.content) parts.push(item.content);
  if (item.input) parts.push(JSON.stringify(item.input));
  if (item.output) parts.push(normalizedOutput(item).slice(0, MAX_QUERY_OUTPUT_CHARS));
  return parts.join(" ");
}

function matchesQuery(
  item: TimelineItem,
  normalizedQuery: string,
  formatText?: (text: string) => string,
): boolean {
  if (!normalizedQuery) return true;
  const raw = itemSearchHaystack(item);
  if (raw.toLowerCase().includes(normalizedQuery)) return true;
  if (formatText && formatText(raw).toLowerCase().includes(normalizedQuery)) return true;
  return false;
}

function matchesMode(item: TimelineItem, mode: TranscriptFilterMode): boolean {
  if (mode === "all") return true;
  if (mode === "errors") return isErrorTranscriptItem(item);
  return isFileToolTranscriptItem(item);
}

/**
 * Pure client-side filter over raw transcript timeline items.
 * Does not mutate `items` and preserves default ordering.
 */
export function filterTranscriptItems(
  items: readonly TimelineItem[],
  options: TranscriptFilterOptions,
): TimelineItem[] {
  const normalizedQuery = options.query.trim().toLowerCase();
  if (options.mode === "all" && normalizedQuery.length === 0) {
    return [...items];
  }
  return items.filter(
    (item) => matchesMode(item, options.mode) && matchesQuery(item, normalizedQuery),
  );
}

/**
 * Step-level predicate mirroring `filterTranscriptItems` so paired tool calls
 * stay attached to their results inside `AgentTranscriptDialog`.
 */
export function matchesTranscriptStepFilter(
  step: TraceStep,
  options: TranscriptFilterOptions,
  formatText?: (text: string) => string,
): boolean {
  const normalizedQuery = options.query.trim().toLowerCase();
  const members: TimelineItem[] =
    step.kind === "call"
      ? [step.call, step.result].filter((entry): entry is TimelineItem => entry !== undefined)
      : [step.item];

  if (options.mode !== "all" && !members.some((item) => matchesMode(item, options.mode))) {
    return false;
  }
  if (
    normalizedQuery.length > 0 &&
    !members.some((item) => matchesQuery(item, normalizedQuery, formatText))
  ) {
    return false;
  }
  return true;
}

function computeDurationMs(task: AgentTask): number | null {
  const startIso = task.started_at ?? task.dispatched_at;
  if (!startIso || !task.completed_at) return null;
  const start = new Date(startIso).getTime();
  const end = new Date(task.completed_at).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

function formatDurationLabel(durationMs: number | null): string {
  if (durationMs === null) return "—";
  const seconds = Math.floor(durationMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${minutes}m ${secs}s`;
}

function clipExcerpt(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_FAILURE_EXCERPT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_FAILURE_EXCERPT_CHARS)}...`;
}

function safeFilenameStem(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  return cleaned || "task";
}

function buildFailureExcerpt(item: TimelineItem): string {
  const raw =
    item.type === "tool_result"
      ? normalizedOutput(item) || item.content || ""
      : item.type === "tool_use"
        ? item.input
          ? JSON.stringify(item.input)
          : ""
        : item.content || normalizedOutput(item) || "";
  // Redact before clipping so a secret spanning the boundary never leaks a prefix.
  return clipExcerpt(redactDiagnosticText(raw));
}

function formatMarkdown(bundle: DiagnosticBundleJson): string {
  const lines: string[] = [
    "## Run Diagnostic Bundle",
    "",
    `- **Task ID**: \`${bundle.task.id}\``,
    `- **Status**: ${bundle.task.status}`,
    `- **Agent ID**: \`${bundle.task.agent_id || "—"}\``,
    `- **Runtime ID**: \`${bundle.task.runtime_id || "—"}\``,
    `- **Issue ID**: \`${bundle.task.issue_id || "—"}\``,
    `- **Duration**: ${formatDurationLabel(bundle.task.duration_ms)}`,
    `- **Generated At**: ${bundle.generated_at}`,
  ];

  if (bundle.task.branch_name) {
    lines.push(`- **Branch**: \`${bundle.task.branch_name}\``);
  }
  if (bundle.task.failure_reason) {
    lines.push(`- **Failure Reason**: ${bundle.task.failure_reason}`);
  }
  if (bundle.task.error) {
    lines.push(`- **Error**: ${bundle.task.error}`);
  }

  lines.push(
    "",
    "### Summary",
    "",
    `- Messages: ${bundle.summary.message_count}`,
    `- Error entries: ${bundle.summary.error_count}`,
    `- Tool calls: ${bundle.summary.tool_call_count}`,
    "",
    "### Tool Calls",
    "",
  );

  const toolEntries = Object.entries(bundle.summary.tool_counts);
  if (toolEntries.length === 0) {
    lines.push("- None");
  } else {
    for (const [tool, count] of toolEntries) {
      lines.push(`- \`${tool}\`: ${count}`);
    }
  }

  lines.push("", "### Failure Excerpts", "");

  if (bundle.failures.length === 0) {
    lines.push("- None");
  } else {
    for (const failure of bundle.failures) {
      const toolLabel = failure.tool ? ` (${failure.tool})` : "";
      lines.push(`- \`#${failure.seq}\` [${failure.type}]${toolLabel}`);
      if (failure.excerpt) {
        lines.push("```text", failure.excerpt, "```");
      }
    }
  }

  return redactDiagnosticText(lines.join("\n"));
}

/**
 * Build a redacted JSON + Markdown diagnostic bundle for troubleshooting a run.
 * Includes task metadata, error/failure excerpts, and tool call counts while
 * scrubbing Bearer tokens, connection strings, and sensitive environment values.
 */
export function buildRedactedDiagnosticBundle(
  task: AgentTask,
  messages: readonly TimelineItem[],
  now: Date = new Date(),
): RedactedDiagnosticBundle {
  const toolCountsMap = new Map<string, number>();
  let toolCallCount = 0;
  let errorCount = 0;
  const failures: DiagnosticBundleFailureExcerpt[] = [];

  for (const item of messages) {
    if (item.type === "tool_use") {
      toolCallCount += 1;
      const key = redactDiagnosticText(item.tool?.trim() || "unknown");
      toolCountsMap.set(key, (toolCountsMap.get(key) ?? 0) + 1);
    }

    if (isErrorTranscriptItem(item)) {
      errorCount += 1;
      if (failures.length < MAX_FAILURE_EXCERPTS) {
        failures.push({
          seq: item.seq,
          type: item.type,
          ...(item.tool ? { tool: redactDiagnosticText(item.tool) } : {}),
          ...(item.created_at ? { created_at: item.created_at } : {}),
          excerpt: buildFailureExcerpt(item),
        });
      }
    }
  }

  const toolCounts: Record<string, number> = {};
  for (const [tool, count] of Array.from(toolCountsMap.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    toolCounts[tool] = count;
  }

  const json: DiagnosticBundleJson = {
    schema_version: 1,
    generated_at: now.toISOString(),
    task: {
      id: task.id,
      status: task.status,
      agent_id: task.agent_id,
      runtime_id: task.runtime_id,
      issue_id: task.issue_id,
      failure_reason: task.failure_reason ? redactDiagnosticText(task.failure_reason) : null,
      error: task.error ? redactDiagnosticText(task.error) : null,
      branch_name: task.branch_name ? redactDiagnosticText(task.branch_name) : null,
      created_at: task.created_at,
      started_at: task.started_at,
      completed_at: task.completed_at,
      duration_ms: computeDurationMs(task),
    },
    summary: {
      message_count: messages.length,
      error_count: errorCount,
      tool_call_count: toolCallCount,
      tool_counts: toolCounts,
    },
    failures,
  };

  const jsonText = JSON.stringify(json, null, 2);
  const markdown = formatMarkdown(json);

  return {
    filename: `run-diagnostics-${safeFilenameStem(task.id)}.json`,
    json,
    jsonText,
    markdown,
  };
}
