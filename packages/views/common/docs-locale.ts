// Docs-site path prefix for a UI language. English docs are prefix-less;
// Chinese docs live under `/docs/zh/`.
export function docsLocalePrefix(language?: string): string {
  if (language?.toLowerCase().startsWith("zh")) return "/zh";
  return "";
}
