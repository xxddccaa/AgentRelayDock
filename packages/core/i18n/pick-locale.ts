import { match } from "@formatjs/intl-localematcher";
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  type LocaleAdapter,
  type SupportedLocale,
} from "./types";

// Every Chinese variant — Simplified, Traditional, and legacy or region-tagged
// forms such as zh-TW and zh-HK — reads the single Simplified bundle, because
// the app no longer ships a separate Traditional one.
const CHINESE_TAG = /^zh(?:[-_]|$)/i;

function normalizeCandidate(candidate: string): string {
  return CHINESE_TAG.test(candidate.trim()) ? "zh-Hans" : candidate;
}

export function matchLocale(candidates: string[]): SupportedLocale {
  if (candidates.length === 0) return DEFAULT_LOCALE;
  try {
    return match(
      candidates.map(normalizeCandidate),
      SUPPORTED_LOCALES,
      DEFAULT_LOCALE,
    ) as SupportedLocale;
  } catch {
    return DEFAULT_LOCALE;
  }
}

export function pickLocale(adapter: LocaleAdapter): SupportedLocale {
  const choice = adapter.getUserChoice();
  if (choice) return matchLocale([choice]);
  return matchLocale(adapter.getSystemPreferences());
}
