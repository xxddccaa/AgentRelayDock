import { describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import enAutopilots from "../../locales/en/autopilots.json";
import zhAutopilots from "../../locales/zh-Hans/autopilots.json";
import { renderWithI18n } from "../../test/i18n";
import {
  AUTOPILOT_PATROL_PRESETS,
  AutopilotPatrolPresets,
  isValidCronExpression,
} from "./autopilot-patrol-presets";
import { cronFields, parseCron } from "./schedule-editor/cron-mapping";

describe("AUTOPILOT_PATROL_PRESETS data validation", () => {
  it("defines the 4 required Dock patrol presets with valid cron expressions", () => {
    expect(AUTOPILOT_PATROL_PRESETS).toHaveLength(4);
    expect(AUTOPILOT_PATROL_PRESETS.map((p) => p.cron)).toEqual([
      "0 9 * * 1-5",
      "0 3 * * *",
      "0 */4 * * *",
      "0 10 * * 1",
    ]);

    for (const preset of AUTOPILOT_PATROL_PRESETS) {
      expect(preset.readOnly).toBe(true);
      expect(isValidCronExpression(preset.cron)).toBe(true);
      const parsed = parseCron(preset.cron, "UTC");
      expect(parsed.raw).toBeNull();
      expect(cronFields(parsed)).toBe(preset.cron);
      expect(preset.prompt.toLowerCase()).toContain("git push");
    }
  });

  it("rejects invalid cron expressions", () => {
    expect(isValidCronExpression("")).toBe(false);
    expect(isValidCronExpression("0 9 * *")).toBe(false);
    expect(isValidCronExpression("0 9 * * * *")).toBe(false);
    expect(isValidCronExpression("60 9 * * *")).toBe(false);
    expect(isValidCronExpression("0 24 * * *")).toBe(false);
    expect(isValidCronExpression("0 */0 * * *")).toBe(false);
    expect(isValidCronExpression("0 9 * * 8")).toBe(false);
    expect(isValidCronExpression("0 9 * * 5-1")).toBe(false);
    expect(isValidCronExpression("TZ=UTC 0 9 * * *")).toBe(false);
    expect(isValidCronExpression(" 0 9 * * *")).toBe(false);
    expect(isValidCronExpression("not a cron")).toBe(false);
  });

  it("has complete bilingual en and zh-Hans copy with safety boundaries", () => {
    for (const preset of AUTOPILOT_PATROL_PRESETS) {
      const enItem = enAutopilots.patrol_presets.items[preset.id];
      const zhItem = zhAutopilots.patrol_presets.items[preset.id];

      expect(enItem.title.length).toBeGreaterThan(0);
      expect(enItem.summary.length).toBeGreaterThan(0);
      expect(enItem.safety_boundary.toLowerCase()).toContain("git push");

      expect(zhItem.title.length).toBeGreaterThan(0);
      expect(zhItem.summary.length).toBeGreaterThan(0);
      expect(zhItem.safety_boundary).toContain("git push");
    }
  });
});

describe("AutopilotPatrolPresets component", () => {
  it("renders all 4 patrol preset cards with cron expressions and safety notes", () => {
    renderWithI18n(<AutopilotPatrolPresets onUsePreset={vi.fn()} />);

    const list = screen.getByRole("list", {
      name: enAutopilots.patrol_presets.list_aria,
    });
    const cards = within(list).getAllByRole("listitem");
    expect(cards).toHaveLength(4);

    for (const preset of AUTOPILOT_PATROL_PRESETS) {
      expect(screen.getByText(preset.cron)).toBeVisible();
      expect(
        screen.getByText(enAutopilots.patrol_presets.items[preset.id].title),
      ).toBeVisible();
    }
    expect(screen.getAllByRole("button", { name: "Use template" })).toHaveLength(4);
  });

  it("passes the selected preset draft to onUsePreset when clicking Use template", async () => {
    const user = userEvent.setup();
    const onUsePreset = vi.fn();
    renderWithI18n(<AutopilotPatrolPresets onUsePreset={onUsePreset} />);

    const staleTitle = enAutopilots.patrol_presets.items.board_stale_b2_reminder.title;
    const staleCard = screen.getByRole("listitem", { name: staleTitle });
    await user.click(within(staleCard).getByRole("button", { name: "Use template" }));

    expect(onUsePreset).toHaveBeenCalledTimes(1);
    const draft = onUsePreset.mock.calls[0]?.[0];
    expect(draft).toMatchObject({
      id: "board_stale_b2_reminder",
      title: staleTitle,
      cron: "0 */4 * * *",
      schedule: {
        time: { kind: "every", unit: "hours", interval: 4, minute: 0, window: null },
        days: { kind: "every" },
      },
    });
    expect(draft.description).toContain(
      enAutopilots.patrol_presets.items.board_stale_b2_reminder.safety_boundary,
    );
    expect(draft.description).toContain("B2");
  });

  it("renders Chinese labels and emits Chinese draft title when locale is zh-Hans", async () => {
    const user = userEvent.setup();
    const onUsePreset = vi.fn();
    renderWithI18n(<AutopilotPatrolPresets onUsePreset={onUsePreset} />, {
      locale: "zh-Hans",
    });

    const depTitle = zhAutopilots.patrol_presets.items.daily_dependency_security.title;
    const depCard = screen.getByRole("listitem", { name: depTitle });
    expect(within(depCard).getByText("0 9 * * 1-5")).toBeVisible();
    expect(
      within(depCard).getByText(
        zhAutopilots.patrol_presets.items.daily_dependency_security.safety_boundary,
      ),
    ).toBeVisible();

    await user.click(within(depCard).getByRole("button", { name: "使用模板" }));
    expect(onUsePreset).toHaveBeenCalledTimes(1);
    expect(onUsePreset.mock.calls[0]?.[0]).toMatchObject({
      id: "daily_dependency_security",
      title: depTitle,
      cron: "0 9 * * 1-5",
    });
  });
});
