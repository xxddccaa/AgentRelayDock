import {
  cloneElement,
  forwardRef,
  useImperativeHandle,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import enCommon from "../locales/en/common.json";
import enModals from "../locales/en/modals.json";
import enEditor from "../locales/en/editor.json";
import enIssues from "../locales/en/issues.json";
import zhCommon from "../locales/zh-Hans/common.json";
import zhModals from "../locales/zh-Hans/modals.json";
import zhEditor from "../locales/zh-Hans/editor.json";
import zhIssues from "../locales/zh-Hans/issues.json";
import { getRelayBriefTemplate } from "./relay-brief-templates";

const TEST_RESOURCES = {
  en: { common: enCommon, modals: enModals, editor: enEditor, issues: enIssues },
  "zh-Hans": { common: zhCommon, modals: zhModals, editor: zhEditor, issues: zhIssues },
};

const mockCreateIssue = vi.hoisted(() => vi.fn());
const mockSetShared = vi.hoisted(() => vi.fn());
const mockSetManual = vi.hoisted(() => vi.fn());
const mockSetAgent = vi.hoisted(() => vi.fn());
const mockSetActiveMode = vi.hoisted(() => vi.fn());
const mockBeginBatchContinuation = vi.hoisted(() => vi.fn());
const mockEndBatchContinuation = vi.hoisted(() => vi.fn());
const mockClearDraft = vi.hoisted(() => vi.fn());
const mockSetLastAssignee = vi.hoisted(() => vi.fn());
const mockSetKeepOpen = vi.hoisted(() => vi.fn());
const mockInsertMarkdownAtEnd = vi.hoisted(() => vi.fn());
const mockFlushPendingUpdate = vi.hoisted(() => vi.fn());
const mockFocusEditor = vi.hoisted(() => vi.fn());

vi.mock("../voice", () => ({
  useComposerVoice: () => ({ rootRef: () => {}, onFocusCapture: () => {} }),
  VoiceDialogFooter: ({ children }: { children: ReactNode }) => children,
  VoiceMicButton: () => null,
}));

const emptyDraft = () => ({
  shared: {
    projectId: undefined as string | undefined,
    priority: "none" as "none" | "low" | "medium" | "high" | "urgent",
    dueDate: null as string | null,
    attachments: [] as unknown[],
  },
  manual: {
    title: "",
    description: "",
    status: "todo" as string,
    startDate: null as string | null,
    assigneeType: undefined as "agent" | "squad" | "member" | undefined,
    assigneeId: undefined as string | undefined,
    assigneePick: undefined as { type: "agent" | "squad" | "member"; id: string } | undefined,
    labelIds: [] as string[],
    propertyValues: {} as Record<string, string | number | boolean | string[]>,
  },
  agent: {
    prompt: "",
    actorType: undefined as "agent" | "squad" | undefined,
    actorId: undefined as string | undefined,
  },
  activeMode: "manual" as "manual" | "agent",
});

const mockDraftStore = {
  draft: emptyDraft(),
  setShared: mockSetShared,
  setManual: mockSetManual,
  setAgent: mockSetAgent,
  setActiveMode: mockSetActiveMode,
  beginBatchContinuation: mockBeginBatchContinuation,
  endBatchContinuation: mockEndBatchContinuation,
  clearDraft: mockClearDraft,
  setLastAssignee: mockSetLastAssignee,
};

const mockQuickCreateStore = {
  keepOpen: false,
  setKeepOpen: mockSetKeepOpen,
};

const mockCreateSettingsStore = {
  manualCreateFields: ["status", "priority", "assignee", "labels", "project"],
};

vi.mock("../navigation/context", () => ({
  useNavigation: () => ({ push: vi.fn() }),
}));

vi.mock("@multica/core/paths", () => ({
  issueRouteRef: (issue: { id: string; identifier?: string | null }) => issue.identifier || issue.id,
  useCurrentWorkspace: () => ({ name: "Test Workspace" }),
  useWorkspacePaths: () => ({
    issueDetail: (id: string) => `/ws-test/issues/${id}`,
    settings: () => "/ws-test/settings",
  }),
}));

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-test",
}));

