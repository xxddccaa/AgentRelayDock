// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocaleAdapterProvider } from "./adapter-context";
import { I18nProvider } from "./provider";
import { UserLocaleSync } from "./user-locale-sync";
import type { SupportedLocale } from "./types";

const state = vi.hoisted(() => ({ language: "zh-Hans" }));

vi.mock("../auth", () => ({
  useAuthStore: (selector: (state: { user: { language: string } }) => unknown) =>
    selector({ user: { language: state.language } }),
}));

const resources = {
  en: { common: { save: "Save" } },
  "zh-Hans": { common: { save: "保存" } },
};

const adapter = {
  getUserChoice: () => null,
  getSystemPreferences: () => ["en"],
  persist: vi.fn(),
};

let reload: ReturnType<typeof vi.fn>;
let originalLocation: Location;

function tree(locale: SupportedLocale) {
  return (
    <I18nProvider locale={locale} resources={resources}>
      <LocaleAdapterProvider adapter={adapter}>
        <UserLocaleSync />
      </LocaleAdapterProvider>
    </I18nProvider>
  );
}

beforeEach(() => {
  state.language = "zh-Hans";
  adapter.persist.mockClear();
  reload = vi.fn();
  originalLocation = window.location;
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { reload },
  });
});

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: originalLocation,
  });
});

it("restores the saved locale on another device and stops reloading once it matches", () => {
  const first = render(tree("en"));
  expect(adapter.persist).toHaveBeenCalledExactlyOnceWith("zh-Hans");
  expect(reload).toHaveBeenCalledTimes(1);
  first.unmount();

  adapter.persist.mockClear();
  reload.mockClear();
  render(tree("zh-Hans"));
  expect(adapter.persist).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
});

it("normalizes a saved Traditional Chinese account language before persisting", () => {
  state.language = "zh-Hant";

  render(tree("en"));

  expect(adapter.persist).toHaveBeenCalledExactlyOnceWith("zh-Hans");
  expect(reload).toHaveBeenCalledTimes(1);
});

it("falls back a removed account language to English on a Chinese device", () => {
  state.language = "fr";

  render(tree("zh-Hans"));

  expect(adapter.persist).toHaveBeenCalledExactlyOnceWith("en");
  expect(reload).toHaveBeenCalledTimes(1);
});

it.each(["zh-TW", "zh", "zh-Hant-HK"])(
  "does not reload when %s normalizes to the active locale",
  (language) => {
    state.language = language;

    render(tree("zh-Hans"));

    expect(adapter.persist).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  },
);

it("does not reload when a removed account language normalizes to the active English locale", () => {
  state.language = "ja";

  render(tree("en"));

  expect(adapter.persist).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
});
