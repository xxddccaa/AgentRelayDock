import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { i18n as I18n } from "i18next";
import type { SupportedLocale } from "@multica/core/i18n";
import en from "./locales/en.json";
import zhHans from "./locales/zh-Hans.json";

export type FolderMessage = keyof typeof en;

const NAMESPACE = "ee-project-folders";

export const FOLDER_LOCALES: Record<SupportedLocale, Record<FolderMessage, string>> = {
  en,
  "zh-Hans": zhHans,
};

/**
 * The app's i18n instance only carries the open-source namespaces, so this
 * package adds its own bundle the first time a component needs it.
 */
function ensureBundle(i18n: I18n): void {
  for (const lng of new Set([i18n.language, "en"])) {
    if (!lng || i18n.hasResourceBundle(lng, NAMESPACE)) continue;
    i18n.addResourceBundle(lng, NAMESPACE, FOLDER_LOCALES[lng as SupportedLocale] ?? en);
  }
}

type Translate = (key: FolderMessage, options?: Record<string, string>) => string;

export function useFoldersT(): Translate {
  const { i18n } = useTranslation();
  ensureBundle(i18n);
  const language = i18n.language;
  return useCallback<Translate>(
    // The selector-typed t only knows the open-source namespaces.
    (key, options) => (i18n.t as unknown as (key: string, options: object) => string)(key, { ns: NAMESPACE, lng: language, ...options }),
    [i18n, language],
  );
}
