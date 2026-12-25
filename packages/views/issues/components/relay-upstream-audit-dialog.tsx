"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import { toast } from "sonner";
import { api } from "@multica/core/api";
import type { Agent, Issue, Project } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import { Input } from "@multica/ui/components/ui/input";
import { Label } from "@multica/ui/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@multica/ui/components/ui/select";
import { Textarea } from "@multica/ui/components/ui/textarea";
import {
  AlertTriangle,
  Bug,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileCode,
  Filter,
  GitBranch,
  Loader2,
  Scan,
  Search,
  Send,
  Shield,
  Sparkles,
  Terminal,
  Upload,
  X,
  Zap,
} from "@multica/ui/icons";
import { copyText } from "@multica/ui/lib/clipboard";
import { useT } from "../../i18n";

export type UpstreamAuditCategory = "security" | "bugfix" | "daemon" | "perf";
export type UpstreamAuditPriority = "P0" | "P1" | "P2";

export interface UpstreamAuditSummary {
  candidates: number;
  already_ported: number;
  excluded: number;
  skipped: number;
  by_category: Record<UpstreamAuditCategory, number>;
}

export interface UpstreamAuditCandidate {
  sha: string;
  short_sha: string;
  subject: string;
  author: string;
  date: string;
  url: string;
  files: string[];
  status: string;
  category: string;
  categories: string[];
  priority: UpstreamAuditPriority;
  score: number;
  reasons: string[];
}

export interface UpstreamAuditFilteredItem {
  sha: string;
  short_sha: string;
  subject: string;
  status: string;
  reason: string;
}

export interface UpstreamAuditReport {
  repo: string;
  source: string;
  generated_at?: string;
  total_inspected: number;
  summary: UpstreamAuditSummary;
  candidates: UpstreamAuditCandidate[];
  filtered: UpstreamAuditFilteredItem[];
}

export type ParseUpstreamAuditError =
  | "empty"
  | "invalid_json"
  | "invalid_schema";

export type ParseUpstreamAuditResult =
  | { ok: true; report: UpstreamAuditReport }
  | { ok: false; error: ParseUpstreamAuditError };

export const UPSTREAM_AUDIT_CLI_COMMAND = "node scripts/upstream-audit.mjs --json";

const NONE_PROJECT_VALUE = "__none__";
const DEFAULT_REPO = "multica-ai/multica";
const CATEGORY_KEYS: readonly UpstreamAuditCategory[] = [
  "security",
  "bugfix",
  "daemon",
  "perf",
];
const PRIORITY_KEYS: readonly UpstreamAuditPriority[] = ["P0", "P1", "P2"];

