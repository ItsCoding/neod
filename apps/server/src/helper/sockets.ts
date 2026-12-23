import { readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import {
	NeoError,
	type ProcSocketsArgs,
	type ProcSocketsResult,
} from "@neo/shared";
import { FIXED, LIMITS } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";
import {
	listPids,
	mapLimit,
	parseStat,
	readBounded,
	withoutDetail,
} from "./proc.js";

/**
 * `proc.sockets`: which process holds each of some TCP sockets, for the network column of the process overview. neod runs
 * `ss` itself and gets every socket with its inode number, but not whose it is: another user's `/proc/<pid>/fd` is the
 * root helper's alone. It takes numbers and gives numbers. READ-ONLY and only the kernel's own tables: the list of
 * processes, their `fd/*` links, and `stat` of a process that holds an asked socket (its start time). A link to a file is
 * only compared with `socket:[n]` as text, never followed, so no share and no NAS is touched. Nothing is said or written
 * about any socket that was not asked about.
 */

export interface SocketsDeps {
	/** `/proc`; tests use a folder of fixtures. */
	procRoot: string;
	monotonic: () => number;
	limits: {
		procMaxExamined: number;
		procConcurrency: number;
		procStatBytes: number;
		procDeadlineMs: number;
		procSocketsMaxLinks: number;
	};
}

export const defaultSocketsDeps = (): SocketsDeps => ({
	procRoot: FIXED.procRoot,
	monotonic: () => Number(process.hrtime.bigint() / 1_000_000n),
	limits: LIMITS,
});

type Owner = ProcSocketsResult["found"][number];

export function createSocketsModule(
	deps: SocketsDeps,
): OpsModule & { ops: Pick<Handlers, "proc.sockets"> } {
	let looking = false;

	async function look(args: ProcSocketsArgs): Promise<ProcSocketsResult> {
		const { procRoot, limits } = deps;
		const deadline = deps.monotonic() + limits.procDeadlineMs;
		const wanted = new Set(args.inodes);
		const owners = new Map<number, Owner>();
		let links = 0;
		let truncated = false;
		const stop = (): boolean => {
			if (deps.monotonic() < deadline && links < limits.procSocketsMaxLinks)
				return false;
			truncated = true;
			return true;
		};
		const startOf = async (pid: number): Promise<number | null> => {
			const stat = await readBounded(
				join(procRoot, String(pid), "stat"),
				limits.procStatBytes,
			);
			return (stat && parseStat(stat.toString("utf8"), pid)?.startTime) ?? null;
		};

		const scan = async (pid: number): Promise<void> => {
			if (stop()) return;
			const dir = join(procRoot, String(pid), "fd");
			const fds = await readdir(dir).catch(() => [] as string[]);
			let startTime: number | null = null;
			for (const fd of fds) {
				if (stop()) return;
				links += 1;
				const path = join(dir, fd);
				const target = await readlink(path).catch(() => null);
				const inode = Number(/^socket:\[(\d{1,10})\]$/.exec(target ?? "")?.[1]);
				if (!wanted.has(inode)) continue;
				startTime ??= await startOf(pid);
				// The number may be another process's by now: the same socket must still be at the same place.
				if (
					startTime === null ||
					(await readlink(path).catch(() => null)) !== target
				)
					continue;
				const held = owners.get(inode);
				if (
					!held ||
					startTime > held.startTime ||
					(startTime === held.startTime && pid > held.pid)
				)
					owners.set(inode, { inode, pid, startTime });
			}
		};

		const listed = await listPids(procRoot);
		const pids = listed.slice(0, limits.procMaxExamined);
		if (listed.length > pids.length) truncated = true;
		await mapLimit(pids, limits.procConcurrency, scan);
		return {
			found: [...owners.values()].sort((a, b) => a.inode - b.inode),
			truncated,
		};
	}

	return {
		ops: {
			"proc.sockets": async (args) => {
				if (looking)
					throw new NeoError(
						"CONFLICT",
						"The sockets are being looked up already",
					);
				looking = true;
				try {
					return await withoutDetail("The sockets could not be looked up", () =>
						look(args),
					);
				} finally {
					looking = false;
				}
			},
		},
		unitNames: [],
	};
}
