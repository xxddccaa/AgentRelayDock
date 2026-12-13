import {
  matchLocale,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from "@multica/core/i18n";

export const MULTICA_LOCALE_HEADER = "x-multica-locale";

export function isSupportedLocale(
  value: string | null,
): value is SupportedLocale {
  return (
    value !== null &&
    (SUPPORTED_LOCALES as readonly string[]).includes(value)
  );
}

// The cookie records an explicit user choice, so it is resolved on its own:
// a stored legacy zh* resolves to zh-Hans and a removed language resolves to
// English. Merging it with the browser list would let Accept-Language override
// that choice (for example a removed `fr` cookie plus a zh-CN browser).
export function resolveLocaleFromSignals({
  cookieLocale,
  acceptLanguage,
}: {
  cookieLocale?: string | null;
  acceptLanguage?: string | null;
}): SupportedLocale {
  const cookie = cookieLocale?.trim();
  if (cookie) return matchLocale([cookie]);

  const candidates: string[] = [];
  for (const part of (acceptLanguage ?? "").split(",")) {
    const tag = part.split(";")[0]?.trim();
    if (tag) candidates.push(tag);
  }

  return matchLocale(candidates);
}
