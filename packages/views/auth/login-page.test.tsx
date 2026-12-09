import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement, ReactNode } from "react";
import { I18nProvider } from "@multica/core/i18n/react";
import enCommon from "../locales/en/common.json";
import enAuth from "../locales/en/auth.json";
import enSettings from "../locales/en/settings.json";

const TEST_RESOURCES = {
  en: { common: enCommon, auth: enAuth, settings: enSettings },
};

function I18nWrapper({ children }: { children: ReactNode }) {
  return (
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      {children}
    </I18nProvider>
  );
}

function renderWithI18n(ui: ReactElement) {
  return render(ui, { wrapper: I18nWrapper });
}

const mockPasswordLogin = vi.hoisted(() => vi.fn());
const mockRegister = vi.hoisted(() => vi.fn());
const mockApiListWorkspaces = vi.hoisted(() => vi.fn());
const mockApiPasswordLogin = vi.hoisted(() => vi.fn());
const mockApiSetToken = vi.hoisted(() => vi.fn());
const mockApiGetMe = vi.hoisted(() => vi.fn());
const mockApiIssueCliToken = vi.hoisted(() => vi.fn());
const mockSetQueryData = vi.hoisted(() => vi.fn());
const mockAuthState = vi.hoisted(() => ({ expired: false, accessNotAllowed: false }));
const mockConfigState = vi.hoisted(() => ({ allowSignup: true, needsSetup: false }));

vi.mock("@tanstack/react-query", async () => {
  const actual = await vi.importActual<typeof import("@tanstack/react-query")>(
    "@tanstack/react-query",
  );
  return { ...actual, useQueryClient: () => ({ setQueryData: mockSetQueryData }) };
});

vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign(
    (selector?: (s: unknown) => unknown) => {
      const state = {
        passwordLogin: mockPasswordLogin,
        register: mockRegister,
        expired: mockAuthState.expired,
        accessNotAllowed: mockAuthState.accessNotAllowed,
      };
      return selector ? selector(state) : state;
    },
    {
      getState: () => ({
        passwordLogin: mockPasswordLogin,
        register: mockRegister,
      }),
    },
  ),
}));

vi.mock("@multica/core/config", () => ({
  useConfigStore: (selector?: (s: unknown) => unknown) =>
    selector ? selector(mockConfigState) : mockConfigState,
}));

vi.mock("@multica/core/api", () => ({
  api: {
    listWorkspaces: mockApiListWorkspaces,
    passwordLogin: mockApiPasswordLogin,
    setToken: mockApiSetToken,
    getMe: mockApiGetMe,
    issueCliToken: mockApiIssueCliToken,
  },
}));

vi.mock("@multica/core/types", () => ({}));

import { LoginPage, validateCliCallback } from "./login-page";

describe("LoginPage", () => {
  const onSuccess = vi.fn();
  const onTokenObtained = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthState.expired = false;
    mockAuthState.accessNotAllowed = false;
    mockConfigState.allowSignup = true;
    mockConfigState.needsSetup = false;
    mockApiListWorkspaces.mockResolvedValue([]);
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders only username and password inputs with login and register buttons", () => {
    renderWithI18n(<LoginPage onSuccess={onSuccess} />);

    expect(screen.getByLabelText("Username")).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Register" })).toBeDisabled();
    expect(screen.queryByText(/google/i)).not.toBeInTheDocument();
  });

  it("hides register button when allowSignup is false and needsSetup is false", () => {
    mockConfigState.allowSignup = false;
    mockConfigState.needsSetup = false;

    renderWithI18n(<LoginPage onSuccess={onSuccess} />);

    expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Register" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Register admin" })).not.toBeInTheDocument();
  });

  it("shows register admin button when needsSetup is true even if allowSignup is false", () => {
    mockConfigState.allowSignup = false;
    mockConfigState.needsSetup = true;

    renderWithI18n(<LoginPage onSuccess={onSuccess} />);

    expect(screen.getByRole("button", { name: "Register admin" })).toBeInTheDocument();
  });

  it("submits username and password login and calls onSuccess", async () => {
    const user = userEvent.setup();
    mockPasswordLogin.mockResolvedValueOnce({ id: "u1", name: "alice", email: "alice@local" });

    renderWithI18n(
      <LoginPage onSuccess={onSuccess} onTokenObtained={onTokenObtained} />,
    );

    await user.type(screen.getByLabelText("Username"), "alice");
    await user.type(screen.getByLabelText("Password"), "secret123");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => {
      expect(mockPasswordLogin).toHaveBeenCalledWith("alice", "secret123");
      expect(onTokenObtained).toHaveBeenCalled();
      expect(onSuccess).toHaveBeenCalled();
    });
  });

  it("shows pending approval notice when registration returns pending", async () => {
    const user = userEvent.setup();
    mockRegister.mockResolvedValueOnce({
      status: "pending",
      user: { id: "u2", name: "bob", email: "bob@local" },
      message: "registration submitted, waiting for admin approval",
    });

    renderWithI18n(<LoginPage onSuccess={onSuccess} />);

    await user.type(screen.getByLabelText("Username"), "bob");
    await user.type(screen.getByLabelText("Password"), "secret123");
    await user.click(screen.getByRole("button", { name: "Register" }));

    await waitFor(() => {
      expect(mockRegister).toHaveBeenCalledWith("bob", "secret123");
      expect(screen.getByText("registration submitted, waiting for admin approval")).toBeInTheDocument();
    });
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("logs in immediately when first-admin registration returns active", async () => {
    const user = userEvent.setup();
    mockConfigState.needsSetup = true;
    mockRegister.mockResolvedValueOnce({
      status: "active",
      token: "jwt-admin",
      user: { id: "u1", name: "admin", email: "admin@local", is_admin: true },
    });

    renderWithI18n(
      <LoginPage onSuccess={onSuccess} onTokenObtained={onTokenObtained} />,
    );

    await user.type(screen.getByLabelText("Username"), "admin");
    await user.type(screen.getByLabelText("Password"), "secret123");
    await user.click(screen.getByRole("button", { name: "Register admin" }));

    await waitFor(() => {
      expect(onTokenObtained).toHaveBeenCalled();
      expect(onSuccess).toHaveBeenCalled();
    });
  });

  it("validates loopback CLI callbacks", () => {
    expect(validateCliCallback("http://127.0.0.1:9999/callback")).toBe(true);
    expect(validateCliCallback("https://evil.example.com/callback")).toBe(false);
  });
});
