export const DOCK_REPO_URL = "https://github.com/xxddccaa/AgentRelayDock";
export const DOCS_URL = "https://github.com/xxddccaa/AgentRelayDock#readme";
export const CHANGELOG_URL = "https://github.com/xxddccaa/AgentRelayDock/commits/main";

// Root README has no README.zh-CN.md sibling, so Chinese points at docs/agent-relay-dock/README.md
// instead of appending /zh to #readme.
export function docsUrl(language?: string, slug?: string): string {
  const isZh = Boolean(language?.toLowerCase().startsWith("zh"));
  if (!slug) {
    return isZh ? `${DOCK_REPO_URL}/blob/main/docs/agent-relay-dock/README.md` : DOCS_URL;
  }
  const file = isZh ? `${slug}.zh.mdx` : `${slug}.mdx`;
  return `${DOCK_REPO_URL}/blob/main/apps/docs/content/docs/${file}`;
}