vi.mock("@multica/core/issues/queries", () => ({
  issueDetailOptions: (wsId: string, id: string) => ({
    queryKey: ["issues", wsId, "detail", id],
    queryFn: () => Promise.resolve(null),
  }),
  childIssuesOptions: (wsId: string, id: string) => ({
    queryKey: ["issues", wsId, "children", id],
    queryFn: () => Promise.resolve([]),
  }),
}));

vi.mock("../issues/hooks/use-issue-trigger-preview", () => ({
  useIssueTriggerPreview: () => ({ triggers: [], totalCount: 0, isLoading: false }),
}));

vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({ getActorName: () => "Agent" }),
}));

vi.mock("../common/actor-avatar", () => ({
  ActorAvatar: () => null,
}));

vi.mock("@multica/core/issues/stores/draft-store", () => ({
  useIssueDraftStore: Object.assign(
    (selector?: (state: typeof mockDraftStore) => unknown) =>
      selector ? selector(mockDraftStore) : mockDraftStore,
    { getState: () => mockDraftStore },
  ),
}));

vi.mock("@multica/core/issues/stores/quick-create-store", () => ({
  useQuickCreateStore: (selector?: (state: typeof mockQuickCreateStore) => unknown) =>
    selector ? selector(mockQuickCreateStore) : mockQuickCreateStore,
}));

vi.mock("@multica/core/issues/stores/issue-create-settings-store", () => ({
  useIssueCreateSettingsStore: (
    selector?: (state: typeof mockCreateSettingsStore) => unknown,
  ) => (selector ? selector(mockCreateSettingsStore) : mockCreateSettingsStore),
}));

vi.mock("@multica/core/issues/mutations", () => ({
  useCreateIssue: () => ({ mutateAsync: mockCreateIssue }),
  useCreateCommentSubIssue: () => ({ mutateAsync: vi.fn() }),
  useUpdateIssue: () => ({ mutate: vi.fn() }),
}));

vi.mock("@multica/core/labels", () => ({
  useAttachLabelToIssue: () => ({ mutateAsync: vi.fn() }),
}));

vi.mock("@multica/core/properties", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/properties")>();
  return {
    ...actual,
    useSetIssueProperty: () => ({ mutateAsync: vi.fn() }),
  };
});

vi.mock("@multica/core/api", async () => {
  const { parseWithFallback } = await vi.importActual<typeof import("@multica/core/api/schema")>(
    "@multica/core/api/schema",
  );
  const { DuplicateIssueErrorBodySchema } = await vi.importActual<
    typeof import("@multica/core/api/schemas")
  >("@multica/core/api/schemas");
  return {
    api: {
      listProperties: () => Promise.resolve({ properties: [] }),
      uploadFile: vi.fn(),
    },
    ApiError: class extends Error {},
    parseWithFallback,
    DuplicateIssueErrorBodySchema,
  };
});

vi.mock("../editor", async () => {
  const uploadGate = await vi.importActual<typeof import("../editor/use-upload-gate")>(
    "../editor/use-upload-gate",
  );
  const composer = await vi.importActual<typeof import("../editor/use-composer-submit")>(
    "../editor/use-composer-submit",
  );
  const ContentEditor = forwardRef(
    ({ defaultValue, onUpdate, placeholder }: any, ref: any) => {
      const valueRef = useRef(defaultValue || "");
      const [value, setValue] = useState(defaultValue || "");
      useImperativeHandle(ref, () => ({
        getMarkdown: () => valueRef.current,
        clearContent: () => {
          valueRef.current = "";
          setValue("");
        },
        focus: (pos?: "end") => {
          mockFocusEditor(pos);
        },
        flushPendingUpdate: () => {
          return mockFlushPendingUpdate();
        },
        insertMarkdownAtEnd: (markdown: string) => {
          mockInsertMarkdownAtEnd(markdown);
          valueRef.current = `${valueRef.current}${markdown}`;
          setValue(valueRef.current);
          return true;
        },
        insertText: (text: string) => {
          valueRef.current += text;
          setValue(valueRef.current);
          onUpdate?.(valueRef.current);
          return true;
        },
        hasActiveUploads: () => false,
        insertUploadPlaceholder: () => true,
        settleUploadPlaceholder: () => false,
      }));
      return (
        <textarea
          value={value}
          placeholder={placeholder}
          onChange={(e) => {
            valueRef.current = e.target.value;
            setValue(e.target.value);
            onUpdate?.(e.target.value);
          }}
        />
      );
    },
  );
  ContentEditor.displayName = "ContentEditor";

  const TitleEditor = forwardRef(
    ({ defaultValue, placeholder, onChange }: any, ref: any) => {
      const [value, setValue] = useState(defaultValue || "");
      const inputRef = useRef<HTMLInputElement>(null);
      useImperativeHandle(ref, () => ({
        getText: () => value,
        focus: () => inputRef.current?.focus(),
        focusAtCoords: () => inputRef.current?.focus(),
      }));
      return (
        <input
          ref={inputRef}
          value={value}
          placeholder={placeholder}
          onChange={(e) => {
            setValue(e.target.value);
            onChange?.(e.target.value);
          }}
        />
      );
    },
  );
  TitleEditor.displayName = "TitleEditor";

  return {
    ...uploadGate,
    ...composer,
    useFileDropZone: () => ({ isDragOver: false, dropZoneProps: {} }),
    FileDropOverlay: () => null,
    ContentEditor,
    TitleEditor,
  };
});

