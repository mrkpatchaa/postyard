import { Link } from "react-router-dom";

/** Any address the app does not know, inside the signed-in layout. */
export default function NotFoundPage() {
  return (
    <div className="flex h-full flex-1 items-center justify-center px-6 py-16">
      <div className="max-w-sm rounded-2xl border border-border bg-card p-8 text-center shadow-card">
        <h1 className="text-base font-semibold text-text-primary">
          This page does not exist.
        </h1>
        <Link
          to="/"
          className="mt-4 inline-block text-sm font-medium text-accent hover:underline"
        >
          Go to the inbox
        </Link>
      </div>
    </div>
  );
}
