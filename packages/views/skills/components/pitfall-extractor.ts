export type PitfallCategory = "A" | "B1" | "B2" | "list";

export interface PitfallRule {
  id: string;
  category: PitfallCategory;
  text: string;
}

export interface BuildPitfallSkillMarkdownInput {
  name: string;
  description?: string;
  rules: readonly PitfallRule[];
  locale: string;
}

const MAX_RULES = 50;
const MAX_RULE_LENGTH = 240;
const MIN_RULE_LENGTH = 4;

const TAGGED_ITEM_RE =
  /^(?:>\s*)?(?:[-*+]\s+|\d+[.)]\s+)?(?:\*\*)?\[(A|B1|B2)\](?:\*\*)?(?:\s*[:：\-–—]\s*|\s+)(.+)$/i;

const LIST_ITEM_RE =
  /^(?:>\s*)?(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/;

const IGNORED_VERDICT_RE =
  /^(?:VERDICT\s*:\s*(?:APPROVE|REVISE|BLOCK|PASS|FAIL)|FULL_TEST\s*:\s*(?:PASS|FAIL|ENV_BLOCKED|FIXED_FOR_REVIEW))\b/i;

const MARKDOWN_HEADING_RE = /^#{1,6}\s+/;
const MARKDOWN_FENCE_RE = /^```|^~~~/;
const HORIZONTAL_RULE_RE = /^([-*_])(?:\s*\1){2,}\s*$/;
const INDENTED_CONTINUATION_RE = /^(?: {2,}|\t+)(.+)$/;

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const URL_CREDENTIALS_RE =
  /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;

const BEARER_OR_BASIC_RE =
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

const KNOWN_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

const REDACTED_PLACEHOLDER_RE = /^\[REDACTED(?:_[A-Z_]+)?\]$/;

const SECRET_KEY_NAME =
  "(?:[_-]+)?(?:[A-Za-z0-9]+[_-]+)*(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|auth[_-]?token|token|authorization|cookie)";

const SECRET_ASSIGNMENT_RE = new RegExp(
  `\\b(${SECRET_KEY_NAME})\\b(\\s*[:=]\\s*)(?:"((?:Bearer|Basic)\\s+)?([^"\\r\\n]+)"|'((?:Bearer|Basic)\\s+)?([^'\\r\\n]+)'|(Bearer|Basic)\\s+([^\\s"',;]+)|([^\\s"',;]+))`,
  "gi",
);

const LOCAL_HOME_PATH_PATTERNS: readonly RegExp[] = [
  /\/Users\/[^/\s"'`)]+/g,
  /\/home\/[^/\s"'`)]+/g,
  /[A-Za-z]:\\Users\\[^\\\s"'`)]+/g,
  /[A-Za-z]:\/Users\/[^/\s"'`)]+/g,
];

/** Redacts credentials, tokens, private keys, and user-specific home paths. */
export function sanitizePitfallText(input: string): string {
  let out = input.replace(PRIVATE_KEY_BLOCK_RE, "[REDACTED_PRIVATE_KEY]");
  out = out.replace(URL_CREDENTIALS_RE, "$1[REDACTED]@");
  out = out.replace(BEARER_OR_BASIC_RE, "$1 [REDACTED]");

  for (const pattern of KNOWN_TOKEN_PATTERNS) {
    out = out.replace(pattern, "[REDACTED_TOKEN]");
  }

  out = out.replace(
    SECRET_ASSIGNMENT_RE,
    (
      _match,
      key: string,
      sep: string,
      dqScheme: string | undefined,
      dqValue: string | undefined,
      sqScheme: string | undefined,
      sqValue: string | undefined,
      bareScheme: string | undefined,
      bareSchemeValue: string | undefined,
      bareValue: string | undefined,
    ) => {
      if (dqValue !== undefined) {
        const prefix = dqScheme ?? "";
        const redacted = REDACTED_PLACEHOLDER_RE.test(dqValue)
          ? dqValue
          : "[REDACTED]";
        return `${key}${sep}"${prefix}${redacted}"`;
      }
      if (sqValue !== undefined) {
        const prefix = sqScheme ?? "";
        const redacted = REDACTED_PLACEHOLDER_RE.test(sqValue)
          ? sqValue
          : "[REDACTED]";
        return `${key}${sep}'${prefix}${redacted}'`;
      }
      if (bareScheme !== undefined && bareSchemeValue !== undefined) {
        const redacted = REDACTED_PLACEHOLDER_RE.test(bareSchemeValue)
          ? bareSchemeValue
          : "[REDACTED]";
        return `${key}${sep}${bareScheme} ${redacted}`;
      }
      const value = bareValue ?? "";
      if (
        REDACTED_PLACEHOLDER_RE.test(value) ||
        /^(?:Bearer|Basic)$/i.test(value)
      ) {
        return `${key}${sep}${value}`;
      }
      return `${key}${sep}[REDACTED]`;
    },
  );

  for (const pattern of LOCAL_HOME_PATH_PATTERNS) {
    out = out.replace(pattern, "<home>");
  }

  return out.replace(/[ \t]+/g, " ").trim();
}

function normalizeRuleKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[\s.,;:!?。，；：！？、]+/g, " ")
    .trim();
}

