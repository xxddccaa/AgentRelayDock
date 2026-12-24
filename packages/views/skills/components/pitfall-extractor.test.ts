// @vitest-environment node

import { describe, expect, it } from "vitest";
import {
  buildPitfallSkillMarkdown,
  extractPitfallRulesFromText,
  sanitizePitfallText,
} from "./pitfall-extractor";

describe("sanitizePitfallText", () => {
  it("redacts tokens, credentials, URL passwords, PEM keys, and local home paths", () => {
    const raw = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "Use sk-ant-api03-abcdef1234567890 and ghp_1234567890abcdef123456",
      "Slack xoxb-1234567890-abcdef AWS AKIAIOSFODNN7EXAMPLE Google AIzaSyA1234567890abcdef1234",
      "api_key=supersecret123 password: \"my-pass\" token='abc123'",
      "https://admin:hunter2@internal.example.com/api",
      "/Users/alice/Developer/secret-repo/file.ts /home/bob/work/a.go C:\\Users\\carol\\proj\\b.ts",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    ].join(" ");

    const cleaned = sanitizePitfallText(raw);

    expect(cleaned).not.toContain("eyJhbGciOi");
    expect(cleaned).not.toContain("sk-ant-api03");
    expect(cleaned).not.toContain("ghp_123456");
    expect(cleaned).not.toContain("xoxb-123456");
    expect(cleaned).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(cleaned).not.toContain("AIzaSyA123456");
    expect(cleaned).not.toContain("supersecret123");
    expect(cleaned).not.toContain("my-pass");
    expect(cleaned).not.toContain("hunter2");
    expect(cleaned).not.toContain("/Users/alice");
    expect(cleaned).not.toContain("/home/bob");
    expect(cleaned).not.toContain("C:\\Users\\carol");
    expect(cleaned).not.toContain("MIIEowIBAAKCAQEA");
    expect(cleaned).toContain("Bearer [REDACTED]");
    expect(cleaned).toContain("[REDACTED_TOKEN]");
    expect(cleaned).toContain("https://[REDACTED]@internal.example.com/api");
    expect(cleaned).toContain("<home>/Developer/secret-repo/file.ts");
    expect(cleaned).toContain("<home>/work/a.go");
    expect(cleaned).toContain("<home>\\proj\\b.ts");
    expect(cleaned).toContain("[REDACTED_PRIVATE_KEY]");
  });

  it("preserves normal prose mentioning security concepts without assignment", () => {
    const prose = "Ensure token expiration is validated before refreshing access.";
    expect(sanitizePitfallText(prose)).toBe(prose);
    const bearerProse = "Use Bearer auth for private API endpoints.";
    expect(sanitizePitfallText(bearerProse)).toBe(bearerProse);
  });

  it("redacts quoted values with spaces, prefixed env vars, and short Bearer/Basic assignments", () => {
    const raw = [
      'password: "my secret pass"',
      'api_key="key with spaces"',
      "token='another secret value'",
      "DB_PASSWORD=hunter2",
      "MY_API_KEY=supersecret123",
      "WEBHOOK_SECRET=abcdef123456",
      "GITHUB_TOKEN=abc123456",
      "X-API-Key: shortkey",
      "Authorization: Bearer secret",
      "Authorization: Basic aW52",
      "token: Bearer abcdef",
      'auth_token="Bearer tiny"',
    ].join(" | ");

    const cleaned = sanitizePitfallText(raw);

    for (const leaked of [
      "my secret pass",
      "key with spaces",
      "another secret value",
      "hunter2",
      "supersecret123",
      "abcdef123456",
      "abc123456",
      "shortkey",
      "Bearer secret",
      "Basic aW52",
      "Bearer abcdef",
      "Bearer tiny",
    ]) {
      expect(cleaned).not.toContain(leaked);
    }

    expect(cleaned).toContain('password: "[REDACTED]"');
    expect(cleaned).toContain('api_key="[REDACTED]"');
    expect(cleaned).toContain("token='[REDACTED]'");
    expect(cleaned).toContain("DB_PASSWORD=[REDACTED]");
    expect(cleaned).toContain("MY_API_KEY=[REDACTED]");
    expect(cleaned).toContain("WEBHOOK_SECRET=[REDACTED]");
    expect(cleaned).toContain("GITHUB_TOKEN=[REDACTED]");
    expect(cleaned).toContain("X-API-Key: [REDACTED]");
    expect(cleaned).toContain("Authorization: Bearer [REDACTED]");
    expect(cleaned).toContain("Authorization: Basic [REDACTED]");
    expect(cleaned).toContain("token: Bearer [REDACTED]");
    expect(cleaned).toContain('auth_token="Bearer [REDACTED]"');
  });
});

