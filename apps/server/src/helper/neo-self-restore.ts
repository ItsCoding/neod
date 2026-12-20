import { readFile } from "node:fs/promises";
import { NeoError } from "@neo/shared";
import {
	DEFAULT_RESTORED_ROOT,
	DEFAULT_STAGING_ROOT,
} from "../backups/neo-self/paths.js";
import { preflightSwap, SwapRefused } from "../backups/neo-self/swap.js";
import { lookupUser } from "../backups/neo-self/system.js";
import { FIXED, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";

// `neo.self.restore { stagingId }` (milestone B2), the root side of a restore of neo in place. The operation takes one validated
// name and nothing else. It re-checks, as root and at the time of the call, that the staged restore is what neo's restore job
// leaves (`<staging>/neo-self/<id>`: real folders, none a link, all owned by neo and not writable by others, with a database and
// a vault key in it), and starts the transient unit `neo-self-restore` with one fixed command. The unit runs outside this helper's
// sandbox and outside neo.service (it stops neo): it makes the swap (backups/neo-self/swap.ts), checks neo's health once and
// writes the result for the next neo. The helper never moves a file itself and never takes a path or a command from the caller.

const UNIT = "neo-self-restore";

export interface NeoSelfRestoreDeps {
	/** Where neo's restore job stages (`NEO_STAGING_DIR`'s default; the helper has no neo.env). */
	stagingRoot: string;
	/** Where the replaced data is kept (`NEO_RESTORED_DIR`'s default). */
	restoredRoot: string;
	passwd: string;
	neoUser: string;
	systemdRun: string;
	systemctl: string;
	node: string;
	script: string;
	envFile: string;
	run: RunChild;
}

export const defaultNeoSelfRestoreDeps = (): NeoSelfRestoreDeps => ({
	stagingRoot: DEFAULT_STAGING_ROOT,
	restoredRoot: DEFAULT_RESTORED_ROOT,
	passwd: FIXED.passwd,
	neoUser: "neo",
	systemdRun: FIXED.systemdRun,
	systemctl: FIXED.systemctl,
	node: "/opt/neo/node/bin/node",
	script: "/opt/neo/current/app/dist/backups/neo-self/swap-main.js",
	envFile: "/etc/neo/neo.env",
	run: runChild,
});

export function createNeoSelfRestoreModule(
	deps: NeoSelfRestoreDeps,
): OpsModule {
	let busy = false;

	const active = async (unit: string): Promise<boolean> => {
		const out = await deps.run({
			file: deps.systemctl,
			args: ["--no-pager", "--no-ask-password", "is-active", "--quiet", unit],
			timeoutMs: 15_000,
			maxOutputBytes: 1024,
			label: "systemctl",
		});
		return out.code === 0;
	};

	async function restore({ stagingId }: { stagingId: string }) {
		if (busy)
			throw new NeoError("CONFLICT", "A restore of neod is being started");
		busy = true;
		try {
			const neo = lookupUser(await readFile(deps.passwd, "utf8"), deps.neoUser);
			if (!neo) throw new NeoError("UNAVAILABLE", "The neo user was not found");
			try {
				// the same read-only checks the unit makes before it stops neo: a refusal comes back to the neo that asked, which still
				// runs, as an error of this call (the restore job starts the stacks again), not as a result file that nobody may read
				await preflightSwap(stagingId, {
					paths: {
						stagingRoot: deps.stagingRoot,
						restoredRoot: deps.restoredRoot,
					},
					neoUid: neo.uid,
					rootUid: 0,
				});
			} catch (error) {
				if (error instanceof SwapRefused)
					throw new NeoError("INVALID", error.message);
				throw error;
			}
			if (
				(await active(`${UNIT}.service`)) ||
				(await active("neo-update.service"))
			)
				throw new NeoError(
					"CONFLICT",
					"An update or a restore of neod is already running",
				);
			const out = await deps.run({
				file: deps.systemdRun,
				args: [
					"--no-ask-password",
					"--quiet",
					`--unit=${UNIT}`,
					"--description=restore of neod from a backup",
					"--collect",
					"--no-block",
					`--property=EnvironmentFile=-${deps.envFile}`,
					"--",
					deps.node,
					deps.script,
					stagingId,
				],
				timeoutMs: 20_000,
				maxOutputBytes: 4096,
				label: "systemd-run",
			});
			if (out.code !== 0)
				throw new NeoError("UNAVAILABLE", "The restore could not be started");
			return { started: true as const };
		} finally {
			busy = false;
		}
	}

	return {
		ops: { "neo.self.restore": restore } satisfies Partial<Handlers>,
		unitNames: [],
	};
}
