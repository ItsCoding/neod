import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RELEASE_VERSION_SHAPE } from "@neo/shared/release-version";

// The version of the release a process was started from, with next to nothing behind it: the agent reads it before every
// session, and `ReleaseVersion` of @neo/shared/neo-update would bring most of @neo/shared with it.

/** `<release>/app/dist/updates/running-version.js` -> `<release>`; tests pass their own folder. */
export function releaseRootOfModule(): string {
	return fileURLToPath(new URL("../../../", import.meta.url));
}

/** `VERSION` of the release in `root`; `fallback` when the folder is not a release (a source checkout). */
export function readVersionFile(root: string, fallback: string): string {
	try {
		const text = readFileSync(join(root, "VERSION"), "utf8").trim();
		if (RELEASE_VERSION_SHAPE.test(text)) return text;
	} catch {
		// a source checkout has no VERSION file
	}
	return fallback;
}
