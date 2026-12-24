import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import enRuntimes from "../../locales/en/runtimes.json";
import zhHansRuntimes from "../../locales/zh-Hans/runtimes.json";
import {
  DISK_GC_COMMAND,
  DISK_USAGE_COMMAND,
  RuntimeDiskGuardCard,
  classifyDiskUsageLevel,
  formatDiskBytes,
  formatDiskPercent,
  parseRuntimeDiskMetrics,
  selectMachineDiskMetadata,
} from "./runtime-disk-guard-card";

const TEST_RESOURCES = {
  en: { runtimes: enRuntimes },
  "zh-Hans": { runtimes: zhHansRuntimes },
};

const { copyTextMock, toastErrorMock } = vi.hoisted(() => ({
  copyTextMock: vi.fn<(text: string) => Promise<boolean>>(),
  toastErrorMock: vi.fn(),
}));

vi.mock("@multica/ui/lib/clipboard", () => ({
  copyText: copyTextMock,
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: toastErrorMock,
  },
}));

const GB = 1024 ** 3;

function renderCard(
  metadata: Record<string, unknown> | null | undefined,
  locale: "en" | "zh-Hans" = "en",
) {
  return render(
    <I18nProvider locale={locale} resources={TEST_RESOURCES}>
      <RuntimeDiskGuardCard metadata={metadata} />
    </I18nProvider>,
  );
}

describe("classifyDiskUsageLevel", () => {
  it("classifies null and non-finite inputs as unknown", () => {
    expect(classifyDiskUsageLevel(null)).toBe("unknown");
    expect(classifyDiskUsageLevel(Number.NaN)).toBe("unknown");
    expect(classifyDiskUsageLevel(Number.POSITIVE_INFINITY)).toBe("unknown");
  });

  it("applies exact <70%, 70-85%, >85% thresholds", () => {
    expect(classifyDiskUsageLevel(0)).toBe("normal");
    expect(classifyDiskUsageLevel(69.9)).toBe("normal");
    expect(classifyDiskUsageLevel(70)).toBe("warning");
    expect(classifyDiskUsageLevel(85)).toBe("warning");
    expect(classifyDiskUsageLevel(85.1)).toBe("critical");
    expect(classifyDiskUsageLevel(100)).toBe("critical");
  });
});

describe("parseRuntimeDiskMetrics", () => {
  it("returns unknown metrics for missing or malformed metadata", () => {
    expect(parseRuntimeDiskMetrics(undefined).level).toBe("unknown");
    expect(parseRuntimeDiskMetrics(null).level).toBe("unknown");
    expect(parseRuntimeDiskMetrics({}).level).toBe("unknown");
    expect(
      parseRuntimeDiskMetrics({
        disk_total_bytes: "100",
        disk_used_bytes: -5,
        worktree_count: Number.NaN,
      }),
    ).toEqual({
      level: "unknown",
      usedBytes: null,
      totalBytes: null,
      availableBytes: null,
      usedPercent: null,
      worktreeUsedBytes: null,
      worktreeCount: null,
    });
    expect(
      parseRuntimeDiskMetrics({
        disk_total_bytes: 0,
        disk_used_bytes: 50,
      }).level,
    ).toBe("unknown");
  });

  it("derives availableBytes from total and used bytes", () => {
    const metrics = parseRuntimeDiskMetrics({
      disk_total_bytes: 100 * GB,
      disk_used_bytes: 40 * GB,
      worktree_used_bytes: 12 * GB,
      worktree_count: 3.9,
    });
    expect(metrics.level).toBe("normal");
    expect(metrics.usedPercent).toBeCloseTo(40);
    expect(metrics.availableBytes).toBe(60 * GB);
    expect(metrics.worktreeUsedBytes).toBe(12 * GB);
    expect(metrics.worktreeCount).toBe(3);
  });

  it("derives usedBytes from total and available bytes", () => {
    const metrics = parseRuntimeDiskMetrics({
      disk_total_bytes: 200 * GB,
      disk_available_bytes: 20 * GB,
    });
    expect(metrics.level).toBe("critical");
    expect(metrics.usedBytes).toBe(180 * GB);
    expect(metrics.usedPercent).toBeCloseTo(90);
  });

  it("clamps usedPercent to 100 when used exceeds total", () => {
    const metrics = parseRuntimeDiskMetrics({
      disk_total_bytes: 100,
      disk_used_bytes: 150,
    });
    expect(metrics.usedPercent).toBe(100);
    expect(metrics.availableBytes).toBe(0);
    expect(metrics.level).toBe("critical");
  });
});