export const SAMPLE_UPSTREAM_AUDIT_REPORT: UpstreamAuditReport = {
  repo: "multica-ai/multica",
  source: "sample:upstream-audit",
  generated_at: "2026-12-25T03:00:00.000Z",
  total_inspected: 12,
  summary: {
    candidates: 4,
    already_ported: 3,
    excluded: 3,
    skipped: 2,
    by_category: {
      security: 1,
      bugfix: 3,
      daemon: 1,
      perf: 1,
    },
  },
  candidates: [
    {
      sha: "a1b2c3d40e1f2a3b4c5d6e7f8091a2b3c4d5e6f7",
      short_sha: "a1b2c3d",
      subject: "fix(security): redact bearer tokens from daemon stderr diagnostics",
      author: "upstream-sec",
      date: "2026-12-24T14:20:00Z",
      url: "https://github.com/multica-ai/multica/commit/a1b2c3d40e1f2a3b4c5d6e7f8091a2b3c4d5e6f7",
      files: [
        "server/pkg/agent/redact.go",
        "server/pkg/agent/redact_test.go",
      ],
      status: "candidate",
      category: "security",
      categories: ["security", "bugfix"],
      priority: "P0",
      score: 115,
      reasons: ["matched:security", "matched:bugfix"],
    },
    {
      sha: "9f8e7d6c5b4a392817263544536271809abcdef0",
      short_sha: "9f8e7d6",
      subject: "fix(daemon): prevent duplicate task claim delivery after reconnect race",
      author: "upstream-core",
      date: "2026-12-24T09:15:00Z",
      url: "https://github.com/multica-ai/multica/commit/9f8e7d6c5b4a392817263544536271809abcdef0",
      files: [
        "server/internal/daemon/runner.go",
        "server/internal/daemon/runner_test.go",
      ],
      status: "candidate",
      category: "bugfix",
      categories: ["bugfix", "daemon"],
      priority: "P1",
      score: 75,
      reasons: ["matched:bugfix", "matched:daemon"],
    },
    {
      sha: "4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9012345678",
      short_sha: "4d5e6f7",
      subject: "fix(issues): avoid nil pointer panic when resolving empty comment thread",
      author: "upstream-api",
      date: "2026-12-23T18:40:00Z",
      url: "https://github.com/multica-ai/multica/commit/4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9012345678",
      files: [
        "server/internal/handler/comment.go",
        "server/internal/handler/comment_test.go",
      ],
      status: "candidate",
      category: "bugfix",
      categories: ["bugfix"],
      priority: "P1",
      score: 60,
      reasons: ["matched:bugfix"],
    },
    {
      sha: "2c3b4a5968778899aabbccddeeff001122334455",
      short_sha: "2c3b4a5",
      subject: "perf(queries): batch workspace issue status lookups on board refresh",
      author: "upstream-perf",
      date: "2026-12-22T11:05:00Z",
      url: "https://github.com/multica-ai/multica/commit/2c3b4a5968778899aabbccddeeff001122334455",
      files: [
        "packages/core/issues/queries.ts",
      ],
      status: "candidate",
      category: "perf",
      categories: ["perf"],
      priority: "P2",
      score: 45,
      reasons: ["matched:perf"],
    },
  ],
  filtered: [
    {
      sha: "e5f60718293a4b5c6d7e8f901234567c",
      short_sha: "e5f6071",
      subject: "feat(billing): add seat quota banner",
      status: "excluded",
      reason: "excluded:billing",
    },
    {
      sha: "f60718293a4b5c6d7e8f901234567d",
      short_sha: "f607182",
      subject: "chore(cloud): update hosted deploy config",
      status: "excluded",
      reason: "excluded:cloud",
    },
    {
      sha: "0718293a4b5c6d7e8f901234567e",
      short_sha: "0718293",
      subject: "chore(storybook): add card variant story",
      status: "excluded",
      reason: "excluded:storybook",
    },
  ],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function asNonNegativeNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function isSafeExternalUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

function normalizePriority(
  value: unknown,
  primaryCategory: string,
  score: number,
): UpstreamAuditPriority {
  if (typeof value === "string") {
    const upper = value.trim().toUpperCase();
    if (upper === "P0" || upper === "P1" || upper === "P2") {
      return upper;
    }
  }
  if (primaryCategory === "security" || score >= 100) return "P0";
  if (primaryCategory === "bugfix" || primaryCategory === "daemon" || score >= 60) {
    return "P1";
  }
  return "P2";
}

function normalizeCandidate(raw: unknown): UpstreamAuditCandidate | null {
  if (!isRecord(raw)) return null;
  const sha = asString(raw.sha);
  const subject = asString(raw.subject);
  if (!sha || !subject) return null;

  const shortSha = asString(raw.short_sha) || sha.slice(0, 7);
  const categories = asStringArray(raw.categories);
  const explicitCategory = asString(raw.category);
  if (categories.length === 0 && explicitCategory) {
    categories.push(explicitCategory);
  }
  const category = explicitCategory || categories[0] || "bugfix";
  const score =
    typeof raw.score === "number" && Number.isFinite(raw.score) ? raw.score : 0;

  return {
    sha,
    short_sha: shortSha,
    subject,
    author: asString(raw.author),
    date: asString(raw.date),
    url: asString(raw.url),
    files: asStringArray(raw.files),
    status: asString(raw.status, "candidate"),
    category,
    categories,
    priority: normalizePriority(raw.priority, category, score),
    score,
    reasons: asStringArray(raw.reasons),
  };
}

function normalizeFilteredItem(raw: unknown): UpstreamAuditFilteredItem | null {
  if (!isRecord(raw)) return null;
  const sha = asString(raw.sha);
  const subject = asString(raw.subject);
  if (!sha && !subject) return null;
  return {
    sha,
    short_sha: asString(raw.short_sha) || sha.slice(0, 7),
    subject,
    status: asString(raw.status, "skipped"),
    reason: asString(raw.reason),
  };
}

export function parseUpstreamAuditReport(raw: string): ParseUpstreamAuditResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "empty" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "invalid_json" };
  }

  if (!isRecord(parsed) || !Array.isArray(parsed.candidates)) {
    return { ok: false, error: "invalid_schema" };
  }

  const candidates = parsed.candidates
    .map(normalizeCandidate)
    .filter((item): item is UpstreamAuditCandidate => item !== null);

  const filtered = Array.isArray(parsed.filtered)
    ? parsed.filtered
        .map(normalizeFilteredItem)
        .filter((item): item is UpstreamAuditFilteredItem => item !== null)
    : [];

  const computedByCategory: Record<UpstreamAuditCategory, number> = {
    security: 0,
    bugfix: 0,
    daemon: 0,
    perf: 0,
  };
  for (const candidate of candidates) {
    for (const cat of candidate.categories) {
      if (
        cat === "security" ||
        cat === "bugfix" ||
        cat === "daemon" ||
        cat === "perf"
      ) {
        computedByCategory[cat] += 1;
      }
    }
  }

  const rawSummary = isRecord(parsed.summary) ? parsed.summary : {};
  const rawByCategory = isRecord(rawSummary.by_category)
    ? rawSummary.by_category
    : {};

  const alreadyPortedFallback = filtered.filter(
    (item) => item.status === "already_ported",
  ).length;
  const excludedFallback = filtered.filter(
    (item) => item.status === "excluded",
  ).length;
  const skippedFallback = filtered.filter(
    (item) => item.status === "skipped",
  ).length;

  const summary: UpstreamAuditSummary = {
    candidates: asNonNegativeNumber(rawSummary.candidates, candidates.length),
    already_ported: asNonNegativeNumber(
      rawSummary.already_ported,
      alreadyPortedFallback,
    ),
    excluded: asNonNegativeNumber(rawSummary.excluded, excludedFallback),
    skipped: asNonNegativeNumber(rawSummary.skipped, skippedFallback),
    by_category: {
      security: asNonNegativeNumber(
        rawByCategory.security,
        computedByCategory.security,
      ),
      bugfix: asNonNegativeNumber(
        rawByCategory.bugfix,
        computedByCategory.bugfix,
      ),
      daemon: asNonNegativeNumber(
        rawByCategory.daemon,
        computedByCategory.daemon,
      ),
      perf: asNonNegativeNumber(rawByCategory.perf, computedByCategory.perf),
    },
  };

  const generatedAt = asString(parsed.generated_at);

  return {
    ok: true,
    report: {
      repo: asString(parsed.repo, DEFAULT_REPO) || DEFAULT_REPO,
      source: asString(parsed.source, "pasted-json") || "pasted-json",
      ...(generatedAt ? { generated_at: generatedAt } : {}),
      total_inspected: asNonNegativeNumber(
        parsed.total_inspected,
        candidates.length + filtered.length,
      ),
      summary,
      candidates,
      filtered,
    },
  };
}

