import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WSStatus } from "@multica/core/realtime";
import { RelayWSStatusIndicator } from "./relay-overview-dialog";

const mocks = vi.hoisted(() => ({
  locale: "en",
  ws: null as { reconnect?: () => void } | null,
  status: null as WSStatus | null,
}));

vi.mock("@multica/core/realtime", () => ({
  useOptionalWS: () => mocks.ws,
  useOptionalWSStatus: () => mocks.status,
}));

vi.mock("../../i18n", () => ({
  useT: () => ({
    i18n: { language: mocks.locale },
    t: () => "",
  }),
}));

describe("RelayWSStatusIndicator", () => {
  beforeEach(() => {
    mocks.locale = "en";
    mocks.ws = null;
    mocks.status = null;
  });

  it("renders nothing when outside WSProvider or when connected", () => {
    const { rerender, container } = render(<RelayWSStatusIndicator />);
    expect(container).toBeEmptyDOMElement();

    mocks.ws = { reconnect: vi.fn() };
    mocks.status = "connected";
    rerender(<RelayWSStatusIndicator />);
    expect(container).toBeEmptyDOMElement();
  });

  it.each<[WSStatus, string]>([
    ["reconnecting", "Reconnecting"],
    ["connecting", "Connecting"],
    ["offline", "Realtime disconnected"],
  ])("shows status badge and triggers reconnect() when %s", (status, label) => {
    const reconnect = vi.fn();
    mocks.ws = { reconnect };
    mocks.status = status;

    render(<RelayWSStatusIndicator />);

    const indicator = screen.getByTestId("relay-ws-status-indicator");
    expect(indicator).toHaveAttribute("data-ws-status", status);
    expect(indicator).toHaveTextContent(label);

    const btn = screen.getByTestId("relay-ws-reconnect-btn");
    expect(btn).toHaveTextContent("Reconnect now");
    fireEvent.click(btn);
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it("disables Reconnect now when reconnect is undefined", () => {
    mocks.ws = {};
    mocks.status = "offline";

    render(<RelayWSStatusIndicator />);

    const indicator = screen.getByTestId("relay-ws-status-indicator");
    expect(indicator).toHaveAttribute("data-ws-status", "offline");
    const btn = screen.getByTestId("relay-ws-reconnect-btn");
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
  });

  it("renders localized Chinese labels when locale is zh-Hans", () => {
    mocks.locale = "zh-Hans";
    mocks.ws = { reconnect: vi.fn() };
    mocks.status = "offline";

    render(<RelayWSStatusIndicator />);

    expect(screen.getByTestId("relay-ws-status-indicator")).toHaveTextContent(
      "实时同步已断开",
    );
    expect(screen.getByTestId("relay-ws-reconnect-btn")).toHaveTextContent(
      "立即重连",
    );
  });
});
