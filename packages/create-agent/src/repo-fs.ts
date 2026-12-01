// The real repository on disk, read-only, as checks.ts and plan.ts see it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Repo } from "./checks.js";

export function fsRepo(root: string): Repo {
  return {
    root,
    read: (p) => {
      try {
        return statSync(join(root, p)).isFile() ? readFileSync(join(root, p), "utf8") : undefined;
      } catch {
        return undefined; // missing
      }
    },
    list: (d) => {
      try {
        return readdirSync(join(root, d));
      } catch {
        return []; // missing, or a file rather than a folder
      }
    },
  };
}
