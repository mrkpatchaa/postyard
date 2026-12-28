import { Button } from "@/components/ui/button";
import { AuthCard } from "@/components/Wordmark";

/** The setup status could not be read (see lib/setup-status.ts). */
export default function SetupUnchecked({ onRetry }: { onRetry: () => void }) {
  return (
    <AuthCard title="Something went wrong">
      <p
        role="alert"
        className="text-[13.5px] leading-relaxed text-text-secondary"
      >
        We could not check whether setup is complete. Try again in a minute.
      </p>
      <Button
        type="button"
        variant="outline"
        className="mt-6"
        onClick={onRetry}
      >
        Try again
      </Button>
    </AuthCard>
  );
}
