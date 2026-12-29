import { type HelperOp, helperOpTimeoutMs, NeoError } from "@neo/shared";
import { LIMITS } from "./limits.js";
import type { Handlers } from "./ops.js";

// What this helper itself is in the middle of. The run guard sees the units; between two of them (a disk that is being connected, a
// copy the helper does itself, a release that is being unpacked) only the helper knows that something runs. A restart of the host, of
// neod or of the helper is refused while an operation that must finish is at work, and none begins once the restart is on its way.

/**
 * What a restart may do with an operation at work: `cut` it (it only reads), or not come before its `end`. `stops` are the
 * operations that restart something themselves. Every operation is here, or the build fails.
 */
const AT_WORK: Record<HelperOp, "cut" | "end" | "stops"> = {
	"system.reboot": "stops",
	"system.poweroff": "stops",
	"host.neod.restart": "stops",
	"service.restart": "stops",

	"helper.ping": "cut",
	"qemu.log.tail": "cut",
	"qemu-img.info": "cut",
	"mount.status": "cut",
	"mount.list": "cut",
	"vm.firmware.read": "cut",
	"apt.status": "cut",
	"apt.log": "cut",
	"journal.read": "cut",
	"journal.boots": "cut",
	"hwcheck.status": "cut",
	"smart.read": "cut",
	"neo.update.kept": "cut",
	"proc.top": "cut",
	"proc.sample": "cut",
	"proc.files": "cut",
	"proc.sockets": "cut",
	"power.read": "cut",
	"statelock.lockout.check": "cut",
	"preboot.status": "cut",
	"preboot.attempts": "cut",
	"disk.scan": "cut",
	"disk.drives": "cut",
	"drive.health": "cut",
	"datadisk.status": "cut",
	"docker.store.status": "cut",
	"docker.store.measure": "cut",
	"machine.disk.look": "cut",
	"system-move.erase-plan": "cut",
	"host.settings.check": "cut",

	"mount.write": "end",
	"mount.remove": "end",
	"mount.start": "end",
	"mount.stop": "end",
	"notes.bind.start": "end",
	"notes.bind.stop": "end",
	"memory.bind.start": "end",
	"memory.bind.stop": "end",
	"vm.firmware.write": "end",
	"apt.check": "end",
	"apt.upgrade": "end",
	"apt.security.set": "end",
	"apt.upgrade.list": "end",
	"apt.needrestart.list": "end",
	"apt.needrestart.restart": "end",
	"autoupdate.bundle.create": "end",
	"autoupdate.bundle.prune": "end",
	"box.release": "end",
	"box.terminal.set": "end",
	"hwcheck.start": "end",
	"hwcheck.cancel": "end",
	"neo.update.stage": "end",
	"neo.update.apply": "end",
	"neo.update.rollback": "end",
	"neo.self.restore": "end",
	"statelock.tls.sync": "end",
	"preboot.refresh": "end",
	"tailscale.routes.set": "end",
	"drive.mount": "end",
	"drive.unmount": "end",
	"drive.eject": "end",
	"drive.format": "end",
	"drive.partition": "end",
	// mounts a stranger's disk where nobody sees it, and takes it away again
	"datadisk.peek": "end",
	"datadisk.erase": "end",
	"datadisk.attach": "end",
	"datadisk.unlock": "end",
	"datadisk.start": "end",
	"datadisk.stop": "end",
	"datadisk.eject": "end",
	"datadisk.detach": "end",
	"datadisk.restore": "end",
	"datadisk.folder": "end",
	"datadisk.header": "end",
	"docker.store.stop": "end",
	"docker.store.copy": "end",
	"docker.store.switch": "end",
	"docker.store.start": "end",
	"docker.store.leave": "end",
	"docker.store.discard": "end",
	"docker.store.remove": "end",
	"machine.disk.fetch": "end",
	"system-move.erase-old": "end",
	"host.timezone.set": "end",
	"host.ntp.set": "end",
	"host.name.set": "end",
};

/** What an operation gets on top of its own limit before it counts as one that will not end. */
const STUCK_MARGIN_MS = 60_000;

export interface AtWork {
	op: HelperOp;
	since: number;
	/** Past its own limit: whoever asked for it was told long ago that it failed, and a restart may be the only cure. */
	stuck: boolean;
}

export interface OpGate {
	/**
	 * Runs what is about to restart or switch off something, alone. Refuses (CONFLICT) while an operation that must finish is at
	 * work or another restart is on its way; while it runs no such operation begins. `coming(ms)` keeps it that way for so long
	 * after the answer: until what was asked for has happened. `overStuck`: an operation that does not end is no reason to wait.
	 */
	alone<T>(
		what: string,
		task: (coming: (ms: number) => void) => Promise<T>,
		opts?: { overStuck?: boolean },
	): Promise<T>;
	/** The operations that must finish and have not, the longest first. */
	atWork(): AtWork[];
	/** Refuses (CONFLICT) while such a restart is on its way: for what need not be alone itself. */
	refuseWhileHeld(): void;
	/** The same operations, seen by the gate. */
	watch(handlers: Handlers): Handlers;
}

const age = (ms: number): string =>
	ms < 120_000
		? `${Math.max(1, Math.round(ms / 1000))} s`
		: `${Math.round(ms / 60_000)} minutes`;

export function createOpGate(now: () => number = Date.now): OpGate {
	const atWork = new Set<{ op: HelperOp; since: number }>();
	const list = (): AtWork[] =>
		[...atWork].map(({ op, since }) => ({
			op,
			since,
			stuck:
				now() - since >
				(helperOpTimeoutMs(op) ?? LIMITS.requestTimeoutMs) + STUCK_MARGIN_MS,
		}));
	let held: { what: string; until: number } | null = null;
	/** What is on its way, in words; null when nothing is. */
	const holder = (): string | null => {
		if (held && now() >= held.until) held = null;
		return held?.what ?? null;
	};

	const refuseWhileHeld = () => {
		const other = holder();
		if (other) throw new NeoError("CONFLICT", `${other}; wait a moment`);
	};

	return {
		refuseWhileHeld,
		atWork: list,
		async alone(what, task, opts = {}) {
			refuseWhileHeld();
			const waitFor = list().find((op) => !(op.stuck && opts.overStuck));
			if (waitFor)
				throw new NeoError(
					"CONFLICT",
					`The root helper has been in the middle of a change to this host for ${age(now() - waitFor.since)} (${waitFor.op}); wait until that is finished`,
				);
			const own = { what, until: Number.POSITIVE_INFINITY };
			held = own;
			let after = 0;
			try {
				return await task((ms) => {
					after = ms;
				});
			} finally {
				own.until = now() + after;
			}
		},
		watch(handlers) {
			const out: Record<string, unknown> = {};
			for (const [name, handler] of Object.entries(handlers)) {
				const op = name as HelperOp;
				if (AT_WORK[op] !== "end") {
					out[op] = handler;
					continue;
				}
				const run = handler as (...args: unknown[]) => Promise<unknown>;
				out[op] = async (...args: unknown[]) => {
					const other = holder();
					if (other)
						throw new NeoError("UNAVAILABLE", `${other}; nothing was started`);
					// until it is really over, also when its caller has long stopped waiting
					const mine = { op, since: now() };
					atWork.add(mine);
					try {
						return await run(...args);
					} finally {
						atWork.delete(mine);
					}
				};
			}
			return out as unknown as Handlers;
		},
	};
}
