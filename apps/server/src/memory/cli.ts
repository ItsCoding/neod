import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The `neod` command as this neod hands it to the owner's computers: the four files the release built from `apps/cli`, each
// with its checksum. Where one of them is missing (a source tree nobody built it in), no command is offered at all.

export const CLI_PATH = "/memory/cli";
export const CLI_NAMES = [
	"neod-linux-amd64",
	"neod-linux-arm64",
	"neod-darwin-amd64",
	"neod-darwin-arm64",
] as const;
export type CliName = (typeof CLI_NAMES)[number];

export interface CliFiles {
	sums: Record<CliName, string>;
	read(name: string): Buffer | undefined;
}

/** `apps/cli/dist` of a source tree, `cli/dist` beside `app/` of a release: the same way up from this file. */
export const cliDir = (moduleUrl: string = import.meta.url): string =>
	fileURLToPath(new URL("../../../cli/dist", moduleUrl));

/**
 * Looked at once, when neod starts: what is offered in neod and what is handed out are then the same. The files are not
 * kept; each download reads its own.
 */
export function readCli(dir: string = cliDir()): CliFiles | undefined {
	const sums = {} as Record<CliName, string>;
	for (const name of CLI_NAMES) {
		try {
			sums[name] = createHash("sha256")
				.update(readFileSync(join(dir, name)))
				.digest("hex");
		} catch {
			return undefined;
		}
	}
	return {
		sums,
		read: (name) => {
			if (!Object.hasOwn(sums, name)) return undefined;
			try {
				return readFileSync(join(dir, name));
			} catch {
				return undefined;
			}
		},
	};
}
