/**
 * The build stamp, defined at build time in the Worker bundle only
 * (`scripts/build-stamp.mjs`). Read it through `lib/build-info.ts`.
 */
declare const __POSTYARD_BUILD__:
  | {
      version: string;
      commit: string;
      commitShort: string;
      commitTime: string | null;
      dirty: boolean;
      dirtyFiles: string[];
      dirtyCount: number;
      builtAt: string;
      migrations: string[];
    }
  | undefined;

/** Defined as true by `vite dev` only (`vite.config.ts`). */
declare const __VITE_DEV_SERVER__: boolean | undefined;
