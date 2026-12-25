import { docsUrl } from "../../layout/help-links";

export function daemonRuntimesDocsHref(language?: string): string {
  return docsUrl(language, "daemon-runtimes");
}

export function customRuntimeDocsHref(language?: string): string {
  const base = daemonRuntimesDocsHref(language);
  if (language?.toLowerCase().startsWith("zh")) {
    return `${base}#${encodeURIComponent("自定义运行时配置")}`;
  }
  return `${base}#custom-runtime-profiles`;
}
