"use client";

import { useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { ChevronDown, ChevronRight, Copy, Sparkles, Terminal, Workflow } from "@multica/ui/icons";
import type { Agent, AgentRuntime, AgentTask, RelayRun } from "@multica/core/types";
import { useActorName } from "@multica/core/workspace/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../../i18n";
import {
  formatRelayDuration,
  relayAgentMeta,
  relayHistoryTasks,
  relayPipelinePhase,
  relayRoleForAgent,
  useRoleLabel,
  useStageLabel,
  type RelayPhase,
  type RelayRole,
} from "./issue-relay-meta";
import { useStatusLabel } from "./task-run-labels";

/**
 * The exact output contracts the backend injects and parses. Kept as literal
 * English because agents must answer with these tokens verbatim.
 */
const CONTRACTS = {
  coding: `Relay round X/Y — Coding
Run only the focused tests, not the full suite: <focused_test_cmd>
When done, end with a short summary of what changed and which tests ran.`,
  review: `Relay round X/Y — Review
Fresh diff review: earlier review context was reset. Read the complete diff for this issue from scratch.

Reply in exactly this format:
VERDICT: APPROVE | REVISE | BLOCKED
[A] a change the coder can just make
[B1] an engineering trade-off inside one module
  Option A: ...
  Option B: ...
  Recommended: A
[B2] a human red line (schema, API contract, cross-repo, ambiguity)
  Option A: ...
  Option B: ...
  Recommended: B
[D] a finding you are ignoring, with the reason
Use VERDICT: APPROVE only when there is no [A], [B1] or [B2] item.`,
  lead: `Relay round X/Y — B1 decision
Decide this trade-off using the project specs: <title>
Reply in exactly this format:
LEAD_DECISION: A | B | ESCALATE_B2
RATIONALE: why, citing the spec you relied on
Use ESCALATE_B2 when the choice touches a schema, API contract, another repository, or is ambiguous.`,
  fullTest: `Relay round X/Y — Full test
The reviewer approved. Run the full acceptance command: <full_test_cmd>

Reply in exactly this format:
FULL_TEST: PASS | FAIL | FIXED_FOR_REVIEW
Then a short summary. Use FIXED_FOR_REVIEW only if you changed code to fix a failure and the change needs another review; use FAIL if the failure still needs a coding round.`,
} as const;

function SectionTitle({ icon, title }: { icon: ReactNode; title: string }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-label font-medium">
      <span aria-hidden className="shrink-0 text-muted-foreground">{icon}</span>
      <span className="min-w-0 break-words">{title}</span>
    </div>
  );
}

function PipelineStep({ phase, index, title, hint, active, children }: {
  phase: RelayPhase;
  index: number;
  title: string;
  hint: string;
  active: boolean;
  children?: ReactNode;
}) {
  const { t } = useT("issues");
  return (
    <li
      data-relay-stage-step={phase}
      data-active={active || undefined}
      className={cn(
        "min-w-0 rounded-md border px-2 py-1.5",
        active ? "border-info/50 bg-info/5" : "bg-background/60",
      )}
    >
      <div className="flex min-w-0 items-start gap-1.5 text-caption font-medium">
        <span className="shrink-0 font-mono text-muted-foreground">{index}.</span>
        <span className="min-w-0 break-words">{title}</span>
        {active && (
          <span className="ml-auto shrink-0 rounded-full bg-info/10 px-1.5 text-caption text-info">
            {t(($) => $.relay.details.current_stage)}
          </span>
        )}
      </div>
      <div className="mt-0.5 min-w-0 break-words font-mono text-caption text-muted-foreground">{hint}</div>
      {children}
    </li>
  );
}