describe("selectMachineDiskMetadata", () => {
  it("prefers a runtime with full disk metrics, then worktree metrics, then first", () => {
    expect(selectMachineDiskMetadata([])).toEqual({});
    expect(
      selectMachineDiskMetadata([
        { metadata: { cli_version: "1.0.0" } },
        { metadata: { worktree_count: 2 } },
        { metadata: { disk_total_bytes: 100 * GB, disk_used_bytes: 50 * GB } },
      ]),
    ).toEqual({ disk_total_bytes: 100 * GB, disk_used_bytes: 50 * GB });
    expect(
      selectMachineDiskMetadata([
        { metadata: { cli_version: "1.0.0" } },
        { metadata: { worktree_count: 2 } },
      ]),
    ).toEqual({ worktree_count: 2 });
  });
});

describe("formatDiskPercent", () => {
  it("never rounds across the 70% or 85% threshold boundaries", () => {
    expect(formatDiskPercent(55)).toBe(55);
    expect(formatDiskPercent(69.4)).toBe(69);
    expect(formatDiskPercent(69.6)).toBe(69.6);
    expect(formatDiskPercent(69.99)).toBe(69.9);
    expect(formatDiskPercent(70)).toBe(70);
    expect(formatDiskPercent(85)).toBe(85);
    expect(formatDiskPercent(85.01)).toBe(85.1);
    expect(formatDiskPercent(85.4)).toBe(85.4);
    expect(formatDiskPercent(85.6)).toBe(86);
    expect(formatDiskPercent(100)).toBe(100);
  });
});

describe("formatDiskBytes", () => {
  it("formats zero, bytes, KB, MB, GB and TB cleanly", () => {
    expect(formatDiskBytes(-10)).toBe("0 B");
    expect(formatDiskBytes(0)).toBe("0 B");
    expect(formatDiskBytes(512)).toBe("512 B");
    expect(formatDiskBytes(2 * 1024)).toBe("2.0 KB");
    expect(formatDiskBytes(15 * 1024 ** 2)).toBe("15.0 MB");
    expect(formatDiskBytes(120 * GB)).toBe("120 GB");
    expect(formatDiskBytes(2.5 * 1024 ** 4)).toBe("2.5 TB");
  });
});

