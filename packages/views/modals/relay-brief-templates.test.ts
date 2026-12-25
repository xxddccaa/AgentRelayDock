// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  RELAY_BRIEF_TEMPLATES,
  formatRelayBriefTemplate,
  getRelayBriefTemplate,
  type RelayBriefTemplateId,
} from "./relay-brief-templates";

const EXPECTED_IDS: RelayBriefTemplateId[] = [
  "bugfix",
  "frontend",
  "backend",
  "tests",
  "refactor",
];

const EXPECTED_ZH_HEADINGS = [
  "## 1. 工作区与红线",
  "## 2. File Map",
  "## 3. 改动需求",
  "## 4. Non-Goals",
  "## 5. 环境约束",
  "## 6. 测试与验收契约",
];

const EXPECTED_EN_HEADINGS = [
  "## 1. Workspace & Redlines",
  "## 2. File Map",
  "## 3. Requirements",
  "## 4. Non-Goals",
  "## 5. Environment Constraints",
  "## 6. Test & Acceptance Contract",
];

function extractH2Headings(markdown: string): string[] {
  return markdown
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("## "));
}

describe("relay-brief-templates", () => {
  it("defines all five expected templates in order", () => {
    expect(RELAY_BRIEF_TEMPLATES.map((t) => t.id)).toEqual(EXPECTED_IDS);
  });

  it("provides exact 6-section markdown skeletons in both zh and en for every template", () => {
    for (const id of EXPECTED_IDS) {
      const zh = getRelayBriefTemplate(id, "zh-CN");
      expect(zh.id).toBe(id);
      expect(zh.locale).toBe("zh");
      expect(zh.label.trim().length).toBeGreaterThan(0);
      expect(zh.sections).toHaveLength(6);
      expect(extractH2Headings(zh.body)).toEqual(EXPECTED_ZH_HEADINGS);
      expect(zh.body).not.toMatch(/^# /m);
      expect(formatRelayBriefTemplate(id, "zh")).toBe(zh.body);

      const en = getRelayBriefTemplate(id, "en");
      expect(en.id).toBe(id);
      expect(en.locale).toBe("en");
      expect(en.label.trim().length).toBeGreaterThan(0);
      expect(en.sections).toHaveLength(6);
      expect(extractH2Headings(en.body)).toEqual(EXPECTED_EN_HEADINGS);
      expect(en.body).not.toMatch(/^# /m);
      expect(formatRelayBriefTemplate(id, "en-US")).toBe(en.body);

      for (const section of [...zh.sections, ...en.sections]) {
        expect(section.content.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("falls back to zh for zh* locales and to en for missing or other locales", () => {
    expect(getRelayBriefTemplate("bugfix", "zh").locale).toBe("zh");
    expect(getRelayBriefTemplate("bugfix", "zh-CN").locale).toBe("zh");
    expect(getRelayBriefTemplate("bugfix", "ZH-Hans").locale).toBe("zh");
    expect(getRelayBriefTemplate("bugfix", "zh-TW").locale).toBe("zh");

    expect(getRelayBriefTemplate("bugfix", "en").locale).toBe("en");
    expect(getRelayBriefTemplate("bugfix", "en-US").locale).toBe("en");
    expect(getRelayBriefTemplate("bugfix", "fr-FR").locale).toBe("en");
    expect(getRelayBriefTemplate("bugfix", "").locale).toBe("en");
    expect(getRelayBriefTemplate("bugfix", undefined).locale).toBe("en");
    expect(getRelayBriefTemplate("bugfix").locale).toBe("en");
  });
});
