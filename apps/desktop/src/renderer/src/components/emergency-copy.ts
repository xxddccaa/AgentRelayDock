import type { SupportedLocale } from "@multica/core/i18n";

const LOCALE_STORAGE_KEY = "multica-locale";

function matchSupportedLocale(raw: string): SupportedLocale {
  const parts = raw
    .trim()
    .toLowerCase()
    .replace(/_/g, "-")
    .split("-")
    .filter(Boolean);
  const lang = parts[0];
  if (lang === "zh") return "zh-Hans";
  return "en";
}

function readStoredLocale(): string | null {
  try {
    return typeof window !== "undefined"
      ? window.localStorage.getItem(LOCALE_STORAGE_KEY)
      : null;
  } catch {
    return null;
  }
}

export function resolveDesktopEmergencyLocale(
  preferredLocale?: SupportedLocale,
): SupportedLocale {
  if (preferredLocale) return preferredLocale;
  const stored = readStoredLocale();
  if (stored) return matchSupportedLocale(stored);
  const systemLocale =
    typeof window !== "undefined" ? window.desktopAPI?.systemLocale : "";
  if (systemLocale) return matchSupportedLocale(systemLocale);
  const docLang =
    typeof document !== "undefined" ? document.documentElement.lang : "";
  if (docLang && docLang.toLowerCase() !== "en") {
    return matchSupportedLocale(docLang);
  }
  const navLang =
    typeof navigator !== "undefined" ? navigator.language : "";
  return matchSupportedLocale(navLang || docLang || "en");
}

export const DESKTOP_EMERGENCY_COPY: Record<
  SupportedLocale,
  {
    crashTitle: string;
    crashDescription: string;
    crashFallbackError: string;
    reload: string;
    configTitle: string;
    configDescriptionBefore: string;
    configDescriptionAfter: string;
  }
> = {
  en: {
    crashTitle: "Something went wrong",
    crashDescription:
      "Multica hit an unexpected error and could not keep rendering. Reloading usually recovers — your work is stored on the server.",
    crashFallbackError: "An unexpected error occurred.",
    reload: "Reload",
    configTitle: "Desktop configuration error",
    configDescriptionBefore: "Multica could not load ",
    configDescriptionAfter: ". Fix or remove the file and restart the app.",
  },
  "zh-Hans": {
    crashTitle: "出现了问题",
    crashDescription:
      "Multica 遇到意外错误，无法继续渲染。重新加载通常可以恢复，你的数据已保存在服务端。",
    crashFallbackError: "发生了意外错误。",
    reload: "重新加载",
    configTitle: "桌面端配置错误",
    configDescriptionBefore: "Multica 无法加载 ",
    configDescriptionAfter: "。请修复或删除该文件后重启应用。",
  },
};