function StatePipeline({ run }: { run: RelayRun }) {
  const { t } = useT("issues");
  const stageLabel = useStageLabel();
  const phase = relayPipelinePhase(run.stage, run.paused_from_stage);
  // The server sets this only for the round-9 reviewer reset; deriving it from
  // the round alone would also mark coding and round-10 review as fresh.
  const fresh = run.force_fresh_session;
  return (
    <div className="min-w-0 space-y-1.5">
      <SectionTitle icon={<Workflow />} title={t(($) => $.relay.details.pipeline_title)} />
      <p className="min-w-0 break-words text-caption text-muted-foreground">
        {t(($) => $.relay.details.orchestration_note)}
      </p>
      <ol className="grid min-w-0 gap-1.5 sm:grid-cols-5">
        <PipelineStep phase="coder" index={1} active={phase === "coder"}
          title={t(($) => $.relay.details.stage_coder)}
          hint={t(($) => $.relay.details.stage_coder_hint, {
            max: run.max_context_rounds,
            next: run.max_context_rounds + 1,
            total: run.max_total_rounds,
          })}>
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1">
            <span data-relay-details-round className="rounded-full bg-foreground/5 px-1.5 py-0.5 font-mono text-caption">
              {t(($) => $.relay.details.round, { round: run.round, total: run.max_total_rounds })}
            </span>
          </div>
        </PipelineStep>
        <PipelineStep phase="reviewer" index={2} active={phase === "reviewer"}
          title={t(($) => $.relay.details.stage_reviewer)}
          hint={t(($) => $.relay.details.stage_reviewer_hint)}>
          {fresh && (
            <span data-relay-details-fresh
              className="mt-1 inline-flex items-center gap-0.5 rounded-full border border-info/40 px-1.5 py-0.5 text-caption text-info">
              <Sparkles aria-hidden className="size-3" />
              {t(($) => $.relay.details.fresh_session)}
            </span>
          )}
        </PipelineStep>
        <PipelineStep phase="decisions" index={3} active={phase === "decisions"}
          title={t(($) => $.relay.details.stage_decisions)}
          hint={t(($) => $.relay.details.stage_decisions_hint)} />
        <PipelineStep phase="full_test" index={4} active={phase === "full_test"}
          title={t(($) => $.relay.details.stage_full_test)}
          hint={t(($) => $.relay.details.stage_full_test_hint)}>
          {!run.full_test_cmd?.trim() && (
            <div className="mt-1 min-w-0 break-words text-caption text-muted-foreground">
              {t(($) => $.relay.details.full_cmd_unset)}
            </div>
          )}
        </PipelineStep>
        <PipelineStep phase="approved" index={5} active={phase === "approved"}
          title={t(($) => $.relay.details.stage_approved)}
          hint={t(($) => $.relay.details.stage_approved_hint)} />
      </ol>
      {run.stage === "paused" && run.paused_from_stage && (
        <span data-relay-details-paused className="inline-block rounded-full border border-warning/40 px-2 py-0.5 text-caption text-warning">
          {t(($) => $.relay.details.paused_from, { stage: stageLabel(run.paused_from_stage) })}
        </span>
      )}
      {run.stage === "failed" && (
        <span data-relay-details-failed className="inline-block rounded-full border border-destructive/40 px-2 py-0.5 text-caption text-destructive">
          {t(($) => $.relay.details.failed_stage)}
        </span>
      )}
    </div>
  );
}

function CommandRow({ label, value, unset, testId }: {
  label: string;
  value: string | null;
  unset: string;
  testId: string;
}) {
  const command = value?.trim();
  return (
    <div className="min-w-0 rounded-md border bg-background/60 px-2 py-1.5">
      <div className="text-caption text-muted-foreground">{label}</div>
      <div data-relay-command={testId} className="mt-0.5 min-w-0 break-words font-mono text-caption">
        {command || <span className="font-sans text-muted-foreground">{unset}</span>}
      </div>
    </div>
  );
}

