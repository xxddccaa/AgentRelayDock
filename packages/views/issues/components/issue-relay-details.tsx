"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { BarChart3, ChevronDown, ChevronRight, Copy, FileText, GitBranch, Loader2, Pencil, Save, Sparkles, Terminal, Workflow } from "@multica/ui/icons";
import type { Agent, AgentRuntime, AgentTask, RelayDelivery, RelayRun, UpdateIssueRelayCommandsInput } from "@multica/core/types";
import { useUpdateIssueRelayCommands } from "@multica/core/issues/mutations";
import { useActorName } from "@multica/core/workspace/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../../i18n";
import { formatTokens } from "../../runtimes/utils";
import { PitfallLearnDialog } from "../../skills/components/pitfall-learn-dialog";
import {
  buildRelayRoundBreakdown,
  formatRelayDuration,
  formatRelayElapsedSeconds,
  relayAgentMeta,
  relayHistoryTasks,
  relayPipelinePhase,
  relayRoleForAgent,
  sanitizeDirtyFileEntry,
  sanitizeDisplayPath,
  sanitizeDisplayText,
  useRoleLabel,
  useRoundRoleLabel,
  useStageLabel,
  type RelayPhase,
  type RelayRole,
  type RelayRoundBreakdown,
  type RelayRoundBreakdownItem,
  type RelayRoundRole,
} from "./issue-relay-meta";
import { useFormatSpend, useStatusLabel } from "./task-run-labels";

/**
 * The exact output contracts the backend injects and parses. Kept as literal
 * English because agents must answer with these tokens verbatim. The B1 lead
 * note has two forms: a reviewer's trade-off, and a full test the host could
 * not run.
 */