export function buildUpstreamPortBrief(
  candidate: UpstreamAuditCandidate,
  repo: string,
): string {
  const safeRepo = repo.trim() || DEFAULT_REPO;
  const categoryList =
    candidate.categories.length > 0
      ? candidate.categories.join(", ")
      : candidate.category || "unspecified";
  const reasonList =
    candidate.reasons.length > 0
      ? candidate.reasons.join(", ")
      : "manual review";
  const linkLine = isSafeExternalUrl(candidate.url)
    ? `${candidate.url}`
    : "N/A (no safe http(s) URL provided)";
  const fileMapLines =
    candidate.files.length > 0
      ? candidate.files.map((file) => `- \`${file}\`（参考上游变更路径，移植前先核对 AgentRelayDock 对应模块）`)
      : ["- 先在 AgentRelayDock 中检索与该提交主题对应的模块与测试文件，再确定最小改动落点。"];

  return [
    "## 1. 工作区与红线",
    `- 上游仓库：\`${safeRepo}\``,
    `- 上游 Commit：\`${candidate.sha}\`（短 SHA：\`${candidate.short_sha}\`）`,
    `- 上游链接：${linkLine}`,
    `- 优先级 / 价值分：\`${candidate.priority}\` / \`${candidate.score}\``,
    `- 分类：\`${categoryList}\``,
    `- 入选理由：${reasonList}`,
    "- 独立架构红线：不抄袭商业化/云端逻辑、保持 AgentRelayDock 独立架构、补齐单测。",
    "- 严禁修改无关模块、严禁新增压制注释（`eslint-disable`、`@ts-ignore`）、严禁 `git push`。",
    "",
    "## 2. File Map",
    ...fileMapLines,
    "",
    "## 3. 改动需求",
    `1. 评估并借鉴上游提交 \`${candidate.short_sha}\`（${candidate.subject}）中的核心修复或优化思路。`,
    `2. 结合分类（\`${categoryList}\`）与入选理由（${reasonList}），在 AgentRelayDock 独立架构下做最小侵入式移植。`,
    "3. 若上游实现涉及云端、计费或商业化假设，仅提取通用工程防御或性能改进，剔除无关部分。",
    "4. 保持既有 API 兼容性、i18n 规范与包边界约束。",
    "",
    "## 4. 明确不做（Non-Goals）",
    "- 不抄袭商业化/云端逻辑（billing / cloud / hosted / marketing / storybook）。",
    "- 不破坏 AgentRelayDock 独立架构，不引入历史 fork 的远端配置或无关重构。",
    "- 不新增未经请求的数据库迁移或第三方依赖。",
    "",
    "## 5. 环境与执行约束",
    "- 在隔离工作区执行，不触碰主开发目录。",
    "- 所有命令前先 `source \"$HOME/.local/share/agentrelaydock/activate.sh\"`。",
    "- 所有测试与静态检查必须前台同步等待退出，严禁后台运行。",
    "- 仅在当前任务分支做本地 `git commit`，严禁 `git push`。",
    "",
    "## 6. 测试与验收契约",
    "- 必须补齐单测覆盖本次移植行为与回归场景（优先覆盖边界与失败路径）。",
    "- 运行改动模块的定向测试、ESLint 与 typecheck 并确认全部通过。",
    "- 在交付评论中记录借鉴点、取舍依据（为何保留/剔除）、改动文件清单与实跑测试结果。",
  ].join("\n");
}

interface UpstreamAuditCopy {
  title: string;
  description: string;
  cliLabel: string;
  copyCli: string;
  copiedCli: string;
  copyCliSuccess: string;
  copyCliFailed: string;
  uploadJson: string;
  loadSample: string;
  loadSampleSuccess: string;
  jsonInputLabel: string;
  jsonPlaceholder: string;
  parseButton: string;
  clearButton: string;
  errorEmpty: string;
  errorInvalidJson: string;
  errorInvalidSchema: string;
  errorFileRead: string;
  summaryInspected: string;
  summaryCandidates: string;
  summaryPorted: string;
  summaryFiltered: string;
  summaryFilteredDetail: (excluded: number, skipped: number) => string;
  reportMeta: (repo: string, source: string) => string;
  projectLabel: string;
  projectNone: string;
  noManagerTitle: string;
  noManagerHint: string;
  categoryLabel: string;
  priorityLabel: string;
  filterAll: string;
  searchPlaceholder: string;
  searchAriaLabel: string;
  scoreLabel: (score: number) => string;
  openCommitTitle: string;
  dispatchLabel: string;
  dispatchingLabel: string;
  dispatchedLabel: string;
  dispatchSuccess: (shortSha: string, identifier: string) => string;
  dispatchFailed: (shortSha: string) => string;
  dispatchTitlePrefix: (shortSha: string) => string;
  emptyReportHint: string;
  noCandidates: string;
  noFilteredMatches: string;
  resetFilters: string;
  closeLabel: string;
  footerCount: (shown: number, total: number) => string;
  categoryLabels: Record<UpstreamAuditCategory, string>;
}

