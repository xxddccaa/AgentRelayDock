"use client";

import { useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
} from "@multica/ui/components/ui/card";
import { Alert, AlertDescription } from "@multica/ui/components/ui/alert";
import { Input } from "@multica/ui/components/ui/input";
import { Button } from "@multica/ui/components/ui/button";
import { Label } from "@multica/ui/components/ui/label";
import { useAuthStore } from "@multica/core/auth";
import { useConfigStore } from "@multica/core/config";
import { workspaceKeys } from "@multica/core/workspace/queries";
import { api } from "@multica/core/api";
import type { User } from "@multica/core/types";
import { useT } from "../i18n";
import {
  validateCliCallback,
  formatCliCallbackHost,
  redirectToCliCallback,
} from "./cli-callback";
import { CliAuthorizeCard } from "./cli-authorize-card";
import type { GoogleOAuthStateMetadata } from "./google-oauth-state";

export { validateCliCallback, formatCliCallbackHost, redirectToCliCallback };

interface GoogleAuthConfig {
  clientId: string;
  redirectUri: string;
  statePayload?: GoogleOAuthStateMetadata;
}

interface CliCallbackConfig {
  url: string;
  state: string;
}

interface LoginPageProps {
  logo?: ReactNode;
  onSuccess: () => void;
  google?: GoogleAuthConfig;
  cliCallback?: CliCallbackConfig;
  onTokenObtained?: () => void;
  onGoogleLogin?: () => void;
  extra?: ReactNode;
}

