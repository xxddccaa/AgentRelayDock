// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  customRuntimeDocsHref,
  daemonRuntimesDocsHref,
} from "./runtime-docs";

describe("runtime docs links", () => {
  it.each([
    ["en", "https://github.com/xxddccaa/AgentRelayDock/blob/main/apps/docs/content/docs/daemon-runtimes.mdx"],
    ["zh-Hans", "https://github.com/xxddccaa/AgentRelayDock/blob/main/apps/docs/content/docs/daemon-runtimes.zh.mdx"],
  ])("localizes the daemon guide for %s", (language, expected) => {
    expect(daemonRuntimesDocsHref(language)).toBe(expected);
  });

  it("adds the localized custom runtime section", () => {
    expect(customRuntimeDocsHref("zh-Hans")).toBe(
      `https://github.com/xxddccaa/AgentRelayDock/blob/main/apps/docs/content/docs/daemon-runtimes.zh.mdx#${encodeURIComponent("自定义运行时配置")}`,
    );
    expect(customRuntimeDocsHref("en")).toBe(
      "https://github.com/xxddccaa/AgentRelayDock/blob/main/apps/docs/content/docs/daemon-runtimes.mdx#custom-runtime-profiles",
    );
  });
});
