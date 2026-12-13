import { docsLocalePrefix } from "../../common/docs-locale";

export function daemonRuntimesDocsHref(language?: string): string {
  return `https://multica.ai/docs${docsLocalePrefix(language)}/daemon-runtimes`;
}

export function customRuntimeDocsHref(language?: string): string {
  const base = daemonRuntimesDocsHref(language);
  if (language?.toLowerCase().startsWith("zh")) {
    return `${base}#${encodeURIComponent("自定义运行时配置")}`;
  }
  return `${base}#custom-runtime-profiles`;
}
