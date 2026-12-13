import { afterEach, describe, expect, it } from "vitest";
import {
  getEffectiveDialogLocale,
  resolveDialogLocale,
  setAppDialogLocale,
} from "./dialog-locale";

describe("resolveDialogLocale", () => {
  afterEach(() => {
    setAppDialogLocale(null);
  });

  it("prefers the renderer's in-app locale override over the OS system locale", () => {
    expect(getEffectiveDialogLocale(() => "zh-CN")).toBe("zh-CN");
    setAppDialogLocale("en");
    expect(getEffectiveDialogLocale(() => "zh-CN")).toBe("en");
    expect(resolveDialogLocale(getEffectiveDialogLocale(() => "zh-CN"))).toBe("en");
    setAppDialogLocale(null);
    expect(getEffectiveDialogLocale(() => "zh-CN")).toBe("zh-CN");
  });

  it("falls back to English for every non-Chinese language", () => {
    expect(resolveDialogLocale("ko")).toBe("en");
    expect(resolveDialogLocale("ko-KR")).toBe("en");
    expect(resolveDialogLocale("kok")).toBe("en");
    expect(resolveDialogLocale("kok-IN")).toBe("en");
    expect(resolveDialogLocale("ja-JP")).toBe("en");
    expect(resolveDialogLocale("fr-CA")).toBe("en");
    expect(resolveDialogLocale("es-MX")).toBe("en");
    expect(resolveDialogLocale("ru-RU")).toBe("en");
    expect(resolveDialogLocale("pt")).toBe("en");
    expect(resolveDialogLocale("pt-BR")).toBe("en");
    expect(resolveDialogLocale("pt_BR")).toBe("en");
  });

  it("resolves every Chinese variant across hyphen and underscore separators", () => {
    expect(resolveDialogLocale("zh-CN")).toBe("zh-Hans");
    expect(resolveDialogLocale("zh_CN")).toBe("zh-Hans");
    expect(resolveDialogLocale("zh-Hans-SG")).toBe("zh-Hans");
    expect(resolveDialogLocale("zh-TW")).toBe("zh-Hans");
    expect(resolveDialogLocale("zh_TW")).toBe("zh-Hans");
    expect(resolveDialogLocale("zh-Hant-HK")).toBe("zh-Hans");
    expect(resolveDialogLocale("zh_MO")).toBe("zh-Hans");
  });

  it("falls back to English for unknown or empty locales", () => {
    expect(resolveDialogLocale("")).toBe("en");
    expect(resolveDialogLocale("de-DE")).toBe("en");
  });
});
