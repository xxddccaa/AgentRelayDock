"use client";

import { useWorkspaceId } from "@multica/core/hooks";
import { useNavigation } from "../../navigation";
import { useT } from "../../i18n";
import {
  RelayCommandCenterBody,
  parseRelayCommandCenterView,
  type RelayCommandCenterView,
} from "./relay-overview-dialog";

/**
 * Full-width workspace 8+2 Relay Command Center (`/{ws}/relay`).
 * Syncs the active view mode with `?view=list|pipeline|queue|digest|analytics|mission|manager`.
 */
export function RelayCommandCenterPage() {
  const wsId = useWorkspaceId();
  const { t, i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const { pathname, searchParams, replace } = useNavigation();

  const viewMode = parseRelayCommandCenterView(searchParams.get("view"));

  const handleViewModeChange = (next: RelayCommandCenterView) => {
    const params = new URLSearchParams(searchParams);
    if (next === "list") {
      params.delete("view");
    } else {
      params.set("view", next);
    }
    const qs = params.toString();
    replace(qs ? `${pathname}?${qs}` : pathname);
  };

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col bg-background"
      data-testid="relay-command-center-page"
    >
      <RelayCommandCenterBody
        wsId={wsId}
        mode="page"
        viewMode={viewMode}
        onViewModeChange={handleViewModeChange}
        title={
          <h1 className="text-title font-semibold">
            {isZh ? "研发接力指挥中心" : t(($) => $.relay.overview.title)}
          </h1>
        }
        description={
          <p className="text-caption text-muted-foreground">
            {t(($) => $.relay.overview.description)}
          </p>
        }
      />
    </div>
  );
}