vi.mock("../issues/components", () => ({
  StatusIcon: ({ status }: { status: string }) => <span>{status}</span>,
  StatusPicker: () => <div data-testid="status-picker" />,
  PriorityIcon: () => null,
  PriorityPicker: () => <div data-testid="priority-picker" />,
  StagePicker: () => <div data-testid="stage-picker" />,
  AssigneePicker: () => <div data-testid="assignee-picker" />,
  StartDatePicker: () => <div data-testid="start-date-picker" />,
  DueDatePicker: () => <div data-testid="due-date-picker" />,
  LabelPicker: () => <div data-testid="label-picker" />,
}));

vi.mock("../issues/components/pickers/assignee-picker", () => ({
  useRecordAssigneePick: () => vi.fn(),
}));

vi.mock("../issues/components/pickers/custom-property-picker", () => ({
  CustomPropertyValueInput: () => null,
  CustomPropertyValueDisplay: () => null,
}));

vi.mock("../projects/components/project-picker", () => ({
  ProjectPicker: () => <div data-testid="project-picker" />,
}));

vi.mock("@multica/ui/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@multica/ui/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuTrigger: ({ render }: { render: ReactNode }) => <>{render}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuItem: ({
    children,
    onClick,
    render,
  }: {
    children: ReactNode;
    onClick?: () => void;
    render?: ReactElement<{ role?: string; children?: ReactNode }>;
  }) =>
    render ? (
      cloneElement(render, { role: "button" }, children)
    ) : (
      <button type="button" onClick={onClick}>
        {children}
      </button>
    ),
  DropdownMenuSeparator: () => null,
  DropdownMenuSub: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuSubTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuSubContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("./issue-picker-modal", () => ({
  IssuePickerModal: () => null,
}));

vi.mock("@multica/ui/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render }: { render: ReactNode }) => <>{render}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("@multica/ui/components/ui/button", () => ({
  Button: ({
    children,
    disabled,
    onClick,
    type = "button",
    ...rest
  }: {
    children: ReactNode;
    disabled?: boolean;
    onClick?: () => void;
    type?: "button" | "submit" | "reset";
    [key: string]: unknown;
  }) => (
    <button type={type} disabled={disabled} onClick={onClick} {...rest}>
      {children}
    </button>
  ),
}));

vi.mock("@multica/ui/components/ui/switch", () => ({
  Switch: () => <input type="checkbox" />,
}));

vi.mock("@multica/ui/components/common/file-upload-button", () => ({
  FileUploadButton: () => <button type="button">Upload file</button>,
}));

vi.mock("@multica/ui/lib/utils", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));

vi.mock("sonner", () => ({
  toast: {
    custom: vi.fn(),
    dismiss: vi.fn(),
    error: vi.fn(),
  },
}));

import { CreateIssueModal } from "./create-issue";

