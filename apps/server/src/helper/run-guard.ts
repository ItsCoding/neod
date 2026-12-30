import {
	NeoError,
	ROOT_RUN_PROPERTIES,
	ROOT_RUN_RULES,
	type RootRun,
	type RootRunScope,
	rootRunsOf,
} from "@neo/shared";
import { dpkgLockHeld } from "./dpkg-lock.js";
import { FIXED, type RunChild, runChild } from "./limits.js";

// The one look at what of root is running on this host, for everything that must not begin beside it: a restart or switch-off of
// the host, a restart of a service or of neod, an apt run, an update or a restore of neod, a hardware check, work on a disk. The
// units are fixed (`ROOT_RUN_RULES`); nothing of a request is part of the question.

const LOOK_TIMEOUT_MS = 10_000;
/** `neo-drive-*` is also the name of short looks at a drive, over in a moment. */
const SHORT_LOOK = /^neo-drive-/;
const SECOND_LOOK_MS = 3000;

export interface RunGuardDeps {
	run?: RunChild;
	systemctl?: string;
	sleep?: (ms: number) => Promise<void>;
	/** Whether dpkg is at work. By itself only asked where the real systemd is: a stand-in has no package runs. */
	dpkgBusy?: () => Promise<boolean>;
}

export interface RunGuard {
	/**
	 * Refuses (CONFLICT) while something runs that `scope` covers: `host` is what installs, restores or restarts something, `all`
	 * is that and the work on disks, on Docker's store and on the unlock environment. A systemd that does not answer is a reason
	 * to refuse too (UNAVAILABLE), never "nothing runs".
	 */
	refuse(scope: "host" | "all"): Promise<void>;
}

export function createRunGuard(deps: RunGuardDeps = {}): RunGuard {
	const run = deps.run ?? runChild;
	const dpkgBusy =
		deps.dpkgBusy ?? (run === runChild ? dpkgLockHeld : async () => false);
	const sleep =
		deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

	async function look(): Promise<RootRun[]> {
		const out = await run({
			file: deps.systemctl ?? FIXED.systemctl,
			args: [
				"--no-pager",
				"--no-ask-password",
				"show",
				...ROOT_RUN_PROPERTIES.flatMap((p) => ["-p", p]),
				"--",
				...ROOT_RUN_RULES.map((rule) => rule.unit),
			],
			timeoutMs: LOOK_TIMEOUT_MS,
			maxOutputBytes: 256 * 1024,
			label: "systemctl",
		});
		const runs = out.code === 0 ? rootRunsOf(out.stdout) : null;
		if (runs === null)
			throw new NeoError(
				"UNAVAILABLE",
				"systemd did not say what is running on this host; try again in a moment",
			);
		return runs;
	}

	return {
		async refuse(scope) {
			const covered: RootRunScope[] =
				scope === "all" ? ["host", "work"] : ["host"];
			const inTheWay = async () =>
				(await look()).filter((found) => covered.includes(found.scope));
			let runs = await inTheWay();
			if (
				runs.length > 0 &&
				runs.every((found) => SHORT_LOOK.test(found.unit))
			) {
				await sleep(SECOND_LOOK_MS);
				runs = await inTheWay();
			}
			if (runs[0])
				throw new NeoError(
					"CONFLICT",
					`${runs[0].text}; wait until that is finished`,
				);
			if (await dpkgBusy())
				throw new NeoError(
					"CONFLICT",
					"Packages are being installed on this host; wait until that is finished",
				);
		},
	};
}
