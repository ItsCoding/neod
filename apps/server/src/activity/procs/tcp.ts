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
 * listed. What no process holds and goes to the NAS's NFS service is the kernel's own connection. Another socket that no
 * process held may have been on its way from one to the next: it is asked about again while it moves. After an answer
 * that did not cover every process, the helper is left alone for `TCP_AGAIN_MS`.
 *
 * A count only ever rises, and a socket the look before may have missed counts from its first look: a number is never
 * too high. Where one could be too low without saying whose (`partial`), no program gets one.
 */

export const TCP_ASK_BYTES = 64 * 1024;
/** No look further back than this is one to compare with, as for the processes. */
const MAX_GAP_MS = 25_000;
const TCP_AGAIN_MS = 60_000;
/** A socket is forgotten after more listings than this in a row left it out: a listing can miss one. */
const KEPT_LOOKS = 6;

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
	/** When the helper said that no process holds it. */
	nobodyAt: number;
	/** The listings in a row, up to the last one, that left it out. */
	missed: number;
	moved: TcpUse;
}

export class TcpLedger {
	#sockets = new Map<number, Socket>();
	#at: number | null = null;
	/** The listing before had every socket: a number that was not in it was made since. */
	#whole = false;
	/** When the helper last answered without having looked at every process. */
	#cutAt: number | null = null;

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
			// one the look before left out has moved since an earlier one: too long a time to count over
			if (since !== null && same?.missed === 0)
				moved = { rx: s.received - same.received, tx: s.sent - same.sent };
			else if (since !== null && !old && this.#whole)
				moved = { rx: s.received, tx: s.sent };
			let owner = same?.owner;
			if (owner && !alive(owner.pid, owner.startTime)) owner = undefined;
			const nobodyAt = same?.nobodyAt ?? 0;
			if (
				owner === null &&
				!s.nas &&
				moved.rx + moved.tx > 0 &&
				at - nobodyAt >= TCP_AGAIN_MS
			)
				owner = undefined;
			sockets.set(s.inode, {
				received: s.received,
				sent: s.sent,
				nas: s.nas,
				owner,
				nobodyAt,
				missed: 0,
				moved,
			});
		}
		for (const [inode, old] of this.#sockets)
			if (old.missed < KEPT_LOOKS && !sockets.has(inode))
				sockets.set(inode, { ...old, missed: old.missed + 1 });
		this.#sockets = sockets;
		this.#at = at;
		this.#whole = !listing.truncated;

		await this.#ask(ask, at);
		return this.#entry(since === null ? 0 : at - since, listing.truncated);
	}

	/** The listed sockets nobody is known for. */
	#unknown(): [number, Socket][] {
		return [...this.#sockets].filter(
			([, s]) => s.missed === 0 && s.owner === undefined,
		);
	}

	async #ask(
		ask: (inodes: number[]) => Promise<ProcSocketsResult>,
		at: number,
	): Promise<void> {
		if (this.#cutAt !== null && at - this.#cutAt < TCP_AGAIN_MS) return;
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
		if (answer.truncated) this.#cutAt = at;
		const found = new Map(answer.found.map((f) => [f.inode, f]));
		for (const inode of inodes) {
			const socket = this.#sockets.get(inode);
			const owner = found.get(inode);
			if (!socket) continue;
			if (owner) socket.owner = { pid: owner.pid, startTime: owner.startTime };
			else if (!answer.truncated) {
				socket.owner = null;
				socket.nobodyAt = at;
			}
		}
	}

	#entry(ms: number, cut: boolean): TcpEntry {
		const processes = new Map<string, TcpUse>();
		let nfs: TcpUse | null = null;
		let loose = 0;
		for (const s of this.#sockets.values()) {
			if (s.missed > 0) continue;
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
