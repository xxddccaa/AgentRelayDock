export type RelayBriefTemplateId =
  | "bugfix"
  | "frontend"
  | "backend"
  | "tests"
  | "refactor";

export interface RelayBriefTemplateSection {
  number: 1 | 2 | 3 | 4 | 5 | 6;
  heading: string;
  content: string;
}

export interface RelayBriefTemplateLocalized {
  label: string;
  sections: [
    RelayBriefTemplateSection,
    RelayBriefTemplateSection,
    RelayBriefTemplateSection,
    RelayBriefTemplateSection,
    RelayBriefTemplateSection,
    RelayBriefTemplateSection,
  ];
}

export interface RelayBriefTemplate {
  id: RelayBriefTemplateId;
  zh: RelayBriefTemplateLocalized;
  en: RelayBriefTemplateLocalized;
}

export interface ResolvedRelayBriefTemplate {
  id: RelayBriefTemplateId;
  locale: "zh" | "en";
  label: string;
  sections: RelayBriefTemplateLocalized["sections"];
  body: string;
}

const ZH_HEADINGS = {
  1: "工作区与红线",
  2: "File Map",
  3: "改动需求",
  4: "Non-Goals",
  5: "环境约束",
  6: "测试与验收契约",
} as const;

const EN_HEADINGS = {
  1: "Workspace & Redlines",
  2: "File Map",
  3: "Requirements",
  4: "Non-Goals",
  5: "Environment Constraints",
  6: "Test & Acceptance Contract",
} as const;

function makeSections(
  headings: typeof ZH_HEADINGS | typeof EN_HEADINGS,
  contents: [string, string, string, string, string, string],
): RelayBriefTemplateLocalized["sections"] {
  return [
    { number: 1, heading: headings[1], content: contents[0] },
    { number: 2, heading: headings[2], content: contents[1] },
    { number: 3, heading: headings[3], content: contents[2] },
    { number: 4, heading: headings[4], content: contents[3] },
    { number: 5, heading: headings[5], content: contents[4] },
    { number: 6, heading: headings[6], content: contents[5] },
  ];
}

function formatSections(sections: RelayBriefTemplateLocalized["sections"]): string {
  return sections
    .map((section) => `## ${section.number}. ${section.heading}\n${section.content}`)
    .join("\n\n");
}

function resolveRelayBriefLocale(locale?: string): "zh" | "en" {
  return (locale ?? "en").toLowerCase().startsWith("zh") ? "zh" : "en";
}

