"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ListChecks,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Shield,
  Sparkles,
} from "@multica/ui/icons";
import type { Agent, RelayDecision, RelayRun, StartIssueRelayInput } from "@multica/core/types";
import {
  usePauseIssueRelay,
  useResolveIssueRelayDecision,
  useResumeIssueRelay,
  useStartIssueRelay,
} from "@multica/core/issues/mutations";
import { useActorName } from "@multica/core/workspace/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@multica/ui/components/ui/select";
import { ActorAvatar } from "../../common/actor-avatar";
import { useT } from "../../i18n";

const ACTIVE_STAGES = new Set(["coding", "reviewing", "b1_pending", "full_testing"]);
const RESTARTABLE_STAGES = new Set(["paused", "approved", "failed", "b2_blocked"]);
const NO_LEAD = "__none__";

export function isRelayActive(stage: string): boolean {
  return ACTIVE_STAGES.has(stage);
}

export function canRestartRelay(stage: string): boolean {
  return RESTARTABLE_STAGES.has(stage);
}

/** Ids of options are the wire values; labels are display copy from the server. */
function optionText(option: { id: string; label: string }): string {
  return option.label ? `${option.id} — ${option.label}` : option.id;
}

function useStageLabel() {
  const { t } = useT("issues");
  return (stage: string): string => {
    switch (stage) {
      case "coding": return t(($) => $.relay.stages.coding);
      case "reviewing": return t(($) => $.relay.stages.reviewing);
      case "b1_pending": return t(($) => $.relay.stages.b1_pending);
      case "b2_blocked": return t(($) => $.relay.stages.b2_blocked);
      case "full_testing": return t(($) => $.relay.stages.full_testing);
      case "approved": return t(($) => $.relay.stages.approved);
      case "paused": return t(($) => $.relay.stages.paused);
      case "failed": return t(($) => $.relay.stages.failed);
      default: return stage;
    }
  };
}