function getUpstreamAuditCopy(isZh: boolean): UpstreamAuditCopy {
  if (isZh) {
    return {
      title: "上游 Multica 巡检台",
      description:
        "导入 upstream-audit JSON 报告，筛选高价值提交并一键派给管理 AI 生成移植任务。",
      cliLabel: "采集命令",
      copyCli: "复制命令",
      copiedCli: "已复制",
      copyCliSuccess: "已复制采集命令",
      copyCliFailed: "复制失败，请手动复制命令。",
      uploadJson: "上传 JSON",
      loadSample: "加载演示样例",
      loadSampleSuccess: "已加载演示样例报告",
      jsonInputLabel: "审计报告 JSON",
      jsonPlaceholder: "粘贴 node scripts/upstream-audit.mjs --json 输出的 JSON…",
      parseButton: "解析报告",
      clearButton: "清空",
      errorEmpty: "请先粘贴 JSON 内容或上传 .json 文件。",
      errorInvalidJson: "JSON 格式无效，请检查内容是否完整。",
      errorInvalidSchema: "报告结构不合法：缺少 candidates 数组。",
      errorFileRead: "读取文件失败，请确认文件为 UTF-8 JSON。",
      summaryInspected: "检查总数",
      summaryCandidates: "高价值候选",
      summaryPorted: "已移植",
      summaryFiltered: "已过滤",
      summaryFilteredDetail: (excluded, skipped) =>
        `排除 ${excluded} · 跳过 ${skipped}`,
      reportMeta: (repo, source) => `${repo} · ${source}`,
      projectLabel: "目标项目（可选）",
      projectNone: "不指定项目",
      noManagerTitle: "未配置活跃管理 AI（relay_manager）",
      noManagerHint: "当前工作区无活跃管理 AI，派单按钮已禁用。请先在智能体设置中配置 relay_manager。",
      categoryLabel: "分类",
      priorityLabel: "优先级",
      filterAll: "全部",
      searchPlaceholder: "搜索标题、SHA、分类或入选理由…",
      searchAriaLabel: "搜索上游候选提交",
      scoreLabel: (score) => `价值分 ${score}`,
      openCommitTitle: "在新标签页打开上游提交",
      dispatchLabel: "派给管理 AI 移植",
      dispatchingLabel: "派单中…",
      dispatchedLabel: "已派单",
      dispatchSuccess: (shortSha, identifier) =>
        `已派单移植 ${shortSha}：${identifier}`,
      dispatchFailed: (shortSha) =>
        `派单失败（${shortSha}），请稍后重试。`,
      dispatchTitlePrefix: (shortSha) => `[Upstream Port ${shortSha}]`,
      emptyReportHint:
        "粘贴 JSON、上传报告文件，或点击「加载演示样例」快速体验筛选与一键派单。",
      noCandidates: "当前报告没有待评估的高价值候选提交。",
      noFilteredMatches: "当前筛选条件下没有匹配的候选提交。",
      resetFilters: "重置筛选",
      closeLabel: "关闭",
      footerCount: (shown, total) => `显示 ${shown} / ${total} 条候选`,
      categoryLabels: {
        security: "安全",
        bugfix: "缺陷修复",
        daemon: "Daemon",
        perf: "性能",
      },
    };
  }

  return {
    title: "Upstream Multica Audit",
    description:
      "Import upstream-audit JSON reports, filter high-value commits, and dispatch port briefs to Management AI.",
    cliLabel: "CLI command",
    copyCli: "Copy CLI",
    copiedCli: "Copied",
    copyCliSuccess: "Copied CLI command",
    copyCliFailed: "Failed to copy command. Please copy it manually.",
    uploadJson: "Upload JSON",
    loadSample: "Load Sample",
    loadSampleSuccess: "Sample audit report loaded",
    jsonInputLabel: "Audit report JSON",
    jsonPlaceholder: "Paste JSON output from node scripts/upstream-audit.mjs --json…",
    parseButton: "Parse report",
    clearButton: "Clear",
    errorEmpty: "Paste JSON content or upload a .json file first.",
    errorInvalidJson: "Invalid JSON syntax. Please check the pasted payload.",
    errorInvalidSchema: "Invalid report schema: missing candidates array.",
    errorFileRead: "Could not read file. Ensure it is a valid UTF-8 JSON file.",
    summaryInspected: "Inspected",
    summaryCandidates: "Candidates",
    summaryPorted: "Already ported",
    summaryFiltered: "Filtered",
    summaryFilteredDetail: (excluded, skipped) =>
      `${excluded} excluded · ${skipped} skipped`,
    reportMeta: (repo, source) => `${repo} · ${source}`,
    projectLabel: "Project (optional)",
    projectNone: "No project",
    noManagerTitle: "No active Manager AI (relay_manager)",
    noManagerHint:
      "Dispatch is disabled because no active relay_manager agent is configured in this workspace.",
    categoryLabel: "Category",
    priorityLabel: "Priority",
    filterAll: "All",
    searchPlaceholder: "Search subject, SHA, category, or reason…",
    searchAriaLabel: "Search upstream commit candidates",
    scoreLabel: (score) => `Score ${score}`,
    openCommitTitle: "Open upstream commit in new tab",
    dispatchLabel: "Dispatch Port",
    dispatchingLabel: "Dispatching…",
    dispatchedLabel: "Dispatched",
    dispatchSuccess: (shortSha, identifier) =>
      `Dispatched port for ${shortSha}: ${identifier}`,
    dispatchFailed: (shortSha) =>
      `Failed to dispatch port for ${shortSha}. Please try again.`,
    dispatchTitlePrefix: (shortSha) => `[Upstream Port ${shortSha}]`,
    emptyReportHint:
      "Paste JSON, upload a report file, or click Load Sample to explore filters and 1-click dispatch.",
    noCandidates: "No high-value port candidates found in this report.",
    noFilteredMatches: "No candidates match the current filters.",
    resetFilters: "Reset filters",
    closeLabel: "Close",
    footerCount: (shown, total) => `Showing ${shown} / ${total} candidates`,
    categoryLabels: {
      security: "Security",
      bugfix: "Bugfix",
      daemon: "Daemon",
      perf: "Perf",
    },
  };
}

