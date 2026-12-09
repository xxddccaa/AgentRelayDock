"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type PendingApprovalUser } from "@multica/core/api";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../../i18n";
import { SettingsRow, SettingsSection } from "./settings-layout";

const pendingUsersKey = ["admin", "pending-users"] as const;

export function UserApprovalsTab() {
  const { t } = useT("settings");
  const qc = useQueryClient();
  const [actionError, setActionError] = useState("");

  const { data: pendingUsers = [], isLoading } = useQuery({
    queryKey: pendingUsersKey,
    queryFn: () => api.listPendingUsers(),
  });

  const approveMutation = useMutation({
    mutationFn: (id: string) => api.approveUser(id),
    onSuccess: () => {
      setActionError("");
      void qc.invalidateQueries({ queryKey: pendingUsersKey });
    },
    onError: (err) => {
      setActionError(
        err instanceof Error ? err.message : t(($) => $.approvals.approve_failed),
      );
    },
  });

  const rejectMutation = useMutation({
    mutationFn: (id: string) => api.rejectUser(id),
    onSuccess: () => {
      setActionError("");
      void qc.invalidateQueries({ queryKey: pendingUsersKey });
    },
    onError: (err) => {
      setActionError(
        err instanceof Error ? err.message : t(($) => $.approvals.reject_failed),
      );
    },
  });

  const isBusy = approveMutation.isPending || rejectMutation.isPending;

  return (
    <div className="space-y-6">
      <SettingsSection
        title={t(($) => $.approvals.title)}
        description={t(($) => $.approvals.description)}
      >
        {actionError && (
          <p className="px-4 py-2 text-body text-destructive">{actionError}</p>
        )}
        {isLoading ? (
          <p className="px-4 py-4 text-body text-muted-foreground">
            {t(($) => $.approvals.loading)}
          </p>
        ) : pendingUsers.length === 0 ? (
          <p className="px-4 py-4 text-body text-muted-foreground">
            {t(($) => $.approvals.empty)}
          </p>
        ) : (
          pendingUsers.map((u: PendingApprovalUser) => (
            <SettingsRow
              key={u.id}
              label={u.username || u.name}
              description={u.created_at}
            >
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  disabled={isBusy}
                  onClick={() => approveMutation.mutate(u.id)}
                >
                  {t(($) => $.approvals.approve)}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isBusy}
                  onClick={() => rejectMutation.mutate(u.id)}
                >
                  {t(($) => $.approvals.reject)}
                </Button>
              </div>
            </SettingsRow>
          ))
        )}
      </SettingsSection>
    </div>
  );
}
