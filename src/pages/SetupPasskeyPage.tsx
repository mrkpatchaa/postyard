import { useState } from "react";
import { authClient } from "@/lib/auth-client";
import { WordmarkLarge } from "@/components/Wordmark";
import { useBranding } from "@/lib/branding";
import { useSignOut } from "@/lib/use-sign-out";

export default function SetupPasskeyPage() {
  const { brandName } = useBranding();
  const [error, setError] = useState("");
  const signOut = useSignOut(setError);
  const [loading, setLoading] = useState<"register" | "sign-out" | null>(null);

  async function handleRegister() {
    setLoading("register");
    setError("");
    try {
      const result = await authClient.passkey.addPasskey();
      if (result?.error) {
        setError(result.error.message || "Passkey registration failed");
      } else {
        window.location.href = "/";
      }
    } catch {
      setError("Passkey registration failed. Please try again.");
    } finally {
      setLoading(null);
    }
  }

  // The way to another account: /login sends a signed-in person back here.
  async function handleSignOut() {
    setLoading("sign-out");
    setError("");
    await signOut();
    setLoading(null);
  }

  return (
    <div className="flex w-full max-w-[420px] flex-col items-center gap-7">
      <WordmarkLarge />
      <div className="pt-auth-card">
        <div className="mb-6">
          <h1 className="text-[20px] font-semibold leading-tight tracking-[-0.02em] text-text-primary">
            Register a passkey
          </h1>
          <p className="mt-1.5 text-[13.5px] leading-relaxed text-text-secondary">
            For security, you must register a passkey before accessing{" "}
            {brandName}.
          </p>
        </div>
        {error && (
          <p
            className="mb-4 rounded-lg border border-destructive/25 bg-destructive-subtle px-3 py-2 text-[13px] text-destructive"
            role="alert"
          >
            {error}
          </p>
        )}
        <button
          className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-accent px-4 text-[13.5px] font-medium text-accent-foreground shadow-card transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-60"
          onClick={handleRegister}
          disabled={loading !== null}
        >
          {loading === "register" ? "Registering…" : "Register passkey"}
        </button>
        <button
          type="button"
          onClick={handleSignOut}
          disabled={loading !== null}
          className="mt-4 block w-full text-center text-[13px] text-text-secondary transition-colors hover:text-text-primary"
        >
          {loading === "sign-out" ? "Signing out…" : "Sign out"}
        </button>
      </div>
    </div>
  );
}
