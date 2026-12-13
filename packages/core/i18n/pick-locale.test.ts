import { describe, expect, it } from "vitest";
import { matchLocale, pickLocale } from "./pick-locale";
import type { LocaleAdapter } from "./types";

function makeAdapter(overrides: Partial<LocaleAdapter> = {}): LocaleAdapter {
  return {
    getUserChoice: () => null,
    getSystemPreferences: () => [],
    persist: () => {},
    ...overrides,
  };
}

describe("matchLocale", () => {
  it("returns DEFAULT_LOCALE when given an empty list", () => {
    expect(matchLocale([])).toBe("en");
  });

  it("matches a clean supported tag", () => {
    expect(matchLocale(["zh-Hans"])).toBe("zh-Hans");
    expect(matchLocale(["en"])).toBe("en");
  });

  it("collapses region-tagged BCP-47 to the supported base", () => {
    expect(matchLocale(["en-US"])).toBe("en");
    expect(matchLocale(["zh-Hans-CN"])).toBe("zh-Hans");
  });

  it("falls back to DEFAULT_LOCALE for removed or unknown languages", () => {
    expect(matchLocale(["ja"])).toBe("en");
    expect(matchLocale(["ko-KR"])).toBe("en");
    expect(matchLocale(["fr-CA"])).toBe("en");
    expect(matchLocale(["es-MX"])).toBe("en");
    expect(matchLocale(["ru-RU"])).toBe("en");
    expect(matchLocale(["pt-BR"])).toBe("en");
    expect(matchLocale(["it", "de"])).toBe("en");
  });

  it("resolves every Chinese variant to zh-Hans", () => {
    expect(matchLocale(["zh"])).toBe("zh-Hans");
    expect(matchLocale(["zh-CN"])).toBe("zh-Hans");
    expect(matchLocale(["zh-TW"])).toBe("zh-Hans");
    expect(matchLocale(["zh-HK"])).toBe("zh-Hans");
    expect(matchLocale(["zh-Hant"])).toBe("zh-Hans");
    expect(matchLocale(["zh-Hant-HK"])).toBe("zh-Hans");
  });

  it("uses the first supported candidate when multiple appear", () => {
    expect(matchLocale(["it", "zh-Hans", "en"])).toBe("zh-Hans");
    expect(matchLocale(["it", "zh-TW", "en"])).toBe("zh-Hans");
    expect(matchLocale(["ja", "en"])).toBe("en");
  });

  it("returns DEFAULT_LOCALE for malformed BCP-47 tags rather than throwing", () => {
    expect(matchLocale(["----"])).toBe("en");
    expect(matchLocale(["x-private-only"])).toBe("en");
  });
});

describe("pickLocale", () => {
  it("prefers explicit user choice over system signal", () => {
    const adapter = makeAdapter({
      getUserChoice: () => "zh-Hans",
      getSystemPreferences: () => ["en-US"],
    });
    expect(pickLocale(adapter)).toBe("zh-Hans");
  });

  it("falls back to system preferences when no user choice", () => {
    const adapter = makeAdapter({
      getSystemPreferences: () => ["zh-Hans-CN", "en-US"],
    });
    expect(pickLocale(adapter)).toBe("zh-Hans");
  });

  it("returns DEFAULT_LOCALE when neither choice nor preference yields a match", () => {
    const adapter = makeAdapter({
      getUserChoice: () => null,
      getSystemPreferences: () => ["it", "de"],
    });
    expect(pickLocale(adapter)).toBe("en");
  });

  it("ignores empty-string user choice and falls through to system", () => {
    const adapter = makeAdapter({
      getUserChoice: () => "",
      getSystemPreferences: () => ["zh-Hans"],
    });
    expect(pickLocale(adapter)).toBe("zh-Hans");
  });
});