describe("RuntimeDiskGuardCard", () => {
  beforeEach(() => {
    copyTextMock.mockReset();
    copyTextMock.mockResolvedValue(true);
    toastErrorMock.mockReset();
  });

  it("gracefully degrades for legacy daemons without disk metadata", () => {
    renderCard({ cli_version: "0.3.17" });

    expect(screen.getByText("Storage health")).toBeInTheDocument();
    expect(screen.getByText("Not reported")).toBeInTheDocument();
    expect(screen.queryByRole("meter")).not.toBeInTheDocument();
    expect(
      screen.getByText(/This daemon has not reported disk bytes yet/),
    ).toBeInTheDocument();
    expect(screen.getByText(DISK_USAGE_COMMAND)).toBeInTheDocument();
    expect(screen.getByText(DISK_GC_COMMAND)).toBeInTheDocument();
    expect(
      screen.getByText(/Active running worktrees are preserved/),
    ).toBeInTheDocument();
  });

  it("shows worktree stats even when total disk bytes are unreported", () => {
    renderCard({ worktree_used_bytes: 8 * GB, worktree_count: 1 });

    expect(screen.getByText("Not reported")).toBeInTheDocument();
    expect(screen.queryByRole("meter")).not.toBeInTheDocument();
    expect(screen.getByText("Worktree usage: 8.0 GB")).toBeInTheDocument();
    expect(screen.getByText("1 worktree directory")).toBeInTheDocument();
  });

  it("renders normal state (<70%) with success meter and free space", () => {
    renderCard({
      disk_total_bytes: 100 * GB,
      disk_used_bytes: 55 * GB,
      worktree_used_bytes: 6 * GB,
      worktree_count: 4,
    });

    expect(screen.getByText("Healthy")).toBeInTheDocument();
    const meter = screen.getByRole("meter", { name: "Daemon disk usage" });
    expect(meter).toHaveAttribute("aria-valuenow", "55");
    expect(meter.firstElementChild).toHaveClass("bg-success");
    expect(screen.getByText("55% used · 55.0 GB / 100 GB")).toBeInTheDocument();
    expect(screen.getByText("45.0 GB free")).toBeInTheDocument();
    expect(screen.getByText("Below 70% threshold. Disk space is sufficient.")).toBeInTheDocument();
    expect(screen.getByText("Worktree usage: 6.0 GB")).toBeInTheDocument();
    expect(screen.getByText("4 worktree directories")).toBeInTheDocument();
  });

  it("keeps displayed percentages consistent with threshold badge and advice at 69.6% and 85.4%", () => {
    const { rerender } = renderCard({
      disk_total_bytes: 1000 * GB,
      disk_used_bytes: 696 * GB,
    });

    expect(screen.getByText("Healthy")).toBeInTheDocument();
    expect(screen.getByRole("meter")).toHaveAttribute("aria-valuenow", "69.6");
    expect(screen.getByText("69.6% used · 696 GB / 1000 GB")).toBeInTheDocument();
    expect(screen.getByText("Below 70% threshold. Disk space is sufficient.")).toBeInTheDocument();

    rerender(
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <RuntimeDiskGuardCard
          metadata={{
            disk_total_bytes: 1000 * GB,
            disk_used_bytes: 854 * GB,
          }}
        />
      </I18nProvider>,
    );

    expect(screen.getByText("Critical")).toBeInTheDocument();
    expect(screen.getByRole("meter")).toHaveAttribute("aria-valuenow", "85.4");
    expect(screen.getByText("85.4% used · 854 GB / 1000 GB")).toBeInTheDocument();
    expect(screen.getByText(/Usage exceeds 85%/)).toBeInTheDocument();
  });

  it("renders warning state at 70% and 85% boundaries", () => {
    const { rerender } = renderCard({
      disk_total_bytes: 100 * GB,
      disk_used_bytes: 70 * GB,
    });

    expect(screen.getByText("Warning")).toBeInTheDocument();
    expect(screen.getByRole("meter").firstElementChild).toHaveClass("bg-warning");
    expect(screen.getByText(/between 70% and 85%/)).toBeInTheDocument();

    rerender(
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <RuntimeDiskGuardCard
          metadata={{
            disk_total_bytes: 100 * GB,
            disk_used_bytes: 85 * GB,
          }}
        />
      </I18nProvider>,
    );

    expect(screen.getByText("Warning")).toBeInTheDocument();
    expect(screen.getByRole("meter")).toHaveAttribute("aria-valuenow", "85");
  });

  it("renders critical state (>85%) with destructive meter and warning advice", () => {
    renderCard({
      disk_total_bytes: 100 * GB,
      disk_used_bytes: 92 * GB,
    });

    expect(screen.getByText("Critical")).toBeInTheDocument();
    const meter = screen.getByRole("meter", { name: "Daemon disk usage" });
    expect(meter).toHaveAttribute("aria-valuenow", "92");
    expect(meter.firstElementChild).toHaveClass("bg-destructive");
    expect(screen.getByText(/Usage exceeds 85%/)).toBeInTheDocument();
  });

  it("copies inspect and GC commands and reports copied state", async () => {
    renderCard({});

    fireEvent.click(
      screen.getByRole("button", { name: "Copy disk usage command" }),
    );
    await waitFor(() =>
      expect(copyTextMock).toHaveBeenCalledWith(DISK_USAGE_COMMAND),
    );
    expect(
      await screen.findByRole("button", { name: "Copied" }),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Copy cleanup command" }),
    );
    await waitFor(() =>
      expect(copyTextMock).toHaveBeenCalledWith(DISK_GC_COMMAND),
    );
  });

  it("shows an error toast when copying fails", async () => {
    copyTextMock.mockResolvedValue(false);
    renderCard({});

    fireEvent.click(
      screen.getByRole("button", { name: "Copy cleanup command" }),
    );
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("Failed to copy command"),
    );
    expect(
      screen.queryByRole("button", { name: "Copied" }),
    ).not.toBeInTheDocument();
  });

  it("renders localized zh-Hans copy cleanly", () => {
    renderCard(
      {
        disk_total_bytes: 100 * GB,
        disk_used_bytes: 90 * GB,
      },
      "zh-Hans",
    );

    expect(screen.getByText("空间健康度")).toBeInTheDocument();
    expect(screen.getByText("高危")).toBeInTheDocument();
    expect(
      screen.getByText("保留活跃运行中的 worktree，仅清理已结束或过期目录。"),
    ).toBeInTheDocument();
  });
});
