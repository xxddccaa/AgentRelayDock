"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Loader2, Play, Sparkles } from "@multica/ui/icons";
import type { Agent, AgentRuntime, IssueBlocker, RelayRun, StartIssueRelayInput } from "@multica/core/types";
import { useStartIssueRelay } from "@multica/core/issues/mutations";
import { Button } from "@multica/ui/components/ui/button";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { Input } from "@multica/ui/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@multica/ui/components/ui/select";
import { useT } from "../../i18n";
import { relayAgentMeta } from "./issue-relay-meta";

const NO_LEAD = "__none__";

/** Collapsed entry point. Once started, the relay header strip replaces it. */
export function IssueRelayStartBar({ issueId, agents, runtimes = [], blockers = [] }: {
  issueId: string;
  agents: Agent[];
  runtimes?: AgentRuntime[];
  /** The issue's direct prerequisites, offered as a queue-on-start option. */
  blockers?: IssueBlocker[];
}) {
  const { t } = useT("issues");
  const [open, setOpen] = useState(false);
  if (open) {
    return (
      <section className="mt-3 min-w-0 rounded-lg border bg-muted/30 px-3 py-2" data-relay-start-form>
        <RelayStartForm issueId={issueId} agents={agents} runtimes={runtimes} blockers={blockers} onDone={() => setOpen(false)} />
      </section>
    );
  }
  return (
    <div className="mt-3 flex min-w-0 items-center" data-relay-start-bar>
      <Button type="button" size="xs" variant="outline" onClick={() => setOpen(true)}>
        <Sparkles />{t(($) => $.relay.start_button)}
      </Button>
    </div>
  );
}

export function RelayStartForm({ issueId, agents, runtimes = [], run, blockers = [], onDone }: {
  issueId: string;
  agents: Agent[];
  runtimes?: AgentRuntime[];
  run?: RelayRun;
  /** Direct prerequisites; the queue option only appears when there are any. */
  blockers?: IssueBlocker[];
  onDone: () => void;
}) {
  const { t } = useT("issues");
  const start = useStartIssueRelay(issueId);
  const active = useMemo(() => agents.filter((agent) => !agent.archived_at), [agents]);
  const [coderId, setCoderId] = useState(run?.coder_agent_id ?? "");
  const [reviewerId, setReviewerId] = useState(run?.reviewer_agent_id ?? "");
  const [leadId, setLeadId] = useState(run?.lead_agent_id ?? "");
  const [focusedCmd, setFocusedCmd] = useState(run?.focused_test_cmd ?? "");
  const [fullCmd, setFullCmd] = useState(run?.full_test_cmd ?? "");
  // Restarting a queued run keeps waiting unless the person unchecks it.
  const [waitForBlockers, setWaitForBlockers] = useState(run?.stage === "queued_dependency");
  const hasBlockers = blockers.length > 0;

  const coder = coderId || active[0]?.id || "";
  const reviewers = active.filter((agent) => agent.id !== coder);
  const reviewer = reviewerId && reviewerId !== coder ? reviewerId : reviewers[0]?.id ?? "";
  const leads = active.filter((agent) => agent.id !== coder);
  const lead = leadId === NO_LEAD ? "" : leadId && leadId !== coder ? leadId : "";
  const valid = !!coder && !!reviewer && coder !== reviewer;

  const items = (list: Agent[]) => list.map((agent) => {
    const meta = relayAgentMeta(agent.id, agents, runtimes);
    return { value: agent.id, label: agent.name, hint: meta.summary || undefined };
  });
  const submit = () => {
    if (!valid || start.isPending) return;
    const body: StartIssueRelayInput = { coder_agent_id: coder, reviewer_agent_id: reviewer };
    if (lead) body.lead_agent_id = lead;
    if (focusedCmd.trim()) body.focused_test_cmd = focusedCmd.trim();
    if (fullCmd.trim()) body.full_test_cmd = fullCmd.trim();
    if (hasBlockers && waitForBlockers) body.wait_for_blockers = true;
    // A successful start replaces the form with the relay header, so the
    // outcome hangs off the promise rather than a per-call callback.
    start.mutateAsync(body).then(onDone, () => toast.error(t(($) => $.relay.start_failed)));
  };

  return (
    <form className="min-w-0 space-y-2" onSubmit={(event) => { event.preventDefault(); submit(); }}>
      <div className="text-label font-medium">{t(($) => $.relay.configure_title)}</div>
      <div className="grid min-w-0 gap-2 sm:grid-cols-3">
        <AgentSelect label={t(($) => $.relay.coder_label)} value={coder}
          items={items(active)} onChange={setCoderId} />
        <AgentSelect label={t(($) => $.relay.reviewer_label)} value={reviewer}
          items={items(reviewers)} onChange={setReviewerId} />
        <AgentSelect label={t(($) => $.relay.lead_label)} value={lead || NO_LEAD}
          items={[...items(leads), { value: NO_LEAD, label: t(($) => $.relay.lead_none) }]}
          onChange={setLeadId} />
      </div>
      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
        <Input className="h-8 min-w-0" value={focusedCmd} onChange={(e) => setFocusedCmd(e.target.value)}
          aria-label={t(($) => $.relay.focused_cmd_label)} placeholder={t(($) => $.relay.focused_cmd_label)} />
        <Input className="h-8 min-w-0" value={fullCmd} onChange={(e) => setFullCmd(e.target.value)}
          aria-label={t(($) => $.relay.full_cmd_label)} placeholder={t(($) => $.relay.full_cmd_label)} />
      </div>
      {hasBlockers && (
        <label className="flex min-w-0 cursor-pointer items-start gap-2 text-caption" data-relay-wait-for-blockers>
          <Checkbox className="mt-0.5" checked={waitForBlockers}
            onCheckedChange={(checked) => setWaitForBlockers(checked === true)} />
          <span className="min-w-0">
            <span className="font-medium">{t(($) => $.relay.wait_for_blockers_label)}</span>
            <span className="ml-1 text-muted-foreground">{t(($) => $.relay.wait_for_blockers_hint)}</span>
          </span>
        </label>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="xs" disabled={!valid || start.isPending}>
          {start.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Play />}
          {t(($) => $.relay.submit_start)}
        </Button>
        <Button type="button" size="xs" variant="ghost" onClick={onDone}>
          {t(($) => $.relay.cancel_start)}
        </Button>
        {!valid && <span className="text-caption text-muted-foreground">{t(($) => $.relay.validation_same_agent)}</span>}
      </div>
    </form>
  );
}

/** A labeled Base UI select; items are required so the trigger shows labels. */
function AgentSelect({ label, value, items, onChange }: {
  label: string;
  value: string;
  items: { value: string; label: string; hint?: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <Select items={items} value={value} onValueChange={(next) => onChange(String(next))} disabled={items.length === 0}>
      <SelectTrigger size="sm" className="w-full min-w-0" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false} align="start">
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value} className="text-caption">
            <span className="flex min-w-0 items-center justify-between gap-2">
              <span className="min-w-0 truncate">{item.label}</span>
              {item.hint && (
                <span className="shrink-0 font-mono text-caption text-muted-foreground">{item.hint}</span>
              )}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
