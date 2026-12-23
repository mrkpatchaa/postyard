import { vi } from "vitest";

// Signed out, unless a test file mocks this itself. The real client keeps a
// timer for a second after the last component using the session is gone; when
// it fires after the file's jsdom is torn down, the whole run fails.
vi.mock("@/lib/auth-client", () => ({
  authClient: {},
  signIn: {},
  signUp: {},
  signOut: vi.fn(),
  useSession: () => ({ data: null, isPending: false, error: null }),
}));