describe("extractPitfallRulesFromText", () => {
  it("returns empty array for blank, heading-only, or verdict-only input", () => {
    expect(extractPitfallRulesFromText("")).toEqual([]);
    expect(extractPitfallRulesFromText("   \n\t  ")).toEqual([]);
    expect(
      extractPitfallRulesFromText("## Review\n---\nVERDICT: REVISE\nFULL_TEST: PASS"),
    ).toEqual([]);
  });

  it("extracts [A], [B1], [B2] items and markdown list items in various formats", () => {
    const raw = `
## Review Findings
VERDICT: REVISE

- [A] Wait for server confirmation before closing dialogs.
* **[B1]** Confirm API schema fallback for unknown enums.
1. [B2]: Never commit credentials or personal tokens.
> [A] - Keep error state visible when save fails.
- [ ] Run focused tests in the foreground before replying.
2) Document non-obvious invariants in English comments.

\`\`\`markdown
- [A] Example inside code fence must be ignored.
\`\`\`
`;

    const rules = extractPitfallRulesFromText(raw);
    expect(rules.map((r) => ({ category: r.category, text: r.text }))).toEqual([
      { category: "A", text: "Wait for server confirmation before closing dialogs." },
      { category: "B1", text: "Confirm API schema fallback for unknown enums." },
      { category: "B2", text: "Never commit credentials or personal tokens." },
      { category: "A", text: "Keep error state visible when save fails." },
      { category: "list", text: "Run focused tests in the foreground before replying." },
      { category: "list", text: "Document non-obvious invariants in English comments." },
    ]);
  });

  it("joins indented continuation lines onto the previous item", () => {
    const raw = `- [A] Handle mutation failures gracefully
  Keep user input intact and display an inline alert.`;
    const rules = extractPitfallRulesFromText(raw);
    expect(rules).toHaveLength(1);
    expect(rules[0]?.text).toBe(
      "Handle mutation failures gracefully Keep user input intact and display an inline alert.",
    );
  });

  it("deduplicates similar rules and upgrades category specificity", () => {
    const raw = `
- Avoid optimistic deletes for workspace entities
- [A] avoid optimistic deletes for workspace entities.
- [B2] Avoid optimistic deletes for workspace entities!
`;
    const rules = extractPitfallRulesFromText(raw);
    expect(rules).toHaveLength(1);
    expect(rules[0]?.category).toBe("B2");
  });

  it("produces deterministic content-based IDs across unrelated edits", () => {
    const first = extractPitfallRulesFromText(
      "- [A] Rule one stays stable.\n- [B1] Rule two stays stable.",
    );
    const edited = extractPitfallRulesFromText(
      "- [A] Rule one edited.\n- [B1] Rule two stays stable.",
    );
    expect(first[1]?.id).toBe(edited[1]?.id);
    expect(first[0]?.id).not.toBe(edited[0]?.id);
  });

  it("redacts sensitive values inside extracted rules and collapses multiline PEM blocks", () => {
    const raw = `
- [B2] Remove hardcoded token sk-1234567890abcdef from /Users/alice/app/config.ts
- [A] Drop leaked key:
  -----BEGIN PRIVATE KEY-----
  SECRET_KEY_MATERIAL_LINE
  -----END PRIVATE KEY-----
`;
    const rules = extractPitfallRulesFromText(raw);
    expect(rules).toHaveLength(2);
    expect(rules[0]?.text).toContain("[REDACTED_TOKEN]");
    expect(rules[0]?.text).toContain("<home>/app/config.ts");
    expect(rules[0]?.text).not.toContain("sk-1234567890");
    expect(rules[0]?.text).not.toContain("/Users/alice");
    expect(rules[1]?.text).toContain("[REDACTED_PRIVATE_KEY]");
    expect(rules[1]?.text).not.toContain("SECRET_KEY_MATERIAL_LINE");
  });

  it("drops rules whose entire body is a redacted PEM placeholder", () => {
    const raw =
      "- [A] -----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----";
    expect(extractPitfallRulesFromText(raw)).toEqual([]);
  });

  it("truncates overly long rules and caps total extracted count at 50", () => {
    const longRule = `- [A] ${"x".repeat(400)}`;
    const manyRules = Array.from(
      { length: 65 },
      (_, i) => `- [A] Distinct review rule number ${i + 1}`,
    ).join("\n");

    const single = extractPitfallRulesFromText(longRule);
    expect(single[0]?.text.length).toBeLessThanOrEqual(240);
    expect(single[0]?.text.endsWith("...")).toBe(true);

    const capped = extractPitfallRulesFromText(manyRules);
    expect(capped).toHaveLength(50);
  });
});

describe("buildPitfallSkillMarkdown", () => {
  it("builds valid English SKILL.md with frontmatter, trigger, checklist, and prohibitions", () => {
    const md = buildPitfallSkillMarkdown({
      name: "review-pitfalls",
      description: 'Checks "quoted" rules\nbefore shipping.',
      rules: [
        { id: "r1", category: "A", text: "Wait for server success before closing." },
        { id: "r2", category: "B2", text: "Do not leak sk-1234567890abcdef." },
        { id: "r3", category: "list", text: "Keep tests focused." },
      ],
      locale: "en",
    });

    expect(md).toContain('name: "review-pitfalls"');
    expect(md).toContain('description: "Checks \\"quoted\\" rules before shipping."');
    expect(md).toContain("## When to Use");
    expect(md).toContain("## Checklist");
    expect(md).toContain("- [ ] [A] Wait for server success before closing.");
    expect(md).toContain("- [ ] [B2] Do not leak [REDACTED_TOKEN].");
    expect(md).toContain("- [ ] Keep tests focused.");
    expect(md).toContain("## Do Not");
    expect(md).toContain("- Do not violate [A] Wait for server success before closing.");
    expect(md).not.toContain("sk-1234567890");
  });

  it("builds Chinese SKILL.md and handles empty rules cleanly", () => {
    const md = buildPitfallSkillMarkdown({
      name: "pr-pitfalls",
      rules: [],
      locale: "zh-Hans",
    });

    expect(md).toContain('name: "pr-pitfalls"');
    expect(md).toContain("## 触发场景");
    expect(md).toContain("## 核对清单");
    expect(md).toContain("尚未选择避坑规则");
    expect(md).toContain("## 禁止事项");
  });
});
