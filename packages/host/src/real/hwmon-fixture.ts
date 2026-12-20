import { join } from "node:path";

/** The /proc and /sys files of a small computer (copied read-only; server addresses and container ids replaced). Used as `root`. */
export const MINI_PC = join(import.meta.dirname, "fixtures", "mini-pc");
