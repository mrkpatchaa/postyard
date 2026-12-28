import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { signOut } from "@/lib/auth-client";
import { showToast } from "@/lib/toast";

const asToast = (message: string) => showToast({ kind: "error", message });

/**
 * Signs out and opens the sign-in page. When that fails the person is still
 * signed in: the page stays, and says so.
 */
export function useSignOut(onFailure: (message: string) => void = asToast) {
  const navigate = useNavigate();
  return useCallback(async () => {
    try {
      const { error } = await signOut();
      if (!error) {
        navigate("/login");
        return;
      }
    } catch {
      // The same as an error in the answer.
    }
    onFailure("Signing out failed. Try again.");
  }, [navigate, onFailure]);
}
