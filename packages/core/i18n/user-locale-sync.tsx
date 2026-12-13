"use client";

import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useAuthStore } from "../auth";
import { useLocaleAdapter } from "./adapter-context";
import { matchLocale } from "./pick-locale";

// Pulls the server-stored `user.language` into the local locale adapter on
// login. Without this, switching device (macOS → Windows, browser → desktop)
// loses the user's language preference: pickLocale only consults the local
// adapter (cookie / localStorage), never user.language.
//
// Mounts inside CoreProvider so it has access to the auth store + locale
// adapter + i18n instance. Renders nothing.
//
// Loop safety: the account value may predate the current locale set, so both
// sides are normalized first (legacy zh* → zh-Hans, removed languages → en).
// Reload only fires when the normalized account locale differs from the
// normalized active one; after reload both sides match and the effect no-ops.
export function UserLocaleSync() {
  const userLanguage = useAuthStore((s) => s.user?.language ?? null);
  const adapter = useLocaleAdapter();
  const { i18n } = useTranslation();

  useEffect(() => {
    if (!userLanguage) return;
    const accountLocale = matchLocale([userLanguage]);
    if (accountLocale === matchLocale([i18n.language])) return;
    adapter.persist(accountLocale);
    if (typeof window !== "undefined") window.location.reload();
  }, [userLanguage, i18n.language, adapter]);

  return null;
}
