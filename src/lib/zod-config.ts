import { config } from "zod";

// Zod would test for `new Function` when the first schema is made, and the
// app's Content-Security-Policy reports that as an error in the console. Its
// plain parser does the same work. The first import of src/main.tsx, before
// any schema exists.
config({ jitless: true });