function renderWithLocale(locale: "en" | "zh-Hans", onClose = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    onClose,
    ...render(
      <I18nProvider locale={locale} resources={TEST_RESOURCES}>
        <QueryClientProvider client={qc}>
          <CreateIssueModal onClose={onClose} />
        </QueryClientProvider>
      </I18nProvider>,
    ),
  };
}

describe("CreateIssueModal brief templates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDraftStore.draft = emptyDraft();
    mockFlushPendingUpdate.mockReturnValue(null);
    mockSetManual.mockImplementation((patch: Partial<typeof mockDraftStore.draft.manual>) => {
      mockDraftStore.draft = {
        ...mockDraftStore.draft,
        manual: { ...mockDraftStore.draft.manual, ...patch },
      };
    });
    mockSetShared.mockImplementation((patch: Partial<typeof mockDraftStore.draft.shared>) => {
      mockDraftStore.draft = {
        ...mockDraftStore.draft,
        shared: { ...mockDraftStore.draft.shared, ...patch },
      };
    });
    mockCreateIssue.mockResolvedValue({
      id: "issue-1",
      identifier: "TES-1",
      title: "Template smoke issue",
      status: "todo",
      labels: [],
    });
  });

  it("inserts the 6-section template directly into an empty editor and syncs draft", async () => {
    const user = userEvent.setup();
    renderWithLocale("en");

    const trigger = screen.getByTestId("create-issue-template-trigger");
    expect(trigger).toHaveTextContent("Brief Template");
    expect(trigger).toHaveAttribute("aria-label", "Insert 6-section brief template");

    await user.click(screen.getByRole("button", { name: "Bug Fix" }));

    const expected = getRelayBriefTemplate("bugfix", "en").body;
    expect(mockFlushPendingUpdate).toHaveBeenCalledTimes(1);
    expect(mockInsertMarkdownAtEnd).toHaveBeenCalledWith(expected);
    expect(mockSetManual).toHaveBeenCalledWith({ description: expected });
    expect(mockFocusEditor).toHaveBeenCalledWith("end");
    expect(screen.getByPlaceholderText("Add description...")).toHaveValue(expected);
  });

  it("appends the template with a blank line separator when the editor already has text", async () => {
    const user = userEvent.setup();
    renderWithLocale("en");

    const description = screen.getByPlaceholderText("Add description...");
    await user.type(description, "Existing context   ");

    await user.click(screen.getByRole("button", { name: "Frontend Feature" }));

    const expectedTemplate = getRelayBriefTemplate("frontend", "en").body;
    const expectedCombined = `Existing context\n\n${expectedTemplate}`;
    expect(mockInsertMarkdownAtEnd).toHaveBeenCalledWith(`\n\n${expectedTemplate}`);
    expect(mockSetManual).toHaveBeenLastCalledWith({ description: expectedCombined });
    expect(mockFocusEditor).toHaveBeenCalledWith("end");
  });

  it("renders Chinese trigger copy and inserts Chinese 6-section template in zh locale", async () => {
    const user = userEvent.setup();
    renderWithLocale("zh-Hans");

    const trigger = screen.getByTestId("create-issue-template-trigger");
    expect(trigger).toHaveTextContent("6 段模板");
    expect(trigger).toHaveAttribute("aria-label", "插入 6 段研发简报模板");

    await user.click(screen.getByRole("button", { name: "新 Go 接口" }));

    const expected = getRelayBriefTemplate("backend", "zh").body;
    expect(expected).toContain("## 1. 工作区与红线");
    expect(expected).toContain("## 6. 测试与验收契约");
    expect(mockInsertMarkdownAtEnd).toHaveBeenCalledWith(expected);
    expect(mockSetManual).toHaveBeenCalledWith({ description: expected });
  });

  it("preserves the manual create submission flow", async () => {
    const user = userEvent.setup();
    const { onClose } = renderWithLocale("en");

    await user.type(screen.getByPlaceholderText("Issue title"), "Template smoke issue");
    await user.click(screen.getByRole("button", { name: "Refactor" }));
    await user.click(screen.getByRole("button", { name: "Create issue" }));

    const expectedBody = getRelayBriefTemplate("refactor", "en").body;
    await waitFor(() => expect(mockCreateIssue).toHaveBeenCalledTimes(1));
    expect(mockCreateIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Template smoke issue",
        description: expectedBody,
      }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