const CONTRACTS = {
  coding: `Relay round X/Y — Coding
Run only the focused tests, not the full suite: <focused_test_cmd>

Leave the work as a clean local git commit on the current branch once it is ready. Commit locally only — never git push.
If you report FULL_TEST: PASS later, add the real commit_sha, branch, diff_stat, dirty_files and test summary to relay_submit_full_test.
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
Use VERDICT: APPROVE only when there is no [A], [B1] or [B2] item.
When a Lead agent handles [B1], reserve [B2] strictly for irreversible destructive actions or public/business redlines.`,
  lead: `Relay round X/Y — B1 decision
Decide this trade-off using the project specs: <title>

Reply in exactly this format:
LEAD_DECISION: A | B | ESCALATE_B2
RATIONALE: why, citing the spec you relied on
Reserve ESCALATE_B2 strictly for irreversible external or destructive actions, or unresolved business redlines.

Relay round X/Y — B1 decision
Decide this trade-off using the project specs: Full test blocked by environment

Reply in exactly this format:
LEAD_DECISION: UPDATE_FULL_TEST | APPROVE_AS_IS | ESCALATE_B2
RATIONALE: why, citing the spec you relied on
With UPDATE_FULL_TEST, add a line FULL_TEST_CMD: <command> naming the replacement full test command.
As Technical Lead, you have final engineering authority over the relay's test commands, including overriding an overly broad initial full_test_cmd. The reviewer already approved this work and only the full test could not run. Use UPDATE_FULL_TEST to replace a host-blocked test command and re-run full testing; use APPROVE_AS_IS when the failure is purely unrelated host environment. Reserve ESCALATE_B2 strictly for irreversible external or destructive actions, or unresolved business redlines.`,
  fullTest: `Relay round X/Y — Full test
The reviewer approved. Run the full acceptance command: <full_test_cmd>

Before reporting FULL_TEST: PASS, commit this round's changes locally on the current branch — never git push. Keep dirty_files as the files still uncommitted after that commit.
Submit the result by calling the multica-relay MCP tool relay_submit_full_test with the status, a short summary, and for PASS the real commit_sha, branch, diff_stat, dirty_files and test_summary. If that tool is unavailable, reply in exactly this format:
FULL_TEST: PASS | FAIL | ENV_BLOCKED | FIXED_FOR_REVIEW
Then a short summary. Use FIXED_FOR_REVIEW only if you changed code to fix a failure and the change needs another review; use FAIL if the failure still needs a coding round. Use ENV_BLOCKED when missing OS dependencies, toolchains, or unrelated baseline build failures prevent the full suite from running (not code regressions).`,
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

function CommandField({ label, testId, children }: {
  label: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0 rounded-md border bg-background/60 px-2 py-1.5">
      <div className="text-caption text-muted-foreground">{label}</div>
      <div data-relay-command={testId} className="mt-0.5 min-w-0 break-words font-mono text-caption">
        {children}
      </div>
    </div>
  );
}

const REVIEW_CRITIQUE_MARKER_RE = /(?:\[(?:A|B1|B2)\]|\b(?:REVISE|BLOCKED)\b)/i;

function extractTaskResultText(result: unknown): string {
  if (typeof result === "string") return result.trim();
  if (!result || typeof result !== "object") return "";
  const record = result as Record<string, unknown>;
  for (const key of ["comment", "output", "summary", "text", "message"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function extractTaskPitfallText(task: AgentTask, role: RelayRole | null): string | null {
  const err = task.error?.trim() || "";
  const resultText = extractTaskResultText(task.result);
  if (err) return [resultText, err].filter(Boolean).join("\n").trim();
  const isReviewTask =
    role === "reviewer" ||
    role === "lead" ||
    (task.workflow_step?.toLowerCase().includes("review") ?? false);
  if (isReviewTask && resultText && REVIEW_CRITIQUE_MARKER_RE.test(resultText)) {
    return resultText;
  }
  return null;
}

function TestCommands({
  run,
  onOpenPitfall,
}: {
  run: RelayRun;
  onOpenPitfall: (text: string) => void;
}) {
  const { t, i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const savePitfallLabel = isZh ? "沉淀为 Skill" : "Save as Skill";
  const savePitfallTitle = isZh
    ? "从此评审意见中提取规则并沉淀为可复用 Skill"
    : "Extract rules from this feedback into a reusable Skill";
  const update = useUpdateIssueRelayCommands(run.issue_id);
  const [editing, setEditing] = useState(false);
  const [focusedDraft, setFocusedDraft] = useState("");
  const [fullDraft, setFullDraft] = useState("");
  const [focusedSnapshot, setFocusedSnapshot] = useState("");
  const [fullSnapshot, setFullSnapshot] = useState("");
  const note = run.pending_handoff_note?.trim();
  const lastSummary = run.last_summary?.trim() || "";
  const critiqueNote = note || (REVIEW_CRITIQUE_MARKER_RE.test(lastSummary) ? lastSummary : "");
  // A paused run's full-test task can still be live, which the client cannot
  // see; the backend refuses that swap and its message is what gets surfaced.
  const fullLocked = run.stage === "full_testing";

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

  // Drafts and the values they are compared against are both taken when the
  // editor opens: a command that changes underneath it (the Lead answering
  // UPDATE_FULL_TEST) is then never written back unless the person edited it.
  const startEditing = () => {
    setFocusedDraft(run.focused_test_cmd ?? "");
    setFullDraft(run.full_test_cmd ?? "");
    setFocusedSnapshot(run.focused_test_cmd ?? "");
    setFullSnapshot(run.full_test_cmd ?? "");
    setEditing(true);
  };

  const save = () => {
    if (update.isPending) return;
    const focused = focusedDraft.trim();
    const full = fullDraft.trim();
    const input: UpdateIssueRelayCommandsInput = {};
    // Only a command edited since the editor opened is sent: the backend
    // rejects the whole request when full_test_cmd is present while a full
    // test is still running.
    if (focused !== focusedSnapshot) input.focused_test_cmd = focused;
    if (full !== fullSnapshot) input.full_test_cmd = full;
    if (Object.keys(input).length === 0) {
      setEditing(false);
      return;
    }
    update.mutateAsync(input).then(
      () => setEditing(false),
      (error: unknown) => toast.error(
        error instanceof Error && error.message
          ? error.message
          : t(($) => $.relay.details.cmd_save_failed),
      ),
    );
  };

  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <SectionTitle icon={<Terminal />} title={t(($) => $.relay.details.prompts_title)} />
        {!editing && run.stage !== "approved" && (
          <Button type="button" size="xs" variant="ghost" data-relay-cmd-edit onClick={startEditing}>
            <Pencil />{t(($) => $.relay.details.cmd_edit)}
          </Button>
        )}
      </div>
      <div className="grid min-w-0 gap-1.5 sm:grid-cols-2">
        <CommandField label={t(($) => $.relay.details.focused_cmd)} testId="focused">
          {editing ? (
            <Input className="h-7 font-mono text-caption" value={focusedDraft}
              aria-label={t(($) => $.relay.details.focused_cmd)}
              onChange={(event) => setFocusedDraft(event.target.value)} />
          ) : (run.focused_test_cmd?.trim() || (
            <span className="font-sans text-muted-foreground">{t(($) => $.relay.details.focused_cmd_unset)}</span>
          ))}
        </CommandField>
        <CommandField label={t(($) => $.relay.details.full_cmd)} testId="full">
          {editing ? (
            <Input className="h-7 font-mono text-caption" value={fullDraft} disabled={fullLocked}
              aria-label={t(($) => $.relay.details.full_cmd)}
              onChange={(event) => setFullDraft(event.target.value)} />
          ) : (run.full_test_cmd?.trim() || (
            <span className="font-sans text-muted-foreground">{t(($) => $.relay.details.full_cmd_unset)}</span>
          ))}
        </CommandField>
      </div>
      {editing && (
        <div className="min-w-0 space-y-1.5" data-relay-cmd-editor>
          {fullLocked && (
            <p data-relay-cmd-full-locked className="min-w-0 break-words text-caption text-muted-foreground">
              {t(($) => $.relay.details.full_cmd_locked)}
            </p>
          )}
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Button type="button" size="xs" data-relay-cmd-save disabled={update.isPending} onClick={save}>
              {update.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Save />}
              {t(($) => $.relay.details.cmd_save)}
            </Button>
            <Button type="button" size="xs" variant="outline" data-relay-cmd-cancel disabled={update.isPending}
              onClick={() => setEditing(false)}>
              {t(($) => $.relay.details.cmd_cancel)}
            </Button>
          </div>
        </div>
      )}
      <div className="min-w-0 space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-caption font-medium">{t(($) => $.relay.details.handoff_title)}</span>
          {note && (
            <Button type="button" size="xs" variant="outline" data-relay-handoff-copy onClick={() => void copy()}>
              <Copy />{t(($) => $.relay.details.handoff_copy)}
            </Button>
          )}
          {critiqueNote && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="relay-save-pitfall-skill"
              title={savePitfallTitle}
              onClick={() => onOpenPitfall(critiqueNote)}
            >
              <Sparkles />
              {savePitfallLabel}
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

function HistoryRow({ task, index, run, agents, runtimes, onOpenPitfall }: {
  task: AgentTask;
  index: number;
  run: RelayRun;
  agents: readonly Agent[];
  runtimes: readonly AgentRuntime[];
  onOpenPitfall: (text: string) => void;
}) {
  const { i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const savePitfallLabel = isZh ? "沉淀为 Skill" : "Save as Skill";
  const savePitfallTitle = isZh
    ? "从此任务意见中提取规则并沉淀为可复用 Skill"
    : "Extract rules from this task feedback into a reusable Skill";
  const { getActorName } = useActorName();
  const roleLabel = useRoleLabel();
  const statusLabel = useStatusLabel(task.status);
  const role = relayRoleForAgent(task.agent_id, run);
  const meta = relayAgentMeta(task.agent_id, agents, runtimes);
  const duration = task.started_at && task.completed_at
    ? formatRelayDuration(task.started_at, task.completed_at)
    : null;
  const pitfallText = extractTaskPitfallText(task, role);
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
      {(duration || pitfallText) && (
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {duration && <span className="font-mono text-muted-foreground">{duration}</span>}
          {pitfallText && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="relay-history-save-pitfall-skill"
              title={savePitfallTitle}
              onClick={() => onOpenPitfall(pitfallText)}
            >
              <Sparkles />
              {savePitfallLabel}
            </Button>
          )}
        </span>
      )}
    </li>
  );
}

const ROUND_ROLE_BAR_CLASS: Record<RelayRoundRole, string> = {
  coding: "bg-chart-1",
  review: "bg-priority-high",
  lead: "bg-warning",
  full_test: "bg-success",
};

const ROUND_ROLE_ORDER: readonly RelayRoundRole[] = ["coding", "review", "lead", "full_test"];

function formatSharePercent(share: number): string {
  return `${Math.round(share * 100)}%`;
}

function RelaySwimlane({ breakdown }: { breakdown: RelayRoundBreakdown }) {
  const { t } = useT("issues");
  const roundRoleLabel = useRoundRoleLabel();
  const formatSpend = useFormatSpend();
  const maxDuration = useMemo(
    () => breakdown.items.reduce((max, item) => Math.max(max, item.durationSeconds ?? 0), 0),
    [breakdown.items],
  );
  const presentRoles = useMemo(() => {
    const seen = new Set(breakdown.items.map((item) => item.role));
    return ROUND_ROLE_ORDER.filter((role) => seen.has(role));
  }, [breakdown.items]);

  const totalDurationLabel = breakdown.totalDurationSeconds > 0
    ? formatRelayElapsedSeconds(breakdown.totalDurationSeconds)
    : null;
  const hasTotalSpend = breakdown.totalCostUsd !== null || breakdown.totalCredits.size > 0;
  const totalSpendLabel = hasTotalSpend
    ? formatSpend({ cost: breakdown.totalCostUsd ?? 0, credits: breakdown.totalCredits })
    : null;

  return (
    <div data-relay-swimlane className="min-w-0 space-y-2 rounded-md border bg-background/60 px-2.5 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-caption">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <BarChart3 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{t(($) => $.relay.details.swimlane_title)}</span>
        </div>
        {totalDurationLabel && (
          <span data-relay-swimlane-total-duration className="font-mono tabular-nums text-muted-foreground">
            {t(($) => $.relay.details.swimlane_total_duration, { duration: totalDurationLabel })}
          </span>
        )}
        {breakdown.totalTokens !== null && (
          <span data-relay-swimlane-total-tokens className="font-mono tabular-nums text-muted-foreground">
            {t(($) => $.relay.details.swimlane_tokens, { tokens: formatTokens(breakdown.totalTokens) })}
          </span>
        )}
        {totalSpendLabel && (
          <span data-relay-swimlane-total-cost className="font-mono tabular-nums text-muted-foreground">
            {t(($) => $.relay.details.swimlane_cost, { cost: totalSpendLabel })}
          </span>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-x-2.5 gap-y-1 text-micro text-muted-foreground">
          {presentRoles.map((role) => (
            <span key={role} className="inline-flex items-center gap-1">
              <span aria-hidden className={cn("size-2 rounded-full", ROUND_ROLE_BAR_CLASS[role])} />
              <span>{roundRoleLabel(role)}</span>
            </span>
          ))}
        </div>
      </div>

      <div
        data-relay-swimlane-bar
        className="flex h-2 w-full overflow-hidden rounded-full bg-muted"
      >
        {breakdown.items.map((item) => {
          const widthPct = breakdown.totalDurationSeconds > 0
            ? (item.durationShare > 0 ? item.durationShare * 100 : 0)
            : 100 / breakdown.items.length;
          if (widthPct <= 0) return null;
          const durText = item.durationSeconds !== null
            ? (formatRelayElapsedSeconds(item.durationSeconds) ?? "0s")
            : t(($) => $.relay.details.swimlane_no_duration);
          const tokenText = item.tokens !== null
            ? ` · ${t(($) => $.relay.details.swimlane_tokens, { tokens: formatTokens(item.tokens) })}`
            : "";
          return (
            <span
              key={item.task.id}
              data-relay-swimlane-segment={item.role}
              title={`#${item.index} ${roundRoleLabel(item.role)} · ${durText}${tokenText}`}
              className={cn(
                "h-full border-r border-background/60 last:border-r-0",
                ROUND_ROLE_BAR_CLASS[item.role],
                item.status === "failed" && "opacity-75",
              )}
              style={{ width: `${widthPct}%` }}
            />
          );
        })}
      </div>

      <ul className="min-w-0 space-y-1">
        {breakdown.items.map((item) => (
          <RelaySwimlaneRow key={item.task.id} item={item} maxDuration={maxDuration} />
        ))}
      </ul>
    </div>
  );
}

function RelaySwimlaneRow({ item, maxDuration }: {
  item: RelayRoundBreakdownItem;
  maxDuration: number;
}) {
  const { t } = useT("issues");
  const roundRoleLabel = useRoundRoleLabel();
  const formatSpend = useFormatSpend();
  const statusLabel = useStatusLabel(item.status);
  const widthPct = maxDuration > 0 && item.durationSeconds !== null
    ? Math.max(4, (item.durationSeconds / maxDuration) * 100)
    : 0;
  const durationText = item.durationSeconds !== null
    ? (formatRelayElapsedSeconds(item.durationSeconds) ?? "0s")
    : t(($) => $.relay.details.swimlane_no_duration);
  const hasRowSpend = item.costUsd !== null || item.credits.size > 0;
  const spendText = hasRowSpend
    ? formatSpend({ cost: item.costUsd ?? 0, credits: item.credits })
    : null;

  return (
    <li
      data-relay-swimlane-row={item.task.id}
      data-relay-swimlane-role={item.role}
      className="grid min-w-0 grid-cols-[auto_4.5rem_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 text-caption"
    >
      <span className="font-mono text-micro text-muted-foreground tabular-nums">#{item.index}</span>
      <span className="inline-flex min-w-0 items-center gap-1 text-foreground">
        <span aria-hidden className={cn("size-2 shrink-0 rounded-full", ROUND_ROLE_BAR_CLASS[item.role])} />
        <span className="truncate">{roundRoleLabel(item.role)}</span>
      </span>
      <div className="min-w-0">
        <div
          className={cn(
            "h-2 w-full overflow-hidden rounded-full bg-muted",
            item.status === "failed" && "ring-1 ring-destructive/50",
          )}
          title={`${roundRoleLabel(item.role)} · ${statusLabel} · ${durationText}`}
        >
          {widthPct > 0 && (
            <div
              className={cn("h-full rounded-full", ROUND_ROLE_BAR_CLASS[item.role])}
              style={{ width: `${widthPct}%` }}
            />
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 font-mono text-micro tabular-nums text-muted-foreground">
        <span className="text-foreground">{durationText}</span>
        {item.tokens !== null && (
          <span title={`${formatSharePercent(item.tokenShare)}`}>
            {formatTokens(item.tokens)}
          </span>
        )}
        {spendText && (
          <span title={item.costUsd !== null ? `${formatSharePercent(item.costShare)}` : undefined}>
            {spendText}
          </span>
        )}
      </div>
    </li>
  );
}

function RelayHistory({ run, tasks, agents, runtimes, onOpenPitfall }: {
  run: RelayRun;
  tasks: readonly AgentTask[];
  agents: readonly Agent[];
  runtimes: readonly AgentRuntime[];
  onOpenPitfall: (text: string) => void;
}) {
  const { t } = useT("issues");
  const history = useMemo(() => relayHistoryTasks(tasks, run), [tasks, run]);
  const breakdown = useMemo(() => buildRelayRoundBreakdown(tasks, run), [tasks, run]);
  return (
    <div className="min-w-0 space-y-1.5">
      <SectionTitle icon={<Terminal />} title={t(($) => $.relay.details.history_title)} />
      {history.length > 0 ? (
        <>
          <RelaySwimlane breakdown={breakdown} />
          <ol className="min-w-0 space-y-1">
            {history.map((task, index) => (
              <HistoryRow key={task.id} task={task} index={index + 1} run={run}
                agents={agents} runtimes={runtimes} onOpenPitfall={onOpenPitfall} />
            ))}
          </ol>
        </>
      ) : (
        <p className="min-w-0 break-words text-caption text-muted-foreground">
          {t(($) => $.relay.details.history_empty)}
        </p>
      )}
    </div>
  );
}

type DiffLineKind = "header" | "hunk" | "add" | "del" | "context";

interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

interface DiffFileSection {
  id: string;
  path: string;
  label: string;
  lines: DiffLine[];
}

const DIFF_GIT_HEADER_RE = /^diff --git (?:"?a\/([^"\s]+)"?|a\/(\S+)) (?:"?b\/([^"\s]+)"?|b\/(\S+))$/;
const DIFF_META_PREFIXES = [
  "index ",
  "--- ",
  "+++ ",
  "new file mode ",
  "deleted file mode ",
  "old mode ",
  "new mode ",
  "similarity index ",
  "dissimilarity index ",
  "rename from ",
  "rename to ",
  "copy from ",
  "copy to ",
  "Binary files ",
];

function diffBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? filePath;
}

function parseUnifiedDiffSections(diffPreview: string, fallbackLabel: string): DiffFileSection[] {
  const rawLines = diffPreview.split(/\r?\n/);
  const sections: DiffFileSection[] = [];
  let current: DiffFileSection | null = null;
  let inHunk = false;

  const startFallback = () => {
    current = {
      id: `diff-file-${sections.length}`,
      path: fallbackLabel,
      label: fallbackLabel,
      lines: [],
    };
    sections.push(current);
    inHunk = false;
  };

  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      const match = DIFF_GIT_HEADER_RE.exec(line);
      const rawPath = match?.[3] ?? match?.[4] ?? match?.[1] ?? match?.[2] ?? line.slice("diff --git ".length);
      const normalizedPath = /^(?:Users|home)\/[^/\s]+\//.test(rawPath) ? `/${rawPath}` : rawPath;
      const sanitizedPath = sanitizeDisplayPath(normalizedPath) || fallbackLabel;
      current = {
        id: `diff-file-${sections.length}`,
        path: sanitizedPath,
        label: diffBasename(sanitizedPath) || sanitizedPath,
        lines: [{ kind: "header", text: sanitizeDisplayText(line) }],
      };
      sections.push(current);
      inHunk = false;
      continue;
    }

    if (!current) {
      startFallback();
    }
    const section = current!;

    if (line.startsWith("@@")) {
      inHunk = true;
      section.lines.push({ kind: "hunk", text: line });
      continue;
    }

    if (!inHunk && DIFF_META_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      // Only sanitize metadata headers; code body lines may contain literals like `/api/v1/...`.
      section.lines.push({ kind: "header", text: sanitizeDisplayText(line) });
      continue;
    }

    if (line.startsWith("+")) {
      section.lines.push({ kind: "add", text: line });
    } else if (line.startsWith("-")) {
      section.lines.push({ kind: "del", text: line });
    } else {
      section.lines.push({ kind: "context", text: line });
    }
  }

  return sections;
}

const DIFF_LINE_CLASS: Record<DiffLineKind, string> = {
  header: "bg-muted/60 text-muted-foreground",
  hunk: "bg-info/10 text-info",
  add: "bg-success/10 text-success",
  del: "bg-destructive/10 text-destructive",
  context: "text-foreground",
};

export function buildDeliverySummaryMarkdown(
  run: RelayRun,
  delivery: RelayDelivery,
  stageText: string,
  isZh: boolean,
): string {
  const lines: string[] = [isZh ? "## 交付摘要" : "## Delivery Summary"];
  lines.push(`- ${isZh ? "分支" : "Branch"}: ${delivery.branch || "-"}`);
  lines.push(`- Commit SHA: ${delivery.commit_sha || "-"}`);
  const stageDisplay = stageText && stageText !== run.stage ? `${run.stage} (${stageText})` : run.stage;
  lines.push(`- ${isZh ? "状态" : "Status"}: ${delivery.status || "-"} / ${stageDisplay}`);

  const diffStat = delivery.diff_stat?.trim();
  if (diffStat) {
    lines.push("");
    lines.push(isZh ? "### 改动文件统计" : "### Diff Stat");
    lines.push("```");
    lines.push(sanitizeDisplayText(diffStat));
    lines.push("```");
  }

  const focusedCmd = run.focused_test_cmd?.trim();
  const fullCmd = run.full_test_cmd?.trim();
  if (focusedCmd || fullCmd) {
    lines.push("");
    lines.push(isZh ? "### 测试命令" : "### Test Commands");
    if (focusedCmd) lines.push(`- ${isZh ? "定向测试" : "Focused"}: \`${focusedCmd}\``);
    if (fullCmd) lines.push(`- ${isZh ? "全量测试" : "Full"}: \`${fullCmd}\``);
  }

  const testSummary = delivery.test_summary?.trim();
  const lastSummary = run.last_summary?.trim();
  if (testSummary || lastSummary) {
    lines.push("");
    lines.push(isZh ? "### 测试与结论摘要" : "### Test & Conclusion");
    if (testSummary) {
      lines.push(`- ${isZh ? "测试摘要" : "Test Summary"}: ${sanitizeDisplayText(testSummary)}`);
    }
    if (lastSummary) {
      lines.push(`- ${isZh ? "结论" : "Conclusion"}: ${sanitizeDisplayText(lastSummary)}`);
    }
  }

  const dirtyFiles = (delivery.dirty_files ?? [])
    .map((entry) => sanitizeDirtyFileEntry(entry))
    .filter((entry) => entry.length > 0);
  if (dirtyFiles.length > 0) {
    lines.push("");
    lines.push(isZh ? "### 未提交文件" : "### Dirty Files");
    for (const file of dirtyFiles) {
      lines.push(`- ${file}`);
    }
  }

  return lines.join("\n");
}

export function DeliverySummary({ run, delivery }: { run: RelayRun; delivery: RelayDelivery }) {
  const { t, i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const stageLabel = useStageLabel();
  const [diffOpen, setDiffOpen] = useState(false);
  const [activeFileId, setActiveFileId] = useState<string | null>(null);
  const [pendingScrollId, setPendingScrollId] = useState<string | null>(null);
  const sectionRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const diffPreview = delivery.diff_preview?.trim() ?? "";
  const diffSections = useMemo(
    () => (diffPreview ? parseUnifiedDiffSections(diffPreview, isZh ? "变更" : "diff") : []),
    [diffPreview, isZh],
  );
  const sanitizedDirtyFiles = useMemo(
    () => (delivery.dirty_files ?? []).map((entry) => sanitizeDirtyFileEntry(entry)).filter(Boolean),
    [delivery.dirty_files],
  );

  useEffect(() => {
    if (!diffOpen || !pendingScrollId) return;
    const el = sectionRefs.current[pendingScrollId];
    el?.scrollIntoView?.({ block: "start" });
    setPendingScrollId(null);
  }, [diffOpen, pendingScrollId]);

  const copySummary = async () => {
    const markdown = buildDeliverySummaryMarkdown(run, delivery, stageLabel(run.stage), isZh);
    try {
      await navigator.clipboard.writeText(markdown);
      toast.success(t(($) => $.relay.details.delivery_copied));
    } catch (error) {
      console.error("copy delivery summary failed", error);
      toast.error(t(($) => $.relay.details.delivery_copy_failed));
    }
  };

  const handleJumpToFile = (sectionId: string) => {
    setActiveFileId(sectionId);
    setPendingScrollId(sectionId);
    setDiffOpen(true);
  };

  const sanitizedDiffStat = delivery.diff_stat?.trim()
    ? sanitizeDisplayText(delivery.diff_stat.trim())
    : "";

  return (
    <div
      className="min-w-0 space-y-2 rounded-md border bg-background/60 p-2.5"
      data-testid="relay-details-delivery"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <SectionTitle icon={<GitBranch />} title={t(($) => $.relay.details.delivery_title)} />
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="relay-delivery-copy-summary"
          onClick={() => void copySummary()}
        >
          <Copy />
          {isZh ? "复制交付摘要" : "Copy Delivery"}
        </Button>
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption">
        {delivery.branch && (
          <span className="min-w-0 truncate rounded-full border bg-muted/40 px-2 py-0.5 font-mono text-foreground">
            {delivery.branch}
          </span>
        )}
        {delivery.commit_sha && (
          <span className="shrink-0 rounded-full bg-foreground/5 px-2 py-0.5 font-mono text-muted-foreground tabular-nums">
            {delivery.commit_sha.slice(0, 12)}
          </span>
        )}
        <span className="shrink-0 rounded-full border px-2 py-0.5 text-muted-foreground">
          {delivery.status}
        </span>
      </div>

      {sanitizedDiffStat && (
        <pre className="max-h-24 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-sm border bg-muted/30 px-2 py-1 font-mono text-caption text-muted-foreground">
          {sanitizedDiffStat}
        </pre>
      )}

      {sanitizedDirtyFiles.length > 0 && (
        <div className="min-w-0 space-y-1 text-caption">
          <span className="text-muted-foreground">
            {isZh ? `未提交文件（${sanitizedDirtyFiles.length}）` : `Dirty files (${sanitizedDirtyFiles.length})`}
          </span>
          <div className="flex min-w-0 flex-wrap gap-1">
            {sanitizedDirtyFiles.map((file, idx) => (
              <span
                key={`${file}-${idx}`}
                className="min-w-0 max-w-full truncate rounded-sm border border-warning/40 bg-warning/10 px-1.5 py-0.5 font-mono text-warning"
              >
                {file}
              </span>
            ))}
          </div>
        </div>
      )}

      {diffSections.length > 0 && (
        <div className="min-w-0 space-y-1.5 border-t pt-2">
          {diffSections.length > 1 && (
            <div
              className="flex min-w-0 flex-wrap items-center gap-1"
              data-testid="relay-diff-file-jump"
              role="group"
              aria-label={t(($) => $.relay.details.diff_jump_label)}
            >
              {diffSections.map((section) => {
                const isActive = activeFileId === section.id;
                return (
                  <Button
                    key={section.id}
                    type="button"
                    size="xs"
                    variant={isActive ? "secondary" : "outline"}
                    aria-pressed={isActive}
                    title={section.path}
                    onClick={() => handleJumpToFile(section.id)}
                  >
                    <FileText />
                    <span className="max-w-40 truncate">{section.label}</span>
                  </Button>
                );
              })}
            </div>
          )}

          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-expanded={diffOpen}
            data-testid="relay-delivery-diff-toggle"
            onClick={() => setDiffOpen((value) => !value)}
          >
            {diffOpen ? <ChevronDown /> : <ChevronRight />}
            {isZh
              ? diffOpen ? "收起 Unified Diff" : "展开 Unified Diff"
              : diffOpen ? "Hide Unified Diff" : "Show Unified Diff"}
            <span className="font-mono text-muted-foreground tabular-nums">({diffSections.length})</span>
          </Button>

          {diffOpen && (
            <div className="max-h-80 min-w-0 space-y-2 overflow-y-auto rounded-md border bg-background p-1.5">
              {diffSections.map((section) => {
                const isActive = activeFileId === section.id;
                return (
                  <div
                    key={section.id}
                    ref={(el) => {
                      sectionRefs.current[section.id] = el;
                    }}
                    data-diff-file-section={section.path}
                    data-active={isActive || undefined}
                    className={cn(
                      "min-w-0 overflow-hidden rounded-sm border",
                      isActive ? "border-info/60 ring-1 ring-info/40" : "border-border",
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-1.5 border-b bg-muted/40 px-2 py-1 font-mono text-caption font-medium text-foreground">
                      <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 truncate" title={section.path}>
                        {section.path}
                      </span>
                    </div>
                    <pre className="min-w-0 overflow-x-auto font-mono text-caption leading-relaxed">
                      {section.lines.map((line, idx) => (
                        <div
                          key={`${section.id}-${idx}`}
                          className={cn("min-w-full whitespace-pre px-2", DIFF_LINE_CLASS[line.kind])}
                        >
                          {line.text || " "}
                        </div>
                      ))}
                    </pre>
                  </div>
                );
              })}
            </div>
          )}
        </div>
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
  // Mount PitfallLearnDialog lazily so callers and tests without skills i18n
  // or QueryClient context only pay for it after clicking Save as Skill.
  const [pitfallText, setPitfallText] = useState<string | null>(null);
  return (
    <div className="min-w-0 space-y-3">
      <StatePipeline run={run} />
      {run.delivery && <DeliverySummary run={run} delivery={run.delivery} />}
      <TestCommands run={run} onOpenPitfall={setPitfallText} />
      <RolePrompts run={run} agents={agents} runtimes={runtimes} />
      <RelayHistory run={run} tasks={tasks} agents={agents} runtimes={runtimes} onOpenPitfall={setPitfallText} />
      {pitfallText !== null && (
        <PitfallLearnDialog
          open
          initialText={pitfallText}
          onOpenChange={(open) => {
            if (!open) setPitfallText(null);
          }}
        />
      )}
    </div>
  );
}