function priorityBadgeClass(priority: UpstreamAuditPriority): string {
  switch (priority) {
    case "P0":
      return "border-destructive/40 bg-destructive/10 text-destructive";
    case "P1":
      return "border-warning/40 bg-warning/10 text-warning";
    case "P2":
      return "border-info/40 bg-info/10 text-info";
  }
}

function categoryBadgeClass(category: string): string {
  switch (category) {
    case "security":
      return "border-destructive/30 bg-destructive/10 text-destructive";
    case "bugfix":
      return "border-warning/30 bg-warning/10 text-warning";
    case "daemon":
      return "border-info/30 bg-info/10 text-info";
    case "perf":
      return "border-success/30 bg-success/10 text-success";
    default:
      return "border-border bg-muted/60 text-muted-foreground";
  }
}

function renderCategoryIcon(category: string) {
  switch (category) {
    case "security":
      return <Shield className="size-3 shrink-0" aria-hidden />;
    case "bugfix":
      return <Bug className="size-3 shrink-0" aria-hidden />;
    case "daemon":
      return <Terminal className="size-3 shrink-0" aria-hidden />;
    case "perf":
      return <Zap className="size-3 shrink-0" aria-hidden />;
    default:
      return <FileCode className="size-3 shrink-0" aria-hidden />;
  }
}

function formatCommitDate(iso: string): string {
  if (!iso) return "";
  if (/^\d{4}-\d{2}-\d{2}/.test(iso)) {
    return iso.slice(0, 10);
  }
  return iso;
}

function readJsonFile(file: File): Promise<string> {
  if (typeof file.text === "function") {
    return file.text();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(typeof reader.result === "string" ? reader.result : "");
    };
    reader.onerror = () => {
      reject(new Error("file read failed"));
    };
    reader.readAsText(file);
  });
}

export interface RelayUpstreamAuditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  wsId: string;
  managerAgent: Agent | null;
  activeProjects: Project[];
  onDispatched?: (created: Issue, candidate: UpstreamAuditCandidate) => void;
}

