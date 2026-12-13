import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { SUPPORTED_LOCALES } from "@multica/core/i18n";
import settings from "../locales/zh-Hans/settings.json";
import { useLanguageSwitch } from "./use-language-switch";

const state = vi.hoisted(() => ({
  language: "zh-Hans",
  persist: vi.fn(),
  updateMe: vi.fn(),
}));

vi.mock("../i18n", () => ({
  useT: () => ({
    t: (selector: (resource: typeof settings) => string) => selector(settings),
    i18n: { language: state.language },
  }),
}));

vi.mock("@multica/core/i18n/react", () => ({
  useLocaleAdapter: () => ({ persist: state.persist }),
}));

vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (store: { user: null }) => unknown) =>
    selector({ user: null }),
}));

vi.mock("@multica/core/api", () => ({
  api: { updateMe: state.updateMe },
}));

beforeEach(() => {
  state.language = "zh-Hans";
  vi.clearAllMocks();
});

describe("shared language switch", () => {
  it("offers every supported locale in Settings and the account menu", () => {
    const { result } = renderHook(() => useLanguageSwitch());

    expect(result.current.options.map(({ value }) => value)).toEqual(
      [...SUPPORTED_LOCALES],
    );
    expect(result.current.options.find(({ value }) => value === "zh-Hans")).toEqual({
      value: "zh-Hans",
      label: "简体中文",
    });
  });

  it.each(["zh-Hans", "zh-CN", "zh-Hant", "zh-TW"])(
    "recognizes %s as the Simplified Chinese option without persisting an unchanged language",
    async (language) => {
      state.language = language;
      const { result } = renderHook(() => useLanguageSwitch());

      expect(result.current.currentLocale).toBe("zh-Hans");
      await result.current.changeLanguage("zh-Hans");
      expect(state.persist).not.toHaveBeenCalled();
      expect(state.updateMe).not.toHaveBeenCalled();
    },
  );

  it("treats removed languages as English", () => {
    state.language = "ja";
    const { result } = renderHook(() => useLanguageSwitch());

    expect(result.current.currentLocale).toBe("en");
  });
});
