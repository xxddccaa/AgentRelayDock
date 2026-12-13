import { describe, expect, it } from "vitest";
import {
  isSupportedLocale,
  resolveLocaleFromSignals,
} from "./locale-routing";

describe("locale routing", () => {
  it("accepts only app-supported locale identifiers", () => {
    expect(isSupportedLocale("en")).toBe(true);
    expect(isSupportedLocale("zh-Hans")).toBe(true);
    expect(isSupportedLocale("ko")).toBe(false);
    expect(isSupportedLocale("ja")).toBe(false);
    expect(isSupportedLocale("zh")).toBe(false);
    expect(isSupportedLocale(null)).toBe(false);
  });

  it("normalizes legacy landing zh cookies to the app locale", () => {
    expect(
      resolveLocaleFromSignals({
        cookieLocale: "zh",
        acceptLanguage: "en-US,en;q=0.9",
      }),
    ).toBe("zh-Hans");
  });

  it("normalizes every Chinese variant to zh-Hans", () => {
    expect(
      resolveLocaleFromSignals({
        cookieLocale: "zh-TW",
        acceptLanguage: "en-US,en;q=0.9",
      }),
    ).toBe("zh-Hans");
    expect(
      resolveLocaleFromSignals({
        acceptLanguage: "zh-Hant,zh;q=0.9",
      }),
    ).toBe("zh-Hans");
  });

  it("prefers cookie locale over Accept-Language", () => {
    expect(
      resolveLocaleFromSignals({
        cookieLocale: "en",
        acceptLanguage: "zh-CN,zh;q=0.9",
      }),
    ).toBe("en");
  });

  it.each(["fr", "ja", "ko", "es", "ru", "pt-BR"])(
    "does not let a Chinese browser language override a removed %s cookie",
    (cookieLocale) => {
      expect(
        resolveLocaleFromSignals({
          cookieLocale,
          acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8",
        }),
      ).toBe("en");
    },
  );

  it("resolves a legacy Chinese cookie before considering the browser list", () => {
    expect(
      resolveLocaleFromSignals({
        cookieLocale: "zh-TW",
        acceptLanguage: "en-US,en;q=0.9",
      }),
    ).toBe("zh-Hans");
  });

  it("treats an empty cookie as absent", () => {
    expect(
      resolveLocaleFromSignals({
        cookieLocale: "",
        acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8",
      }),
    ).toBe("zh-Hans");
  });

  it("falls back to Accept-Language when no cookie is set", () => {
    expect(
      resolveLocaleFromSignals({
        acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8",
      }),
    ).toBe("zh-Hans");
  });

  it("falls back to English for removed browser languages", () => {
    expect(
      resolveLocaleFromSignals({
        acceptLanguage: "ko-KR,ko;q=0.9,en;q=0.8",
      }),
    ).toBe("en");
    expect(
      resolveLocaleFromSignals({
        acceptLanguage: "ja-JP,ja;q=0.9,en;q=0.8",
      }),
    ).toBe("en");
  });
});