function TestCommands({ run }: { run: RelayRun }) {
  const { t } = useT("issues");
  const note = run.pending_handoff_note?.trim();

  const copy = async () => {
    if (!note) return;
    try {
      await navigator.clipboard.writeText(note);
      toast.success(t(($) => $.relay.details.handoff_copied));
    } catch (error) {
      console.error("copy handoff note failed", error);
      toast.error(t(($) => $.relay.details.handoff_copy_failed));
    }
  };

  return (
    <div className="min-w-0 space-y-1.5">
      <SectionTitle icon={<Terminal />} title={t(($) => $.relay.details.prompts_title)} />
      <div className="grid min-w-0 gap-1.5 sm:grid-cols-2">
        <CommandRow label={t(($) => $.relay.details.focused_cmd)} value={run.focused_test_cmd}
          unset={t(($) => $.relay.details.focused_cmd_unset)} testId="focused" />
        <CommandRow label={t(($) => $.relay.details.full_cmd)} value={run.full_test_cmd}
          unset={t(($) => $.relay.details.full_cmd_unset)} testId="full" />
      </div>
      <div className="min-w-0 space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-caption font-medium">{t(($) => $.relay.details.handoff_title)}</span>
          {note && (
            <Button type="button" size="xs" variant="outline" data-relay-handoff-copy onClick={() => void copy()}>
              <Copy />{t(($) => $.relay.details.handoff_copy)}
            </Button>
          )}
        </div>
        {note ? (
          <pre data-relay-handoff
            className="max-h-40 min-w-0 overflow-y-auto whitespace-pre-wrap break-words rounded-md border bg-background/60 px-2 py-1.5 font-mono text-caption">
            {note}
          </pre>
        ) : (
          <p className="min-w-0 break-words text-caption text-muted-foreground">
            {t(($) => $.relay.details.handoff_empty)}
          </p>
        )}
      </div>
    </div>
  );
}

function RolePromptCard({ role, agentId, agents, runtimes }: {
  role: RelayRole;
  agentId: string;
  agents: readonly Agent[];
  runtimes: readonly AgentRuntime[];
}) {
  const { t } = useT("issues");
  const { getActorName } = useActorName();
  const roleLabel = useRoleLabel();
  const meta = relayAgentMeta(agentId, agents, runtimes);
  const instructions = meta.agent?.instructions?.trim();
  const system = meta.agent?.system_instructions?.trim();
  return (
    <div data-relay-role-prompt={role} className="min-w-0 rounded-md border bg-background/60 px-2.5 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-caption text-muted-foreground">{roleLabel(role)}</span>
        <span className="min-w-0 max-w-40 truncate text-caption font-medium text-foreground">{getActorName("agent", agentId)}</span>
        {meta.summary && (
          <span data-relay-role-runtime className="min-w-0 max-w-44 truncate rounded-full bg-foreground/5 px-1.5 py-0.5 font-mono text-caption text-muted-foreground">
            {meta.summary}
          </span>
        )}
      </div>
      <div data-relay-role-instructions
        className="mt-1 max-h-40 min-w-0 overflow-y-auto whitespace-pre-wrap break-words rounded-sm bg-background/60 px-2 py-1 text-caption">
        {instructions || <span className="text-muted-foreground">{t(($) => $.relay.details.no_instructions)}</span>}
      </div>
      {system && (
        <div className="mt-1 min-w-0">
          <div className="text-caption font-medium text-muted-foreground">{t(($) => $.relay.details.system_instructions)}</div>
          <div className="mt-0.5 max-h-40 min-w-0 overflow-y-auto whitespace-pre-wrap break-words rounded-sm bg-background/60 px-2 py-1 text-caption">
            {system}
          </div>
        </div>
      )}
    </div>
  );
}

