import { Link } from "react-router-dom";
import { useSingleLettersOn } from "@/lib/default-layout-settings";

/** In a list of shortcuts: says why most of them do nothing. */
export default function SingleLettersOff({
  onNavigate,
}: {
  onNavigate?: () => void;
}) {
  if (useSingleLettersOn()) return null;
  return (
    <p className="text-[13px] text-text-secondary">
      Single-letter shortcuts are off.{" "}
      <Link
        to="/settings#keyboard"
        onClick={onNavigate}
        className="font-medium text-text-primary underline underline-offset-2"
      >
        Change in Settings
      </Link>
    </p>
  );
}
