import type { TcpSockets } from "@neo/host";
import {
	MOUNT_ROOT,
	PROC_SOCKETS_MAX,
	type ProcSocketsResult,
} from "@neo/shared";
import { processId } from "./windows.js";

/**
 * TCP per process for the programs in the host's network (design 3.4). `ss` gives every socket with its counts and its
 * number, not whose it is; the helper says that (`proc.sockets`), and is asked only when sockets nobody is known for moved
 * `TCP_ASK_BYTES` together, or the NAS's connection did and is not known yet. What it said stays as long as the socket is
 * listed. What no process holds and goes to the NAS's NFS service is the kernel's own connection.
 *
 * A count only ever rises, and a socket the look before may have missed counts from its first look: a number is never
 * too high. Where one could be too low without saying whose (`partial`), no program gets one.
 */

export const TCP_ASK_BYTES = 64 * 1024;
/** No look further back than this is one to compare with, as for the processes. */
const MAX_GAP_MS = 25_000;

export interface TcpUse {
	rx: number;
	tx: number;
}

export interface TcpEntry {
	/** The time the bytes cover; 0 when there was nothing to compare with. */
	ms: number;
	/** By `processId`: every process that holds a listed socket, also one that moved nothing. */
	processes: Map<string, TcpUse>;
	/** The kernel's connection to the NAS; null while none is known. */
	nfs: TcpUse | null;
	/** Some moved bytes could be any program's: no program's number is whole. */
	partial: boolean;
}

interface Owner {
	pid: number;
	startTime: number;
}

interface Socket {
	received: number;
	sent: number;
	nas: boolean;
	/** Null: every process was looked at and none holds it. Undefined: not known. */
	owner: Owner | null | undefined;
	/** False for one that the last listing left out: kept for one look, a listing can miss a socket. */
	listed: boolean;
	moved: TcpUse;
}

export class TcpLedger {
	#sockets = new Map<number, Socket>();
	#at: number | null = null;
	/** The listing before had every socket: a number that was not in it was made since. */
	#whole = false;

	/**
	 * Takes one listing, made at `at` (monotonic). `alive`: whether a process still runs. `ask`: the helper.
	 */
	async look(
		listing: TcpSockets,
		at: number,
		alive: (pid: number, startTime: number) => boolean,
		ask: (inodes: number[]) => Promise<ProcSocketsResult>,
	): Promise<TcpEntry> {
		const since =
			this.#at !== null && at - this.#at <= MAX_GAP_MS ? this.#at : null;
		const sockets = new Map<number, Socket>();
		for (const s of listing.sockets) {
			const old = this.#sockets.get(s.inode);
			// counts that fell are another socket's under the same number
			const same =
				old && s.received >= old.received && s.sent >= old.sent
					? old
					: undefined;
			let moved = { rx: 0, tx: 0 };
			// one the look before left out has moved since the look before that one: too long a time to count over
			if (since !== null && same?.listed)
				moved = { rx: s.received - same.received, tx: s.sent - same.sent };
			else if (since !== null && !old && this.#whole)
				moved = { rx: s.received, tx: s.sent };
			let owner = same?.owner;
			if (owner && !alive(owner.pid, owner.startTime)) owner = undefined;
			sockets.set(s.inode, {
				received: s.received,
				sent: s.sent,
				nas: s.nas,
				owner,
				listed: true,
				moved,
			});
		}
		for (const [inode, old] of this.#sockets)
			if (old.listed && !sockets.has(inode))
				sockets.set(inode, { ...old, listed: false });
		this.#sockets = sockets;
		this.#at = at;
		this.#whole = !listing.truncated;

		await this.#ask(ask);
		return this.#entry(since === null ? 0 : at - since, listing.truncated);
	}

	/** The listed sockets nobody is known for. */
	#unknown(): [number, Socket][] {
		return [...this.#sockets].filter(
			([, s]) => s.listed && s.owner === undefined,
		);
	}

	async #ask(
		ask: (inodes: number[]) => Promise<ProcSocketsResult>,
	): Promise<void> {
		const unknown = this.#unknown();
		const bytes = ([, s]: [number, Socket]) => s.moved.rx + s.moved.tx;
		if (
			!unknown.some((u) => u[1].nas && bytes(u) > 0) &&
			unknown.reduce((n, u) => n + bytes(u), 0) < TCP_ASK_BYTES
		)
			return;
		// the helper looks at every process anyway: every socket that is still nobody's is asked about, the busiest first
		const inodes = unknown
			.sort((a, b) => bytes(b) - bytes(a) || a[0] - b[0])
			.slice(0, PROC_SOCKETS_MAX)
			.map(([inode]) => inode);
		let answer: ProcSocketsResult;
		try {
			answer = await ask(inodes);
		} catch {
			// what is left over says it: `partial`
			return;
		}
		const found = new Map(answer.found.map((f) => [f.inode, f]));
		for (const inode of inodes) {
			const socket = this.#sockets.get(inode);
			const owner = found.get(inode);
			if (!socket) continue;
			if (owner) socket.owner = { pid: owner.pid, startTime: owner.startTime };
			else if (!answer.truncated) socket.owner = null;
		}
	}

	#entry(ms: number, cut: boolean): TcpEntry {
		const processes = new Map<string, TcpUse>();
		let nfs: TcpUse | null = null;
		let loose = 0;
		for (const s of this.#sockets.values()) {
			if (!s.listed) continue;
			if (s.owner === undefined) {
				loose += s.moved.rx + s.moved.tx;
				continue;
			}
			let sum: TcpUse | undefined;
			if (s.owner) {
				const id = processId(s.owner.pid, s.owner.startTime);
				sum = processes.get(id) ?? { rx: 0, tx: 0 };
				processes.set(id, sum);
			} else if (s.nas) {
				nfs ??= { rx: 0, tx: 0 };
				sum = nfs;
			}
			if (!sum) continue;
			sum.rx += s.moved.rx;
			sum.tx += s.moved.tx;
		}
		return { ms, processes, nfs, partial: cut || loose >= TCP_ASK_BYTES };
	}
}

/** The addresses of the servers of the NFS shares, from the mount table (`addr=` of the mounts under neod's folder). */
export function nasAddresses(mountinfo: string): string[] {
	const out = new Set<string>();
	for (const line of mountinfo.split("\n")) {
		const [mount, file] = line.split(" - ");
		if (!mount?.split(" ")[4]?.startsWith(`${MOUNT_ROOT}/`)) continue;
		const [type, , options] = file?.split(" ") ?? [];
		if (type !== "nfs" && type !== "nfs4") continue;
		const address = /(?:^|,)addr=([^,]+)/.exec(options ?? "")?.[1];
		if (address) out.add(address);
	}
	return [...out];
}