function ContractReference() {
  const { t } = useT("issues");
  const [open, setOpen] = useState(false);
  const contracts = [
    { key: "coding", title: t(($) => $.relay.details.contract_coding_title), body: CONTRACTS.coding },
    { key: "review", title: t(($) => $.relay.details.contract_review_title), body: CONTRACTS.review },
    { key: "lead", title: t(($) => $.relay.details.contract_lead_title), body: CONTRACTS.lead },
    { key: "full_test", title: t(($) => $.relay.details.contract_full_test_title), body: CONTRACTS.fullTest },
  ];
  return (
    <div className="min-w-0 space-y-1 border-t pt-1.5">
      <Button type="button" size="xs" variant="ghost" data-relay-contracts-toggle
        aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {open ? <ChevronDown /> : <ChevronRight />}
        {t(($) => $.relay.details.contracts_toggle)}
      </Button>
      {open && (
        <div data-relay-contracts className="min-w-0 space-y-1.5">
          <p className="min-w-0 break-words text-caption text-muted-foreground">
            {t(($) => $.relay.details.contracts_note)}
          </p>
          {contracts.map((contract) => (
            <div key={contract.key} data-relay-contract={contract.key} className="min-w-0">
              <div className="text-caption font-medium">{contract.title}</div>
              <pre className="mt-0.5 min-w-0 overflow-x-auto whitespace-pre-wrap break-words rounded-sm bg-background/60 px-2 py-1 font-mono text-caption">
                {contract.body}
              </pre>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function RolePrompts({ run, agents, runtimes }: {
  run: RelayRun;
  agents: readonly Agent[];
  runtimes: readonly AgentRuntime[];
}) {
  const { t } = useT("issues");
  const roles: RelayRole[] = ["coder", "reviewer"];
  if (run.lead_agent_id) roles.push("lead");
  const agentIdOf = (role: RelayRole): string => {
    if (role === "coder") return run.coder_agent_id;
    if (role === "reviewer") return run.reviewer_agent_id;
    return run.lead_agent_id ?? "";
  };
  return (
    <div className="min-w-0 space-y-1.5">
      <SectionTitle icon={<Workflow />} title={t(($) => $.relay.details.roles_title)} />
      <div className="min-w-0 space-y-1.5">
        {roles.map((role) => (
          <RolePromptCard key={role} role={role} agentId={agentIdOf(role)} agents={agents} runtimes={runtimes} />
        ))}
      </div>
      <ContractReference />
    </div>
  );
}

function HistoryRow({ task, index, run, agents, runtimes }: {
  task: AgentTask;
  index: number;
  run: RelayRun;
  agents: readonly Agent[];
  runtimes: readonly AgentRuntime[];
}) {
  const { getActorName } = useActorName();
  const roleLabel = useRoleLabel();
  const statusLabel = useStatusLabel(task.status);
  const role = relayRoleForAgent(task.agent_id, run);
  const meta = relayAgentMeta(task.agent_id, agents, runtimes);
  const duration = task.started_at && task.completed_at
    ? formatRelayDuration(task.started_at, task.completed_at)
    : null;
  return (
    <li data-relay-history-row={task.id}
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border bg-background/60 px-2 py-1 text-caption">
      <span className="shrink-0 font-mono text-muted-foreground">#{index}</span>
      {role && (
        <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-muted-foreground">{roleLabel(role)}</span>
      )}
      <span className="min-w-0 max-w-40 truncate text-foreground">{getActorName("agent", task.agent_id)}</span>
      {meta.summary && (
        <span className="min-w-0 max-w-40 truncate font-mono text-muted-foreground">{meta.summary}</span>
      )}
      <span className="shrink-0 text-muted-foreground">{statusLabel}</span>
      {task.workflow_step && (
        <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-muted-foreground">{task.workflow_step}</span>
      )}
      {duration && <span className="ml-auto shrink-0 font-mono text-muted-foreground">{duration}</span>}
    </li>
  );
}

function RelayHistory({ run, tasks, agents, runtimes }: {
  run: RelayRun;
  tasks: readonly AgentTask[];
  agents: readonly Agent[];
  runtimes: readonly AgentRuntime[];
}) {
  const { t } = useT("issues");
  const history = useMemo(() => relayHistoryTasks(tasks, run), [tasks, run]);
  return (
    <div className="min-w-0 space-y-1.5">
      <SectionTitle icon={<Terminal />} title={t(($) => $.relay.details.history_title)} />
      {history.length > 0 ? (
        <ol className="min-w-0 space-y-1">
          {history.map((task, index) => (
            <HistoryRow key={task.id} task={task} index={index + 1} run={run}
              agents={agents} runtimes={runtimes} />
          ))}
        </ol>
      ) : (
        <p className="min-w-0 break-words text-caption text-muted-foreground">
          {t(($) => $.relay.details.history_empty)}
        </p>
      )}
    </div>
  );
}

/** Whitebox view of a relay run: stage machine, prompts, and task history. */
export function IssueRelayDetails({ run, agents, runtimes, tasks }: {
  run: RelayRun;
  agents: readonly Agent[];
  runtimes: readonly AgentRuntime[];
  tasks: readonly AgentTask[];
}) {
  return (
    <div className="min-w-0 space-y-3">
      <StatePipeline run={run} />
      <TestCommands run={run} />
      <RolePrompts run={run} agents={agents} runtimes={runtimes} />
      <RelayHistory run={run} tasks={tasks} agents={agents} runtimes={runtimes} />
    </div>
  );
}
