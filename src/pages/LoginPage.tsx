import { useEffect, useRef, useState } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { Mail, Fingerprint, ArrowRight } from "lucide-react";
import { authClient, useSession } from "@/lib/auth-client";
import { fetchSetupStatus } from "@/lib/setup-status";
import { signInTarget } from "@/lib/sign-in-target";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AuthCard, AuthError } from "@/components/Wordmark";

export default function LoginPage() {
  const location = useLocation();
  const { data: session, isRefetching, error: sessionError } = useSession();
  const target = signInTarget(location.state);
  // A connected app's request, signed by the server. It is here because it
  // needs a new sign-in, so a session that is already open does not end it.
  const isOAuthRequest = new URLSearchParams(location.search).has("sig");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [setup, setSetup] = useState<
    "checking" | "required" | "done" | "unchecked" | "rechecking"
  >("checking");
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<"passkey" | "password">("passkey");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { state } = await fetchSetupStatus();
        // The setup page also says what to do about a missing migration.
        if (!cancelled) setSetup(state === "closed" ? "done" : "required");
      } catch {
        if (!cancelled) setSetup("unchecked");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  // Not while the session is read again: right after a sign-out it still shows
  // the old one. Until it is known, the form is there to use.
  if (session && !isRefetching && !sessionError && !isOAuthRequest) {
    return <Navigate to={target} replace />;
  }

  if (setup === "checking") {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <p className="animate-pulse text-sm text-chrome-dim">Loading…</p>
      </div>
    );
  }

  if (setup === "required") {
    return <Navigate to="/onboarding" replace />;
  }

  function leave(data: unknown) {
    // For a connected app the answer carries the next step, the consent screen
    // or the app itself, and the auth client is already on its way there.
    if ((data as { redirect?: boolean } | null)?.redirect) return;
    window.location.href = target;
  }

  async function handlePasskeyLogin() {
    setLoading(true);
    setError("");
    try {
      const result = await authClient.signIn.passkey();
      if (result?.error) {
        // These codes come from the browser: the prompt was closed, or there
        // was no passkey to use. Anything else is the server's answer.
        const unused = /^(AUTH_CANCELLED|ERROR_)/.test(
          (result.error as { code?: string }).code ?? "",
        );
        setError(
          unused
            ? "No passkey was used. Try again, or sign in with email."
            : result.error.message || "Passkey sign-in failed",
        );
      } else {
        leave(result.data);
      }
    } catch {
      setError("Passkey sign-in failed. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  async function handlePasswordLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError("");
    try {
      const result = await authClient.signIn.email({ email, password });
      if (result?.error) {
        setError(result.error.message || "Sign-in failed");
        passwordRef.current?.focus();
      } else {
        leave(result.data);
      }
    } catch {
      setError("Sign-in failed. Please try again.");
      passwordRef.current?.focus();
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthCard title="Sign in" subtitle="One unified timeline per customer.">
      {/* A failed check must not keep people with an account out. */}
      {(setup === "unchecked" || setup === "rechecking") && (
        <p role="status" className="mb-4 text-[13px] text-text-secondary">
          We could not check whether setup is complete.{" "}
          <button
            type="button"
            disabled={setup === "rechecking"}
            onClick={() => {
              setSetup("rechecking");
              setAttempt((n) => n + 1);
            }}
            className="font-medium text-accent hover:underline disabled:opacity-60"
          >
            {setup === "rechecking" ? "Checking…" : "Try again"}
          </button>
        </p>
      )}
      {error && <AuthError>{error}</AuthError>}

      {mode === "passkey" ? (
        <div className="space-y-2.5">
          <Button
            type="button"
            size="lg"
            onClick={handlePasskeyLogin}
            disabled={loading}
            className="w-full"
          >
            <Fingerprint strokeWidth={2.25} />
            {loading ? "Signing in…" : "Continue with passkey"}
          </Button>

          <Button
            type="button"
            size="lg"
            variant="outline"
            onClick={() => {
              setError("");
              setMode("password");
            }}
            className="w-full"
          >
            <Mail strokeWidth={2.25} />
            Sign in with email instead
          </Button>
        </div>
      ) : (
        <form onSubmit={handlePasswordLogin} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="login-email">Email</Label>
            <Input
              id="login-email"
              autoFocus
              type="email"
              placeholder="Email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="h-10"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="login-password">Password</Label>
            <Input
              id="login-password"
              ref={passwordRef}
              type="password"
              placeholder="Password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              className="h-10"
            />
          </div>
          <Button type="submit" size="lg" disabled={loading} className="w-full">
            {loading ? (
              "Signing in…"
            ) : (
              <>
                <span>Sign in</span>
                <ArrowRight strokeWidth={2.25} aria-hidden />
              </>
            )}
          </Button>
          <button
            type="button"
            onClick={() => {
              setError("");
              setMode("passkey");
            }}
            className="block w-full text-center text-[13px] text-text-secondary transition-colors hover:text-text-primary"
          >
            Sign in with passkey instead
          </button>
        </form>
      )}

      <p className="mt-6 border-t border-border pt-4 text-center text-xs text-text-tertiary">
        About this software:{" "}
        <a
          href="/terms"
          className="font-medium text-text-secondary underline-offset-2 hover:text-text-primary hover:underline"
        >
          Terms
        </a>{" "}
        ·{" "}
        <a
          href="/privacy"
          className="font-medium text-text-secondary underline-offset-2 hover:text-text-primary hover:underline"
        >
          Privacy
        </a>
      </p>
    </AuthCard>
  );
}