/** Collapsed entry point. Once started, the header strip replaces it. */
export function IssueRelayStartBar({ issueId, agents }: { issueId: string; agents: Agent[] }) {
  const { t } = useT("issues");
  const [open, setOpen] = useState(false);
  if (open) {
    return (
      <section className="mt-3 min-w-0 rounded-lg border bg-muted/30 px-3 py-2" data-relay-start-form>
        <RelayStartForm issueId={issueId} agents={agents} onDone={() => setOpen(false)} />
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

function RelayStartForm({ issueId, agents, run, onDone }: {
  issueId: string;
  agents: Agent[];
  run?: RelayRun;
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

  const coder = coderId || active[0]?.id || "";
  const reviewers = active.filter((agent) => agent.id !== coder);
  const reviewer = reviewerId && reviewerId !== coder ? reviewerId : reviewers[0]?.id ?? "";
  const leads = active.filter((agent) => agent.id !== coder);
  const lead = leadId === NO_LEAD ? "" : leadId && leadId !== coder ? leadId : "";
  const valid = !!coder && !!reviewer && coder !== reviewer;

  const items = (list: Agent[]) => list.map((agent) => ({ value: agent.id, label: agent.name }));
  const submit = () => {
    if (!valid || start.isPending) return;
    const body: StartIssueRelayInput = { coder_agent_id: coder, reviewer_agent_id: reviewer };
    if (lead) body.lead_agent_id = lead;
    if (focusedCmd.trim()) body.focused_test_cmd = focusedCmd.trim();
    if (fullCmd.trim()) body.full_test_cmd = fullCmd.trim();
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
  items: { value: string; label: string }[];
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
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function IssueRelayPanel({ issueId, run, decisions, agents, marker }: {
  issueId: string;
  run: RelayRun;
  decisions: RelayDecision[];
  agents: Agent[];
  /** Marks the workbench container when no P1 task body renders below it. */
  marker?: string;
}) {
  const { t } = useT("issues");
  const stageLabel = useStageLabel();
  const [reconfiguring, setReconfiguring] = useState(false);
  // The server only sets this while the run is actually in the round-9 review;
  // deriving it from the round alone would show the pill during coding too.
  const fresh = run.force_fresh_session;
  const pendingB2 = decisions.filter((d) => d.category === "b2" && d.status === "pending");
  const b1 = decisions.filter((d) => d.category === "b1");
  // A decision can only be resolved from stages the decision endpoint accepts;
  // showing Override anywhere else offers a guaranteed 409.
  const canResolveDecisions = ["coding", "b1_pending", "b2_blocked", "failed"].includes(run.stage);

  return (
    <section
      aria-label={t(($) => $.relay.configure_title)}
      data-relay-panel=""
      data-relay-workbench={marker}
      className="mt-3 min-w-0 space-y-2 rounded-lg border bg-muted/30 px-3 py-2"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2" data-relay-stage={run.stage}>
          <span className="rounded-full border px-2 py-0.5 text-caption font-medium" data-relay-stage-label>
            {stageLabel(run.stage)}
          </span>
          <span className="rounded-full bg-foreground/5 px-2 py-0.5 font-mono text-caption" data-testid="relay-round-badge">
            {t(($) => $.relay.round_badge, { round: run.round, total: run.max_total_rounds })}
          </span>
          {fresh && (
            <span className="flex items-center gap-1 rounded-full border border-info/40 px-2 py-0.5 text-caption text-info" data-relay-fresh>
              <Sparkles aria-hidden className="size-3" />{t(($) => $.relay.fresh_diff_hint)}
            </span>
          )}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <RelayAgent label={t(($) => $.relay.coder_label)} agentId={run.coder_agent_id} />
          <RelayAgent label={t(($) => $.relay.reviewer_label)} agentId={run.reviewer_agent_id} />
          {run.lead_agent_id && <RelayAgent label={t(($) => $.relay.lead_label)} agentId={run.lead_agent_id} />}
        </div>
        <RelayActions issueId={issueId} run={run} hasPendingB2={pendingB2.length > 0}
          onReconfigure={() => setReconfiguring((v) => !v)} />
      </div>

      {(run.blocked_reason || run.last_summary) && (
        <div className="min-w-0 space-y-1 border-t pt-2 text-caption" data-relay-summary>
          {run.blocked_reason && (
            <p className="flex min-w-0 items-start gap-1.5 text-warning">
              <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                <span className="font-medium">{t(($) => $.relay.blocked_reason_label)}: </span>{run.blocked_reason}
              </span>
            </p>
          )}
          {run.last_summary && (
            <p className="min-w-0 break-words text-muted-foreground">
              <span className="font-medium text-foreground">{t(($) => $.relay.last_summary_label)}: </span>{run.last_summary}
            </p>
          )}
        </div>
      )}

      {reconfiguring && (
        <div className="border-t pt-2" data-relay-reconfigure>
          <RelayStartForm issueId={issueId} agents={agents} run={run} onDone={() => setReconfiguring(false)} />
        </div>
      )}

      {pendingB2.map((decision) => (
        <B2DecisionCard key={decision.id} issueId={issueId} decision={decision} />
      ))}
      {b1.length > 0 && <B1DecisionLog issueId={issueId} decisions={b1} canOverride={canResolveDecisions} />}
    </section>
  );
}

function RelayAgent({ label, agentId }: { label: string; agentId: string }) {
  const { getActorName } = useActorName();
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground" data-relay-agent>
      <ActorAvatar actorType="agent" actorId={agentId} size="xs" />
      <span className="shrink-0">{label}:</span>
      <span className="max-w-32 truncate text-foreground">{getActorName("agent", agentId)}</span>
    </span>
  );
}

function RelayActions({ issueId, run, hasPendingB2, onReconfigure }: {
  issueId: string;
  run: RelayRun;
  /** A pending B2 owns the resume action; its card renders Approve & Resume. */
  hasPendingB2: boolean;
  onReconfigure: () => void;
}) {
  const { t } = useT("issues");
  const pause = usePauseIssueRelay(issueId);
  const resume = useResumeIssueRelay(issueId);
  const busy = pause.isPending || resume.isPending;
  const fail = () => toast.error(t(($) => $.relay.action_failed));

  return (
    <div className="ml-auto flex shrink-0 items-center gap-1" data-relay-actions>
      {isRelayActive(run.stage) && (
        <Button type="button" size="xs" variant="outline" disabled={busy}
          onClick={() => { pause.mutateAsync().then(undefined, fail); }}>
          {pause.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Pause />}
          {t(($) => $.relay.pause_button)}
        </Button>
      )}
      {run.can_resume && !hasPendingB2 && (
        <Button type="button" size="xs" variant="outline" disabled={busy}
          onClick={() => { resume.mutateAsync().then(undefined, fail); }}>
          {resume.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Play />}
          {t(($) => $.relay.resume_button)}
        </Button>
      )}
      {canRestartRelay(run.stage) && (
        <Button type="button" size="xs" variant="ghost" onClick={onReconfigure}>
          <RotateCcw />{t(($) => $.relay.restart_button)}
        </Button>
      )}
    </div>
  );
}

function DecisionOptionPicker({ decision, choice, onChoice, note, onNote }: {
  decision: RelayDecision;
  choice: string;
  onChoice: (value: string) => void;
  note: string;
  onNote: (value: string) => void;
}) {
  const { t } = useT("issues");
  // Recommended first: the scan order is the recommendation.
  const options = useMemo(
    () => [...decision.options].sort((a, b) => Number(b.recommended) - Number(a.recommended)),
    [decision.options],
  );
  return (
    <div className="min-w-0 space-y-2">
      {options.length > 0 && (
        <div className="flex min-w-0 flex-wrap gap-1.5" role="group" aria-label={t(($) => $.relay.options_label)}>
          {options.map((option) => (
            <Button key={option.id} type="button" size="xs"
              variant={choice === option.id ? "default" : "outline"}
              aria-pressed={choice === option.id}
              onClick={() => onChoice(option.id)}>
              {optionText(option)}
              {option.recommended && (
                <span className="rounded-full bg-background/20 px-1.5 py-0.5 text-caption" data-recommended>
                  {t(($) => $.relay.recommended_badge)}
                </span>
              )}
            </Button>
          ))}
        </div>
      )}
      <Input className="h-8" value={note} onChange={(event) => onNote(event.target.value)}
        aria-label={t(($) => $.relay.custom_option_label)}
        placeholder={t(($) => $.relay.custom_option_placeholder)} />
    </div>
  );
}

function B2DecisionCard({ issueId, decision }: { issueId: string; decision: RelayDecision }) {
  const { t } = useT("issues");
  const resolve = useResolveIssueRelayDecision(issueId);
  const [choice, setChoice] = useState("");
  const [note, setNote] = useState("");
  const chosen = choice || (note.trim() ? "custom" : "");

  const submit = () => {
    if (!chosen || resolve.isPending) return;
    resolve.mutateAsync({
      decisionId: decision.id,
      input: { chosen_option: chosen, resolution_note: note.trim(), override: false },
    }).then(
      () => { setChoice(""); setNote(""); },
      () => toast.error(t(($) => $.relay.action_failed)),
    );
  };

  return (
    <div data-testid="relay-b2-card"
      className="min-w-0 space-y-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2">
      <div className="flex min-w-0 items-center gap-1.5 text-label font-medium text-destructive">
        <Shield aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 break-words">{t(($) => $.relay.b2_title)}</span>
      </div>
      <div className="min-w-0 space-y-1">
        <p className="break-words text-body font-medium">{decision.title}</p>
        {decision.context_summary && (
          <p className="whitespace-pre-wrap break-words text-caption text-muted-foreground">{decision.context_summary}</p>
        )}
      </div>
      <DecisionOptionPicker decision={decision} choice={choice} onChoice={setChoice} note={note} onNote={setNote} />
      <Button type="button" size="xs" disabled={!chosen || resolve.isPending} onClick={submit}>
        {resolve.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Play />}
        {t(($) => $.relay.approve_and_resume)}
      </Button>
    </div>
  );
}

function B1DecisionLog({ issueId, decisions, canOverride }: {
  issueId: string;
  decisions: RelayDecision[];
  canOverride: boolean;
}) {
  const { t } = useT("issues");
  return (
    <div className="min-w-0 space-y-1.5 border-t pt-2" data-testid="relay-b1-log">
      <div className="flex items-center gap-1.5 text-label font-medium">
        <ListChecks aria-hidden className="size-4" />{t(($) => $.relay.b1_title)}
      </div>
      {decisions.map((decision) => (
        <B1DecisionRow key={decision.id} issueId={issueId} decision={decision} canOverride={canOverride} />
      ))}
    </div>
  );
}

function B1DecisionRow({ issueId, decision, canOverride }: {
  issueId: string;
  decision: RelayDecision;
  /** Only stages the decision endpoint accepts can carry a working Override. */
  canOverride: boolean;
}) {
  const { t } = useT("issues");
  const resolve = useResolveIssueRelayDecision(issueId);
  const [overriding, setOverriding] = useState(false);
  const [choice, setChoice] = useState("");
  const [note, setNote] = useState("");
  const pending = decision.status === "pending";
  const chosenNumber = decision.options.find((option) => option.id === decision.chosen_option);
  const chosenLabel = chosenNumber ? optionText(chosenNumber) : decision.chosen_option;
  const source = decision.decision_source === "human"
    ? t(($) => $.relay.source_human)
    : t(($) => $.relay.source_lead);
  const chosen = choice || (note.trim() ? "custom" : "");

  const submitOverride = () => {
    if (!chosen || resolve.isPending) return;
    resolve.mutateAsync({
      decisionId: decision.id,
      input: { chosen_option: chosen, resolution_note: note.trim(), override: true },
    }).then(
      () => setOverriding(false),
      () => toast.error(t(($) => $.relay.action_failed)),
    );
  };

  return (
    <div className="min-w-0 rounded-md border bg-background/60 px-2.5 py-2 text-caption" data-relay-b1-row>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 break-words font-medium">{decision.title}</span>
        {pending ? (
          <span data-relay-b1-pending className="shrink-0 rounded-full border border-info/40 bg-info/10 px-1.5 py-0.5 text-caption text-info">
            {t(($) => $.relay.stages.b1_pending)}
          </span>
        ) : (
          <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-caption text-muted-foreground">{source}</span>
        )}
        {decision.status === "overridden" && (
          <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-caption text-muted-foreground">
            {t(($) => $.relay.overridden_badge)}
          </span>
        )}
        {decision.status === "resolved" && canOverride && (
          <Button type="button" size="xs" variant="ghost" className="ml-auto"
            onClick={() => setOverriding((v) => !v)}>
            {t(($) => $.relay.override_button)}
          </Button>
        )}
      </div>
      {decision.context_summary && (
        <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">{decision.context_summary}</p>
      )}
      {chosenLabel && (
        <p className="mt-1 break-words">
          <span className="text-muted-foreground">{t(($) => $.relay.options_label)}: </span>{chosenLabel}
        </p>
      )}
      {decision.resolution_note && (
        <p className="mt-1 break-words text-muted-foreground">{decision.resolution_note}</p>
      )}
      {overriding && canOverride && (
        <div className="mt-2 space-y-2 border-t pt-2" data-relay-b1-override>
          <DecisionOptionPicker decision={decision} choice={choice} onChoice={setChoice} note={note} onNote={setNote} />
          <Button type="button" size="xs" disabled={!chosen || resolve.isPending} onClick={submitOverride}>
            {resolve.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <RotateCcw />}
            {t(($) => $.relay.override_confirm)}
          </Button>
        </div>
      )}
    </div>
  );
}