/** Deterministic content hash so checkbox selection stays stable across edits. */
function makeRuleId(normalizedKey: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalizedKey.length; i++) {
    hash ^= normalizedKey.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `pitfall-${(hash >>> 0).toString(16)}`;
}

function truncateRuleText(text: string): string {
  if (text.length <= MAX_RULE_LENGTH) return text;
  return `${text.slice(0, MAX_RULE_LENGTH - 3).trimEnd()}...`;
}

function categoryPriority(category: PitfallCategory): number {
  switch (category) {
    case "B2":
      return 3;
    case "A":
      return 2;
    case "B1":
      return 1;
    case "list":
      return 0;
  }
}

function stripOuterEmptyMetadata(text: string): boolean {
  const withoutMd = text.replace(/[*`]/g, "").trim();
  if (REDACTED_PLACEHOLDER_RE.test(withoutMd)) return true;
  const cleaned = text.replace(/[*_`]/g, "").trim();
  if (cleaned.length < MIN_RULE_LENGTH) return true;
  if (IGNORED_VERDICT_RE.test(cleaned)) return true;
  return false;
}

/**
 * Extracts deduplicated, redacted pitfall rules from review REVISE comments
 * and checklist text (`[A]`, `[B1]`, `[B2]`, and markdown list items).
 */
export function extractPitfallRulesFromText(raw: string): PitfallRule[] {
  if (!raw || !raw.trim()) return [];

  // Collapse multiline PEM blocks before splitting lines so key lines do not leak.
  const preCleaned = raw
    .replace(/\r\n/g, "\n")
    .replace(PRIVATE_KEY_BLOCK_RE, "[REDACTED_PRIVATE_KEY]");

  const lines = preCleaned.split("\n");
  const candidates: { category: PitfallCategory; text: string }[] = [];
  let inCodeFence = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (MARKDOWN_FENCE_RE.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    if (!trimmed) continue;
    if (HORIZONTAL_RULE_RE.test(trimmed)) continue;
    if (MARKDOWN_HEADING_RE.test(trimmed)) continue;
    if (IGNORED_VERDICT_RE.test(trimmed)) continue;

    const taggedMatch = TAGGED_ITEM_RE.exec(trimmed);
    if (taggedMatch) {
      const category = taggedMatch[1]!.toUpperCase() as "A" | "B1" | "B2";
      const body = taggedMatch[2]!.trim();
      candidates.push({ category, text: body });
      continue;
    }

    const listMatch = LIST_ITEM_RE.exec(trimmed);
    if (listMatch) {
      const body = listMatch[1]!.trim();
      const nestedTag = /^(?:\*\*)?\[(A|B1|B2)\](?:\*\*)?(?:\s*[:：\-–—]\s*|\s+)(.+)$/i.exec(
        body,
      );
      if (nestedTag) {
        candidates.push({
          category: nestedTag[1]!.toUpperCase() as "A" | "B1" | "B2",
          text: nestedTag[2]!.trim(),
        });
      } else {
        candidates.push({ category: "list", text: body });
      }
      continue;
    }

    // Join strictly indented continuation lines onto the previous extracted item.
    const continuationMatch = INDENTED_CONTINUATION_RE.exec(rawLine);
    if (continuationMatch && candidates.length > 0) {
      const continuation = continuationMatch[1]!.trim();
      if (continuation && !IGNORED_VERDICT_RE.test(continuation)) {
        const last = candidates[candidates.length - 1]!;
        last.text = `${last.text} ${continuation}`;
      }
    }
  }

  const byKey = new Map<string, PitfallRule>();
  const ordered: PitfallRule[] = [];

  for (const candidate of candidates) {
    const sanitized = truncateRuleText(sanitizePitfallText(candidate.text));
    if (stripOuterEmptyMetadata(sanitized)) continue;

    const key = normalizeRuleKey(sanitized);
    if (!key) continue;

    const existing = byKey.get(key);
    if (existing) {
      if (categoryPriority(candidate.category) > categoryPriority(existing.category)) {
        existing.category = candidate.category;
      }
      continue;
    }

    if (ordered.length >= MAX_RULES) break;

    const rule: PitfallRule = {
      id: makeRuleId(key),
      category: candidate.category,
      text: sanitized,
    };
    byKey.set(key, rule);
    ordered.push(rule);
  }

  return ordered;
}

