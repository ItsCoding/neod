import { existsSync } from "node:fs";
import type { StoreKind } from "./store.js";
import { VEC1_EXTENSION, vec1Store } from "./vec1.js";

/** The one place that names the search database in use (see "Another search database" in store.ts). */
export const engine: StoreKind = vec1Store();

/**
 * For tests: whether what the store needs is built here (install/release/build-vec1.sh). CI says yes in any case, so that
 * a test fails there instead of being skipped.
 */
export const engineBuilt =
	existsSync(VEC1_EXTENSION) || process.env.CI === "true";
