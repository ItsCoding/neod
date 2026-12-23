import { eq } from "drizzle-orm";
import type { RunScript } from "../claude-view/probe.js";
import { FIND_CLAUDE } from "../claude-view/remote-paths.js";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import { cleanName } from "./clean.js";
import type { Devices } from "./devices.js";

// The machines neod installs its plugin on (the host, VMs, boxes): each is a computer of Memory like any other, with a
// token of its own, set in the plugin's settings over the terminal's ssh right after the install. Removing the plugin or
// the machine in the app takes the access away.

/** Which computer each machine is, by terminal target. */
const SETTING_KEY = "memory.machines";

/** The address and the token arrive on standard input and go nowhere but into Claude Code. */
export const MEMORY_SETTINGS_SCRIPT = String.raw`export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
${FIND_CLAUDE}
[ -n "$c" ] || { echo neo-cv:fail=memory; exit 0; }
if "$c" plugin configure neo@neo-os --values-stdin >/dev/null 2>&1; then echo neo-cv:ok; else echo neo-cv:fail=memory; fi
`;

export type MemoryMachineOutcome =
	"configured" | "failed" | "unreachable" | "no-address";

export interface MemoryMachine {
	/** `host`, the VM's name or the box's id. */
	target: string;
	/** What a person reads. */
	label: string;
	/** The driver's target: the host has none. */
	driverTarget: string | undefined;
	run: RunScript;
}

export interface MemoryMachines {
	/** After an install of the plugin; `origin`: the panel's private address. */
	connect(
		machine: MemoryMachine,
		origin: string | undefined,
	): Promise<MemoryMachineOutcome>;
	/** The plugin or the machine was removed. */
	forget(target: string): void;
}

export function createMemoryMachines(deps: {
	db: Db;
	clock: () => number;
	devices: Devices;
	hostname: () => string;
}): MemoryMachines {
	const { db, clock, devices } = deps;
	const read = (): Record<string, string> => {
		const row = db
			.select()
			.from(setting)
			.where(eq(setting.key, SETTING_KEY))
			.get();
		return (row?.value ?? {}) as Record<string, string>;
	};
	const keep = (target: string, device: string | undefined) => {
		const all = read();
		if (device === undefined) delete all[target];
		else all[target] = device;
		db.insert(setting)
			.values({ key: SETTING_KEY, value: all, updatedAt: clock() })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value: all, updatedAt: clock() },
			})
			.run();
	};

	/** A token for the machine that counts only once it has arrived there. */
	const offer = (machine: MemoryMachine) => {
		const have = read()[machine.target];
		const renewed = have === undefined ? null : devices.renew(have);
		if (renewed) return renewed;
		const made = devices.connect({
			name: cleanName(
				machine.target === "host" ? deps.hostname() : machine.label,
			),
			platform: "linux",
		});
		return {
			token: made.token,
			use: () => keep(machine.target, made.device),
			drop: () => devices.discard(made.device),
		};
	};

	const set = async (
		machine: MemoryMachine,
		origin: string,
	): Promise<MemoryMachineOutcome> => {
		const offered = offer(machine);
		let outcome: MemoryMachineOutcome = "unreachable";
		try {
			const result = await machine.run({
				...(machine.driverTarget === undefined
					? {}
					: { target: machine.driverTarget }),
				script: MEMORY_SETTINGS_SCRIPT,
				stdin: `${JSON.stringify({ memory_url: origin, memory_token: offered.token })}\n`,
				timeoutMs: 30_000,
			});
			outcome = result.stdout.split("\n").includes("neo-cv:ok")
				? "configured"
				: "failed";
		} catch {
			// no answer
		}
		if (outcome === "configured") offered.use();
		else offered.drop();
		return outcome;
	};

	// one at a time per machine: two installs at once must not leave it with the token neod dropped
	const queue = new Map<string, Promise<unknown>>();

	return {
		connect(machine, origin) {
			if (origin === undefined) return Promise.resolve("no-address");
			const before = queue.get(machine.target) ?? Promise.resolve();
			const mine = before.then(() => set(machine, origin));
			queue.set(
				machine.target,
				mine.catch(() => {}),
			);
			return mine;
		},
		forget(target) {
			const device = read()[target];
			if (device === undefined) return;
			devices.remove(device);
			keep(target, undefined);
		},
	};
}