function escapeYamlScalar(value: string): string {
  const singleLine = value.replace(/\r?\n/g, " ").trim();
  return JSON.stringify(singleLine);
}

function formatRuleLabel(category: PitfallCategory): string {
  return category === "list" ? "" : `[${category}] `;
}

/** Builds a reusable SKILL.md document from selected pitfall rules. */
export function buildPitfallSkillMarkdown({
  name,
  description,
  rules,
  locale,
}: BuildPitfallSkillMarkdownInput): string {
  const isZh = locale.toLowerCase().startsWith("zh");
  const safeName = sanitizePitfallText(name) || "review-pitfalls";
  const safeDescription = description
    ? sanitizePitfallText(description)
    : isZh
      ? "汇总评审返工中提取的避坑规则，在提交前逐项核对。"
      : "Reusable review pitfall checklist extracted from past REVISE feedback.";

  const cleanRules = rules
    .map((rule) => ({
      ...rule,
      text: truncateRuleText(sanitizePitfallText(rule.text)),
    }))
    .filter((rule) => !stripOuterEmptyMetadata(rule.text));

  const blockingRules = cleanRules.filter(
    (rule) => rule.category === "A" || rule.category === "B1" || rule.category === "B2",
  );

  const lines: string[] = [
    "---",
    `name: ${escapeYamlScalar(safeName)}`,
    `description: ${escapeYamlScalar(safeDescription)}`,
    "---",
    "",
    `# ${safeName}`,
    "",
    safeDescription,
    "",
  ];

  if (isZh) {
    lines.push("## 触发场景", "");
    lines.push(
      "- 在修改相关模块、实现新功能或回应评审返工意见前加载本 Skill。",
      "- 在发起评审或提交变更前，逐项完成下方核对清单。",
      "",
      "## 核对清单",
      "",
    );
    if (cleanRules.length === 0) {
      lines.push("- [ ] （尚未选择避坑规则）");
    } else {
      for (const rule of cleanRules) {
        lines.push(`- [ ] ${formatRuleLabel(rule.category)}${rule.text}`);
      }
    }
    lines.push("", "## 禁止事项", "");
    if (blockingRules.length > 0) {
      for (const rule of blockingRules) {
        lines.push(`- 严禁忽略 ${formatRuleLabel(rule.category)}${rule.text}`);
      }
    } else {
      lines.push("- 严禁跳过上述核对清单直接提交变更。");
    }
    lines.push("- 严禁将密钥、Token 或个人本机绝对路径写入代码、文档或 Skill。");
  } else {
    lines.push("## When to Use", "");
    lines.push(
      "- Load this skill before editing related modules, implementing features, or addressing review feedback.",
      "- Run through every item in the checklist below before submitting changes for review.",
      "",
      "## Checklist",
      "",
    );
    if (cleanRules.length === 0) {
      lines.push("- [ ] (No pitfall rules selected yet)");
    } else {
      for (const rule of cleanRules) {
        lines.push(`- [ ] ${formatRuleLabel(rule.category)}${rule.text}`);
      }
    }
    lines.push("", "## Do Not", "");
    if (blockingRules.length > 0) {
      for (const rule of blockingRules) {
        lines.push(`- Do not violate ${formatRuleLabel(rule.category)}${rule.text}`);
      }
    } else {
      lines.push("- Do not submit changes without completing the checklist above.");
    }
    lines.push("- Do not commit credentials, tokens, or personal local absolute paths.");
  }

  return `${lines.join("\n")}\n`;
}