export const RELAY_BRIEF_TEMPLATES: readonly RelayBriefTemplate[] = [
  {
    id: "bugfix",
    zh: {
      label: "修 Bug",
      sections: makeSections(ZH_HEADINGS, [
        "- 固定工作区目录：`<worktree-path>`\n- 目标分支：`<branch-name>`（基线 commit：`<sha>`）\n- 严禁触碰主目录、`git push` 或无关并行沙箱文件；禁止提交运行时注入目录",
        "- `<path/to/faulty-file>`（修改）：`<根因位置与修复点>`\n- `<path/to/regression-test>`（新增/修改）：`<回归测试用例>`",
        "1. 复现现象：`<输入 / 操作 -> 当前错误表现>`\n2. 预期行为：`<修复后的正确结果与边界条件>`\n3. 根因修复：`<最小侵入修复方案，不改变无关契约>`",
        "- 不顺带重构无关模块或升级依赖\n- 不修改未在 File Map 中列出的接口契约或配置",
        "- 测试与静态检查命令必须前台同步运行至退出\n- 代码注释使用英文，仅说明非显而易见的约束与原因",
        "- `focused_test_cmd`: `<定向复现与回归测试命令>`\n- `full_test_cmd`: `<受影响包测试 + lint + typecheck>`\n- 验收标准：修复前失败的回归用例转为通过，无无关改动，评审 `APPROVE`",
      ]),
    },
    en: {
      label: "Bug Fix",
      sections: makeSections(EN_HEADINGS, [
        "- Fixed workspace directory: `<worktree-path>`\n- Target branch: `<branch-name>` (baseline commit: `<sha>`)\n- Do not touch the primary checkout, run `git push`, modify unrelated sandbox files, or commit runtime-injected directories",
        "- `<path/to/faulty-file>` (modify): `<root cause location and fix>`\n- `<path/to/regression-test>` (create/modify): `<regression test case>`",
        "1. Reproduction: `<input / action -> current broken behavior>`\n2. Expected behavior: `<correct outcome and edge cases>`\n3. Root-cause fix: `<minimal change without altering unrelated contracts>`",
        "- No opportunistic refactoring or dependency upgrades\n- No changes to API contracts or configs outside the File Map",
        "- Run all tests and checks synchronously in the foreground until exit\n- Write code comments in English only for non-obvious constraints or rationale",
        "- `focused_test_cmd`: `<targeted reproduction and regression test command>`\n- `full_test_cmd`: `<affected package tests + lint + typecheck>`\n- Acceptance: regression test fails before fix and passes after, clean diff, reviewer `APPROVE`",
      ]),
    },
  },
  {
    id: "frontend",
    zh: {
      label: "新前端功能",
      sections: makeSections(ZH_HEADINGS, [
        "- 固定工作区目录：`<worktree-path>`\n- 目标分支：`<branch-name>`（基线 commit：`<sha>`）\n- 严禁触碰主目录、`git push` 或无关 UI 模块；禁止提交运行时注入目录",
        "- `<packages/views/.../component.tsx>`（新增/修改）：`<UI 组件与交互逻辑>`\n- `<packages/views/.../component.test.tsx>`（新增/修改）：`<组件与交互单测>`\n- `<apps/web|apps/desktop/...>`（如需接线）：`<路由或入口接线>`",
        "1. 用户场景与交互入口：`<页面/弹窗位置、触发条件与状态流>`\n2. 组件与状态设计：`<复用现有原语与 Query/Zustand 边界>`\n3. 文案与可访问性：`<i18n/双语策略、aria-label、空态/加载/错误态>`",
        "- 不新增第三方图标库、内联 SVG 或 emoji（统一从 `@multica/ui/icons` 导入）\n- 不在 `packages/views/` 定义 Zustand store 或直接引入 `next/*`",
        "- 使用共享语义 token 与 `--text-*` 字号刻度\n- 前端单测、ESLint、typecheck 必须前台同步运行至退出",
        "- `focused_test_cmd`: `pnpm --filter @multica/views exec vitest run <test-file>`\n- `full_test_cmd`: `<vitest + eslint + typecheck>`\n- 验收标准：关键交互、双语文案与边界态全部通过，ESLint 0 error，评审 `APPROVE`",
      ]),
    },
    en: {
      label: "Frontend Feature",
      sections: makeSections(EN_HEADINGS, [
        "- Fixed workspace directory: `<worktree-path>`\n- Target branch: `<branch-name>` (baseline commit: `<sha>`)\n- Do not touch the primary checkout, run `git push`, modify unrelated UI modules, or commit runtime-injected directories",
        "- `<packages/views/.../component.tsx>` (create/modify): `<UI component and interaction logic>`\n- `<packages/views/.../component.test.tsx>` (create/modify): `<component and interaction tests>`\n- `<apps/web|apps/desktop/...>` (if wiring needed): `<route or entry-point wiring>`",
        "1. User flow & entry point: `<surface location, trigger, and state transitions>`\n2. Component & state boundaries: `<reuse existing primitives and Query/Zustand rules>`\n3. Copy & accessibility: `<i18n/bilingual handling, aria-label, empty/loading/error states>`",
        "- Do not add icon libraries, inline SVGs, or emojis (import from `@multica/ui/icons`)\n- Do not define Zustand stores or import `next/*` inside `packages/views/`",
        "- Use shared semantic tokens and the `--text-*` type scale\n- Run Vitest, ESLint, and typecheck synchronously in the foreground until exit",
        "- `focused_test_cmd`: `pnpm --filter @multica/views exec vitest run <test-file>`\n- `full_test_cmd`: `<vitest + eslint + typecheck>`\n- Acceptance: key interactions, bilingual copy, and edge states pass; ESLint 0 errors; reviewer `APPROVE`",
      ]),
    },
  },
  {
    id: "backend",
    zh: {
      label: "新 Go 接口",
      sections: makeSections(ZH_HEADINGS, [
        "- 固定工作区目录：`<worktree-path>`\n- 目标分支：`<branch-name>`（基线 commit：`<sha>`）\n- 严禁触碰主目录、`git push` 或添加外键/级联约束；禁止提交运行时注入目录",
        "- `server/internal/handler/<handler>.go`（新增/修改）：`<HTTP handler 与权限校验>`\n- `server/internal/handler/<handler>_test.go`（新增/修改）：`<handler 集成测试>`\n- `packages/core/api/schema.ts`（如需）：`<zod 响应 schema 与默认回退>`",
        "1. 接口契约：`<METHOD /api/workspaces/:wsId/...>`、请求参数与响应 JSON\n2. 鉴权与校验：`<workspace 成员校验、UUID 解析规则与错误码>`\n3. 数据访问与并发：`<sqlc 查询、事务边界与行锁顺序>`",
        "- 不破坏既有 API 响应字段兼容性\n- 不在 handler 外跳过 `util.ParseUUID` 错误检查或添加隐式兜底适配器",
        "- 如变更 SQL 需执行 `make sqlc`；并发索引须单独成单语句迁移文件\n- 所有 Go 测试命令必须前台同步运行至退出",
        "- `focused_test_cmd`: `cd server && go test ./internal/handler -run <TestName>`\n- `full_test_cmd`: `make test`\n- 验收标准：正常路径、越权、非法 UUID 与空/异常响应均覆盖，评审 `APPROVE`",
      ]),
    },
    en: {
      label: "Go Backend Endpoint",
      sections: makeSections(EN_HEADINGS, [
        "- Fixed workspace directory: `<worktree-path>`\n- Target branch: `<branch-name>` (baseline commit: `<sha>`)\n- Do not touch the primary checkout, run `git push`, add foreign keys/cascades, or commit runtime-injected directories",
        "- `server/internal/handler/<handler>.go` (create/modify): `<HTTP handler and auth checks>`\n- `server/internal/handler/<handler>_test.go` (create/modify): `<handler integration tests>`\n- `packages/core/api/schema.ts` (if consumed by UI): `<zod response schema and fallbacks>`",
        "1. Contract: `<METHOD /api/workspaces/:wsId/...>`, request payload, and response JSON\n2. Auth & validation: `<workspace membership gate, UUID parsing, and error codes>`\n3. Data & locking: `<sqlc queries, transaction scope, and row lock ordering>`",
        "- Do not break existing API response compatibility\n- Do not skip `util.ParseUUID` error checks or add unrequested legacy shims",
        "- Run `make sqlc` after SQL edits; keep each concurrent index in its own migration file\n- Run all Go test commands synchronously in the foreground until exit",
        "- `focused_test_cmd`: `cd server && go test ./internal/handler -run <TestName>`\n- `full_test_cmd`: `make test`\n- Acceptance: happy path, unauthorized access, invalid UUID, and malformed-response cases pass; reviewer `APPROVE`",
      ]),
    },
  },
  {
    id: "tests",
    zh: {
      label: "补单测/E2E",
      sections: makeSections(ZH_HEADINGS, [
        "- 固定工作区目录：`<worktree-path>`\n- 目标分支：`<branch-name>`（基线 commit：`<sha>`）\n- 严禁为了通过测试而修改生产契约或弱化断言；禁止提交运行时注入目录",
        "- `<path/to/unit-or-component.test.ts(x)>`（新增/修改）：`<单测或组件测试>`\n- `<e2e/spec-name.spec.ts>`（如为 E2E）：`<端到端验收场景>`",
        "1. 覆盖矩阵：`<核心成功路径、边界条件、错误回退与已命名回归点>`\n2. 分层归属：`<纯逻辑放 core/helper，交互放 views，DB/HTTP 放 server，E2E 放 e2e/>`\n3. 隔离与稳定性：`<mock 边界、fixture 清理、无跨用例状态泄漏>`",
        "- 不修改被测生产代码（除非发现确凿缺陷并明确上报）\n- 不在默认测试中调用用户本机真实 agent CLI",
        "- 纯 DOM 无关 `.test.ts` 顶部加 `// @vitest-environment node`\n- E2E 数据构造/清理使用 `TestApiClient`；所有测试前台同步运行至退出",
        "- `focused_test_cmd`: `<定向 vitest / go test / playwright 命令>`\n- `full_test_cmd`: `<受影响测试集 + lint + typecheck>`\n- 验收标准：新增用例稳定通过且断言真实行为（非仅文案快照），评审 `APPROVE`",
      ]),
    },
    en: {
      label: "Tests & E2E",
      sections: makeSections(EN_HEADINGS, [
        "- Fixed workspace directory: `<worktree-path>`\n- Target branch: `<branch-name>` (baseline commit: `<sha>`)\n- Do not alter production contracts or weaken assertions just to make tests pass; do not commit runtime-injected directories",
        "- `<path/to/unit-or-component.test.ts(x)>` (create/modify): `<unit or component tests>`\n- `<e2e/spec-name.spec.ts>` (if E2E): `<end-to-end verification scenario>`",
        "1. Coverage matrix: `<happy path, edge cases, error fallbacks, and named regressions>`\n2. Layer placement: `<pure logic in core/helper, UI interaction in views, DB/HTTP in server, flows in e2e/>`\n3. Isolation & determinism: `<mock boundaries, fixture cleanup, no cross-test leakage>`",
        "- Do not edit production code unless a confirmed bug is surfaced and reported\n- Do not execute user-installed agent CLIs in default test suites",
        "- Add `// @vitest-environment node` at the top of DOM-free `.test.ts` files\n- Use `TestApiClient` for E2E setup/teardown; run all tests synchronously in the foreground until exit",
        "- `focused_test_cmd`: `<targeted vitest / go test / playwright command>`\n- `full_test_cmd`: `<affected suite + lint + typecheck>`\n- Acceptance: new tests pass deterministically and assert real behavior; reviewer `APPROVE`",
      ]),
    },
  },
  {
    id: "refactor",
    zh: {
      label: "架构重构",
      sections: makeSections(ZH_HEADINGS, [
        "- 固定工作区目录：`<worktree-path>`\n- 目标分支：`<branch-name>`（基线 commit：`<sha>`）\n- 严禁改变外部可观测行为或引入兼容 shim；禁止提交运行时注入目录",
        "- `<path/to/source-module>`（重构/拆解）：`<待收敛职责与调用点>`\n- `<path/to/target-module>`（新增/调整）：`<目标边界与导出接口>`\n- `<path/to/existing-tests>`（同步更新导入或补充契约测试）",
        "1. 重构目标：`<要消除的耦合、重复或边界越界>`\n2. 目标结构：`<模块职责、依赖方向与导出签名>`\n3. 行为等价性：`<需保持不变的公共接口、状态流与错误处理>`",
        "- 不混入新功能需求或非本次重构范围的顺手改动\n- 不保留无调用的兼容包装、双写路径或遗留适配层",
        "- 严格遵守仓库包边界（`views -> core + ui`，`core` 与 `ui` 相互独立）\n- 所有测试、ESLint、typecheck 命令必须前台同步运行至退出",
        "- `focused_test_cmd`: `<受影响模块的定向测试命令>`\n- `full_test_cmd`: `<全量相关包测试 + lint + typecheck>`\n- 验收标准：外部行为完全等价、依赖方向合规、无死代码残留，评审 `APPROVE`",
      ]),
    },
    en: {
      label: "Refactor",
      sections: makeSections(EN_HEADINGS, [
        "- Fixed workspace directory: `<worktree-path>`\n- Target branch: `<branch-name>` (baseline commit: `<sha>`)\n- Do not change externally observable behavior or introduce compatibility shims; do not commit runtime-injected directories",
        "- `<path/to/source-module>` (refactor/split): `<responsibilities and call sites to consolidate>`\n- `<path/to/target-module>` (create/update): `<target boundary and exported surface>`\n- `<path/to/existing-tests>` (update imports or add contract coverage)",
        "1. Objective: `<coupling, duplication, or boundary violation to eliminate>`\n2. Target structure: `<module responsibilities, dependency direction, and signatures>`\n3. Behavior equivalence: `<public APIs, state flow, and error handling preserved verbatim>`",
        "- Do not mix in new features or unrelated cleanups\n- Do not leave dead wrappers, dual writes, or legacy adapters behind",
        "- Respect package boundaries (`views -> core + ui`; `core` and `ui` stay independent)\n- Run all tests, ESLint, and typecheck synchronously in the foreground until exit",
        "- `focused_test_cmd`: `<targeted test command for affected modules>`\n- `full_test_cmd`: `<affected package suites + lint + typecheck>`\n- Acceptance: identical external behavior, clean boundaries, zero dead code, reviewer `APPROVE`",
      ]),
    },
  },
];

const TEMPLATE_BY_ID = new Map<RelayBriefTemplateId, RelayBriefTemplate>(
  RELAY_BRIEF_TEMPLATES.map((template) => [template.id, template]),
);

export function getRelayBriefTemplate(
  id: RelayBriefTemplateId,
  locale?: string,
): ResolvedRelayBriefTemplate {
  const template = TEMPLATE_BY_ID.get(id);
  if (!template) {
    throw new Error(`Unknown relay brief template: ${id}`);
  }
  const resolvedLocale = resolveRelayBriefLocale(locale);
  const localized = template[resolvedLocale];
  return {
    id: template.id,
    locale: resolvedLocale,
    label: localized.label,
    sections: localized.sections,
    body: formatSections(localized.sections),
  };
}

export function formatRelayBriefTemplate(
  id: RelayBriefTemplateId,
  locale?: string,
): string {
  return getRelayBriefTemplate(id, locale).body;
}