export function LoginPage({
  logo,
  onSuccess,
  cliCallback,
  onTokenObtained,
  extra,
}: LoginPageProps) {
  const { t } = useT("auth");
  const qc = useQueryClient();
  const [step, setStep] = useState<"credentials" | "cli_confirm">("credentials");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);
  const [existingUser, setExistingUser] = useState<User | null>(null);

  const authSourceRef = useRef<"cookie" | "localStorage" | "verified">("cookie");
  const pendingCliTokenRef = useRef<string | null>(null);

  const sessionExpired = useAuthStore((state) => state.expired);
  const accessNotAllowed = useAuthStore((state) => state.accessNotAllowed);
  const allowSignup = useConfigStore((state) => state.allowSignup);
  const needsSetup = useConfigStore((state) => state.needsSetup);
  const showRegister = allowSignup || needsSetup;

  useEffect(() => {
    if (!cliCallback) return;

    const storedToken = localStorage.getItem("multica_token");
    api.setToken(null);

    api
      .getMe()
      .then((user) => {
        authSourceRef.current = "cookie";
        setExistingUser(user);
        setStep("cli_confirm");
      })
      .catch(() => {
        if (!storedToken) return;

        localStorage.setItem("multica_token", storedToken);
        api.setToken(storedToken);
        api
          .getMe()
          .then((user) => {
            authSourceRef.current = "localStorage";
            setExistingUser(user);
            setStep("cli_confirm");
          })
          .catch(() => {
            api.setToken(null);
            localStorage.removeItem("multica_token");
          });
      });
  }, [cliCallback]);

  const completeAuthSession = useCallback(
    async (user: User, token?: string) => {
      if (cliCallback && token) {
        localStorage.setItem("multica_token", token);
        api.setToken(token);
        onTokenObtained?.();
        pendingCliTokenRef.current = token;
        authSourceRef.current = "verified";
        setExistingUser(user);
        setStep("cli_confirm");
        setLoading(false);
        return;
      }

      const wsList = await api.listWorkspaces();
      qc.setQueryData(workspaceKeys.list(), wsList);
      onTokenObtained?.();
      onSuccess();
    },
    [cliCallback, onSuccess, onTokenObtained, qc],
  );

  const handleLogin = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      const trimmed = username.trim();
      if (!trimmed || !password) {
        setError(t(($) => $.local.credentials_required));
        return;
      }
      setLoading(true);
      setError("");
      setNotice("");
      try {
        if (cliCallback) {
          const { token, user } = await api.passwordLogin(trimmed, password);
          await completeAuthSession(user, token);
          return;
        }
        const user = await useAuthStore.getState().passwordLogin(trimmed, password);
        await completeAuthSession(user);
      } catch (err) {
        setError(err instanceof Error ? err.message : t(($) => $.local.login_failed));
        setLoading(false);
      }
    },
    [username, password, cliCallback, completeAuthSession, t],
  );

  const handleRegister = useCallback(async () => {
    const trimmed = username.trim();
    if (!trimmed || !password) {
      setError(t(($) => $.local.credentials_required));
      return;
    }
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const res = await useAuthStore.getState().register(trimmed, password);
      if (res.status === "pending") {
        setNotice(res.message || t(($) => $.local.pending_notice));
        setPassword("");
        setLoading(false);
        return;
      }
      await completeAuthSession(res.user, res.token);
    } catch (err) {
      setError(err instanceof Error ? err.message : t(($) => $.local.register_failed));
      setLoading(false);
    }
  }, [username, password, completeAuthSession, t]);

  const handleCliAuthorize = async () => {
    if (!cliCallback) return;
    setLoading(true);

    try {
      let token: string;

      if (authSourceRef.current === "verified") {
        const verifiedToken = pendingCliTokenRef.current;
        if (!verifiedToken) throw new Error("token missing");
        token = verifiedToken;
      } else if (authSourceRef.current === "localStorage") {
        const stored = localStorage.getItem("multica_token");
        if (!stored) throw new Error("token missing");
        token = stored;
      } else {
        const res = await api.issueCliToken();
        token = res.token;
      }

      onTokenObtained?.();
      redirectToCliCallback(cliCallback.url, token, cliCallback.state);
    } catch {
      pendingCliTokenRef.current = null;
      setError(t(($) => $.errors.cli_auth_failed));
      setExistingUser(null);
      setStep("credentials");
      setLoading(false);
    }
  };

  if (step === "cli_confirm" && existingUser && cliCallback) {
    return (
      <CliAuthorizeCard
        logo={logo}
        email={existingUser.username || existingUser.email}
        callbackUrl={cliCallback.url}
        loading={loading}
        error={error}
        onAuthorize={handleCliAuthorize}
        secondaryLabel={t(($) => $.cli.different_account)}
        onSecondaryAction={() => {
          pendingCliTokenRef.current = null;
          setExistingUser(null);
          setError("");
          setStep("credentials");
        }}
      />
    );
  }

  return (
    <div className="flex min-h-svh items-center justify-center px-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          {logo && <div className="mx-auto mb-4">{logo}</div>}
          <CardTitle className="text-display-sm">{t(($) => $.local.title)}</CardTitle>
          <CardDescription>
            {needsSetup
              ? t(($) => $.local.setup_description)
              : t(($) => $.local.description)}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {sessionExpired && (
            <Alert>
              <AlertDescription>
                {accessNotAllowed
                  ? t(($) => $.errors.access_not_allowed)
                  : t(($) => $.errors.session_expired)}
              </AlertDescription>
            </Alert>
          )}
          {notice && (
            <Alert>
              <AlertDescription>{notice}</AlertDescription>
            </Alert>
          )}
          <form id="login-form" onSubmit={handleLogin} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="login-username">{t(($) => $.local.username)}</Label>
              <Input
                id="login-username"
                type="text"
                autoComplete="username"
                placeholder={t(($) => $.local.username_placeholder)}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoFocus
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="login-password">{t(($) => $.local.password)}</Label>
              <Input
                id="login-password"
                type="password"
                autoComplete="current-password"
                placeholder={t(($) => $.local.password_placeholder)}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            {error && (
              <p className="text-body text-destructive">{error}</p>
            )}
          </form>
        </CardContent>
        <CardFooter className="flex flex-col gap-2.5">
          <Button
            type="submit"
            form="login-form"
            className="w-full"
            size="lg"
            disabled={!username.trim() || !password || loading}
          >
            {loading ? t(($) => $.local.submitting) : t(($) => $.local.login)}
          </Button>
          {showRegister && (
            <Button
              type="button"
              variant="outline"
              className="w-full"
              size="lg"
              disabled={!username.trim() || !password || loading}
              onClick={handleRegister}
            >
              {needsSetup
                ? t(($) => $.local.register_admin)
                : t(($) => $.local.register)}
            </Button>
          )}
          {extra && <div className="w-full pt-1 text-center">{extra}</div>}
        </CardFooter>
      </Card>
    </div>
  );
}