export function RelayUpstreamAuditDialog({
  open,
  onOpenChange,
  wsId: _wsId,
  managerAgent,
  activeProjects,
  onDispatched,
}: RelayUpstreamAuditDialogProps) {
  const { i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const copy = useMemo(() => getUpstreamAuditCopy(isZh), [isZh]);

  const mountedRef = useRef(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const [rawJson, setRawJson] = useState("");
  const [report, setReport] = useState<UpstreamAuditReport | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [copiedCli, setCopiedCli] = useState(false);

  const [categoryFilter, setCategoryFilter] = useState<"all" | UpstreamAuditCategory>("all");
  const [priorityFilter, setPriorityFilter] = useState<"all" | UpstreamAuditPriority>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState<string>(NONE_PROJECT_VALUE);

  const [pendingShas, setPendingShas] = useState<Set<string>>(() => new Set());
  const [dispatchedShas, setDispatchedShas] = useState<Set<string>>(() => new Set());

  const projectItems = useMemo(() => {
    const items: Record<string, string> = {
      [NONE_PROJECT_VALUE]: copy.projectNone,
    };
    for (const project of activeProjects) {
      items[project.id] = project.title;
    }
    return items;
  }, [activeProjects, copy.projectNone]);

  const effectiveProjectId = useMemo(() => {
    if (selectedProjectId === NONE_PROJECT_VALUE) return NONE_PROJECT_VALUE;
    return activeProjects.some((project) => project.id === selectedProjectId)
      ? selectedProjectId
      : NONE_PROJECT_VALUE;
  }, [activeProjects, selectedProjectId]);

  const filteredCandidates = useMemo(() => {
    if (!report) return [];
    const needle = searchQuery.trim().toLowerCase();
    return report.candidates.filter((candidate) => {
      if (
        categoryFilter !== "all" &&
        !candidate.categories.includes(categoryFilter) &&
        candidate.category !== categoryFilter
      ) {
        return false;
      }
      if (priorityFilter !== "all" && candidate.priority !== priorityFilter) {
        return false;
      }
      if (needle) {
        const haystack = [
          candidate.subject,
          candidate.short_sha,
          candidate.sha,
          ...candidate.categories,
          ...candidate.reasons,
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(needle)) {
          return false;
        }
      }
      return true;
    });
  }, [report, categoryFilter, priorityFilter, searchQuery]);

  const errorMessageFor = (code: ParseUpstreamAuditError): string => {
    switch (code) {
      case "empty":
        return copy.errorEmpty;
      case "invalid_json":
        return copy.errorInvalidJson;
      case "invalid_schema":
        return copy.errorInvalidSchema;
    }
  };

  const applyRawJson = (text: string) => {
    const result = parseUpstreamAuditReport(text);
    if (!result.ok) {
      setParseError(errorMessageFor(result.error));
      return;
    }
    setParseError(null);
    setReport(result.report);
    setCategoryFilter("all");
    setPriorityFilter("all");
    setSearchQuery("");
  };

  const handleParseClick = () => {
    applyRawJson(rawJson);
  };

  const handleClear = () => {
    setRawJson("");
    setReport(null);
    setParseError(null);
    setCategoryFilter("all");
    setPriorityFilter("all");
    setSearchQuery("");
  };

  const handleLoadSample = () => {
    const serialized = JSON.stringify(SAMPLE_UPSTREAM_AUDIT_REPORT, null, 2);
    const loadedMessage = copy.loadSampleSuccess;
    setRawJson(serialized);
    setReport(SAMPLE_UPSTREAM_AUDIT_REPORT);
    setParseError(null);
    setCategoryFilter("all");
    setPriorityFilter("all");
    setSearchQuery("");
    toast.success(loadedMessage);
  };

  const handleCopyCli = () => {
    const okMessage = copy.copyCliSuccess;
    const failMessage = copy.copyCliFailed;
    void copyText(UPSTREAM_AUDIT_CLI_COMMAND).then((ok) => {
      if (ok) {
        toast.success(okMessage);
        if (mountedRef.current) {
          setCopiedCli(true);
          if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
          copiedTimerRef.current = setTimeout(() => {
            if (mountedRef.current) setCopiedCli(false);
          }, 2000);
        }
      } else {
        toast.error(failMessage);
      }
    });
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    const readFailedMessage = copy.errorFileRead;
    void readJsonFile(file).then(
      (content) => {
        if (!mountedRef.current) return;
        setRawJson(content);
        applyRawJson(content);
      },
      () => {
        if (!mountedRef.current) return;
        setParseError(readFailedMessage);
      },
    );
  };

  const handleDispatch = (candidate: UpstreamAuditCandidate) => {
    if (!report || !managerAgent) return;
    if (
      dispatchedShas.has(candidate.sha) ||
      pendingRef.current.has(candidate.sha)
    ) {
      return;
    }

    const projectId =
      effectiveProjectId !== NONE_PROJECT_VALUE ? effectiveProjectId : undefined;
    const titlePrefix = copy.dispatchTitlePrefix(candidate.short_sha);
    const issueTitle = `${titlePrefix} ${candidate.subject}`;
    const brief = buildUpstreamPortBrief(candidate, report.repo);
    const managerId = managerAgent.id;
    const currentShortSha = candidate.short_sha;
    const currentSha = candidate.sha;

    pendingRef.current.add(currentSha);
    setPendingShas((prev) => {
      const next = new Set(prev);
      next.add(currentSha);
      return next;
    });

    // Attach handlers directly to the request promise so feedback and cache
    // invalidation still run if the user closes the dialog mid-request.
    api
      .createIssue({
        title: issueTitle,
        description: brief,
        assignee_type: "agent",
        assignee_id: managerId,
        ...(projectId ? { project_id: projectId } : {}),
      })
      .then(
        (created) => {
          pendingRef.current.delete(currentSha);
          const successMessage = copy.dispatchSuccess(
            currentShortSha,
            created.identifier,
          );
          onDispatched?.(created, candidate);
          toast.success(successMessage);
          if (mountedRef.current) {
            setPendingShas((prev) => {
              const next = new Set(prev);
              next.delete(currentSha);
              return next;
            });
            setDispatchedShas((prev) => {
              const next = new Set(prev);
              next.add(currentSha);
              return next;
            });
          }
        },
        () => {
          pendingRef.current.delete(currentSha);
          const failedMessage = copy.dispatchFailed(currentShortSha);
          toast.error(failedMessage);
          if (mountedRef.current) {
            setPendingShas((prev) => {
              const next = new Set(prev);
              next.delete(currentSha);
              return next;
            });
          }
        },
      );
  };

  const resetFilters = () => {
    setCategoryFilter("all");
    setPriorityFilter("all");
    setSearchQuery("");
  };

  const hasActiveFilters =
    categoryFilter !== "all" ||
    priorityFilter !== "all" ||
    searchQuery.trim().length > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="relay-upstream-audit-dialog"
        className="flex max-h-[85vh] min-w-0 flex-col gap-3 overflow-x-hidden sm:max-w-4xl"
      >
        <DialogHeader className="min-w-0 shrink-0 pr-8">
          <DialogTitle className="flex min-w-0 items-center gap-2">
            <Scan className="size-4 shrink-0 text-primary" aria-hidden />
            <span className="min-w-0 truncate">{copy.title}</span>
          </DialogTitle>
          <DialogDescription className="min-w-0 break-words">
            {copy.description}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto overflow-x-hidden pr-1">
          <section className="min-w-0 space-y-2.5 rounded-lg border bg-muted/20 p-3">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md border bg-background px-2.5 py-1.5">
                <Terminal
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden
                />
                <span className="shrink-0 text-caption text-muted-foreground">
                  {copy.cliLabel}
                </span>
                <code className="min-w-0 flex-1 truncate font-mono text-caption text-foreground">
                  {UPSTREAM_AUDIT_CLI_COMMAND}
                </code>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="upstream-audit-copy-cli"
                  onClick={handleCopyCli}
                >
                  {copiedCli ? (
                    <Check className="size-3 text-success" aria-hidden />
                  ) : (
                    <Copy className="size-3" aria-hidden />
                  )}
                  {copiedCli ? copy.copiedCli : copy.copyCli}
                </Button>

                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  data-testid="upstream-audit-file-input"
                  onChange={handleFileChange}
                />
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="upstream-audit-upload-btn"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload className="size-3" aria-hidden />
                  {copy.uploadJson}
                </Button>

                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  data-testid="upstream-audit-load-sample"
                  onClick={handleLoadSample}
                >
                  <Sparkles className="size-3" aria-hidden />
                  {copy.loadSample}
                </Button>
              </div>
            </div>

            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="upstream-audit-json-input">
                {copy.jsonInputLabel}
              </Label>
              <Textarea
                id="upstream-audit-json-input"
                data-testid="upstream-audit-json-input"
                value={rawJson}
                onChange={(event) => {
                  setRawJson(event.target.value);
                  if (parseError) setParseError(null);
                }}
                placeholder={copy.jsonPlaceholder}
                rows={4}
                className="min-w-0 font-mono text-caption"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {report && (
                  <span className="inline-flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
                    <GitBranch className="size-3 shrink-0" aria-hidden />
                    <span className="truncate font-mono">
                      {copy.reportMeta(report.repo, report.source)}
                    </span>
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {(rawJson.length > 0 || report !== null) && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-testid="upstream-audit-clear-btn"
                    onClick={handleClear}
                  >
                    <X className="size-3" aria-hidden />
                    {copy.clearButton}
                  </Button>
                )}
                <Button
                  type="button"
                  size="xs"
                  data-testid="upstream-audit-parse-btn"
                  onClick={handleParseClick}
                >
                  <Scan className="size-3" aria-hidden />
                  {copy.parseButton}
                </Button>
              </div>
            </div>

            {parseError && (
              <div
                role="alert"
                data-testid="upstream-audit-error"
                className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-caption text-destructive"
              >
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 break-words">{parseError}</span>
              </div>
            )}
          </section>

          {!managerAgent && (
            <div
              role="alert"
              data-testid="upstream-audit-no-manager"
              className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-caption text-foreground"
            >
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium">{copy.noManagerTitle}</p>
                <p className="break-words text-muted-foreground">
                  {copy.noManagerHint}
                </p>
              </div>
            </div>
          )}

          {!report ? (
            <div
              data-testid="upstream-audit-empty-state"
              className="rounded-lg border border-dashed px-4 py-8 text-center text-caption text-muted-foreground"
            >
              {copy.emptyReportHint}
            </div>
          ) : (
            <div className="min-w-0 space-y-3">
              <div
                data-testid="upstream-audit-summary"
                className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-4"
              >
                <div className="min-w-0 rounded-md border bg-card px-3 py-2">
                  <p className="truncate text-caption text-muted-foreground">
                    {copy.summaryInspected}
                  </p>
                  <p className="text-title-sm font-semibold tabular-nums text-foreground">
                    {report.total_inspected}
                  </p>
                </div>
                <div className="min-w-0 rounded-md border bg-card px-3 py-2">
                  <p className="truncate text-caption text-muted-foreground">
                    {copy.summaryCandidates}
                  </p>
                  <p className="text-title-sm font-semibold tabular-nums text-primary">
                    {report.summary.candidates}
                  </p>
                </div>
                <div className="min-w-0 rounded-md border bg-card px-3 py-2">
                  <p className="truncate text-caption text-muted-foreground">
                    {copy.summaryPorted}
                  </p>
                  <p className="text-title-sm font-semibold tabular-nums text-success">
                    {report.summary.already_ported}
                  </p>
                </div>
                <div className="min-w-0 rounded-md border bg-card px-3 py-2">
                  <p className="truncate text-caption text-muted-foreground">
                    {copy.summaryFiltered}
                  </p>
                  <p className="text-title-sm font-semibold tabular-nums text-foreground">
                    {report.summary.excluded + report.summary.skipped}
                  </p>
                  <p className="truncate text-caption text-muted-foreground">
                    {copy.summaryFilteredDetail(
                      report.summary.excluded,
                      report.summary.skipped,
                    )}
                  </p>
                </div>
              </div>

              <div className="min-w-0 space-y-2.5 rounded-lg border bg-card p-3">
                <div className="flex min-w-0 flex-wrap items-end justify-between gap-2.5">
                  <div className="relative min-w-0 flex-1 sm:max-w-xs">
                    <Search
                      className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                      aria-hidden
                    />
                    <Input
                      data-testid="upstream-audit-search"
                      value={searchQuery}
                      onChange={(event) => setSearchQuery(event.target.value)}
                      placeholder={copy.searchPlaceholder}
                      aria-label={copy.searchAriaLabel}
                      className="w-full min-w-0 pl-8"
                    />
                  </div>

                  <div className="min-w-0 space-y-1 sm:w-56">
                    <Label htmlFor="upstream-audit-project-select">
                      {copy.projectLabel}
                    </Label>
                    <Select
                      items={projectItems}
                      value={effectiveProjectId}
                      onValueChange={(value) => {
                        if (typeof value === "string") setSelectedProjectId(value);
                      }}
                    >
                      <SelectTrigger
                        id="upstream-audit-project-select"
                        data-testid="upstream-audit-project-select"
                        className="w-full min-w-0"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE_PROJECT_VALUE}>
                          {copy.projectNone}
                        </SelectItem>
                        {activeProjects.map((project) => (
                          <SelectItem key={project.id} value={project.id}>
                            {project.title}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 text-caption text-muted-foreground">
                      <Filter className="size-3 shrink-0" aria-hidden />
                      {copy.categoryLabel}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant={categoryFilter === "all" ? "brand" : "outline"}
                      aria-pressed={categoryFilter === "all"}
                      data-testid="upstream-audit-cat-all"
                      onClick={() => setCategoryFilter("all")}
                    >
                      {copy.filterAll}
                    </Button>
                    {CATEGORY_KEYS.map((category) => {
                      const active = categoryFilter === category;
                      return (
                        <Button
                          key={category}
                          type="button"
                          size="xs"
                          variant={active ? "brand" : "outline"}
                          aria-pressed={active}
                          data-testid={`upstream-audit-cat-${category}`}
                          onClick={() => setCategoryFilter(category)}
                        >
                          {renderCategoryIcon(category)}
                          <span>{copy.categoryLabels[category]}</span>
                          <span className="tabular-nums opacity-75">
                            {report.summary.by_category[category]}
                          </span>
                        </Button>
                      );
                    })}
                  </div>

                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="text-caption text-muted-foreground">
                      {copy.priorityLabel}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant={priorityFilter === "all" ? "brand" : "outline"}
                      aria-pressed={priorityFilter === "all"}
                      data-testid="upstream-audit-priority-all"
                      onClick={() => setPriorityFilter("all")}
                    >
                      {copy.filterAll}
                    </Button>
                    {PRIORITY_KEYS.map((priority) => {
                      const active = priorityFilter === priority;
                      return (
                        <Button
                          key={priority}
                          type="button"
                          size="xs"
                          variant={active ? "brand" : "outline"}
                          aria-pressed={active}
                          data-testid={`upstream-audit-priority-${priority}`}
                          onClick={() => setPriorityFilter(priority)}
                        >
                          {priority}
                        </Button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {report.candidates.length === 0 ? (
                <div
                  data-testid="upstream-audit-no-candidates"
                  className="rounded-lg border border-dashed px-4 py-6 text-center text-caption text-muted-foreground"
                >
                  {copy.noCandidates}
                </div>
              ) : filteredCandidates.length === 0 ? (
                <div
                  data-testid="upstream-audit-no-matches"
                  className="flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-6 text-center text-caption text-muted-foreground"
                >
                  <span>{copy.noFilteredMatches}</span>
                  {hasActiveFilters && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="upstream-audit-reset-filters"
                      onClick={resetFilters}
                    >
                      {copy.resetFilters}
                    </Button>
                  )}
                </div>
              ) : (
                <div
                  data-testid="upstream-audit-candidates"
                  className="min-w-0 space-y-2"
                >
                  {filteredCandidates.map((candidate) => {
                    const isDispatched = dispatchedShas.has(candidate.sha);
                    const isPending = pendingShas.has(candidate.sha);
                    const canDispatch =
                      Boolean(managerAgent) && !isDispatched && !isPending;
                    const safeUrl = isSafeExternalUrl(candidate.url);
                    const dateLabel = formatCommitDate(candidate.date);

                    return (
                      <article
                        key={candidate.sha}
                        data-testid={`upstream-audit-card-${candidate.short_sha}`}
                        className="min-w-0 space-y-2 rounded-lg border bg-card p-3 transition-colors hover:bg-muted/20"
                      >
                        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span
                              className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-caption font-semibold ${priorityBadgeClass(candidate.priority)}`}
                            >
                              {candidate.priority}
                            </span>
                            <span className="inline-flex shrink-0 items-center rounded-full border bg-muted/50 px-2 py-0.5 text-caption tabular-nums text-foreground">
                              {copy.scoreLabel(candidate.score)}
                            </span>
                            {candidate.categories.map((cat) => (
                              <span
                                key={`${candidate.sha}-${cat}`}
                                className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-caption ${categoryBadgeClass(cat)}`}
                              >
                                {renderCategoryIcon(cat)}
                                <span>{cat}</span>
                              </span>
                            ))}
                            {safeUrl ? (
                              <a
                                href={candidate.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                title={copy.openCommitTitle}
                                data-testid={`upstream-audit-link-${candidate.short_sha}`}
                                className="inline-flex min-w-0 shrink-0 items-center gap-1 rounded-md border bg-background px-1.5 py-0.5 font-mono text-caption text-primary hover:underline"
                              >
                                <span>{candidate.short_sha}</span>
                                <ExternalLink className="size-3 shrink-0" aria-hidden />
                              </a>
                            ) : (
                              <span
                                data-testid={`upstream-audit-sha-${candidate.short_sha}`}
                                className="inline-flex shrink-0 items-center rounded-md border bg-muted/40 px-1.5 py-0.5 font-mono text-caption text-muted-foreground"
                              >
                                {candidate.short_sha}
                              </span>
                            )}
                          </div>

                          <Button
                            type="button"
                            size="xs"
                            variant={isDispatched ? "outline" : "default"}
                            disabled={!canDispatch}
                            aria-busy={isPending}
                            title={!managerAgent ? copy.noManagerHint : undefined}
                            data-testid={`upstream-audit-dispatch-${candidate.short_sha}`}
                            onClick={() => handleDispatch(candidate)}
                          >
                            {isDispatched ? (
                              <>
                                <CheckCircle2
                                  className="size-3 text-success"
                                  aria-hidden
                                />
                                {copy.dispatchedLabel}
                              </>
                            ) : isPending ? (
                              <>
                                <Loader2
                                  className="size-3 animate-spin motion-reduce:animate-none"
                                  aria-hidden
                                />
                                {copy.dispatchingLabel}
                              </>
                            ) : (
                              <>
                                <Send className="size-3" aria-hidden />
                                {copy.dispatchLabel}
                              </>
                            )}
                          </Button>
                        </div>

                        <p className="min-w-0 break-words text-body font-medium text-foreground">
                          {candidate.subject}
                        </p>

                        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted-foreground">
                          {dateLabel && (
                            <span className="shrink-0 tabular-nums">
                              {dateLabel}
                            </span>
                          )}
                          {candidate.author && (
                            <span className="min-w-0 truncate">
                              {candidate.author}
                            </span>
                          )}
                          {candidate.reasons.length > 0 && (
                            <span className="min-w-0 break-words font-mono">
                              {candidate.reasons.join(", ")}
                            </span>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="mx-0 mb-0 shrink-0 rounded-b-lg sm:items-center sm:justify-between">
          <span className="text-caption tabular-nums text-muted-foreground">
            {report
              ? copy.footerCount(
                  filteredCandidates.length,
                  report.candidates.length,
                )
              : ""}
          </span>
          <DialogClose render={<Button type="button" variant="outline" size="sm" />}>
            {copy.closeLabel}
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
