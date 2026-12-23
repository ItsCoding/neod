import type { TcpSocket } from "@neo/host";
import { PROC_SOCKETS_MAX, type ProcSocketsResult } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { nasAddresses, TCP_ASK_BYTES, TcpLedger } from "./tcp.js";
import { processId } from "./windows.js";

const KIB = 1024;
const BIG = TCP_ASK_BYTES;

const socket = (
	inode: number,
	received = 0,
	sent = 0,
	nas = false,
): TcpSocket => ({ inode, received, sent, nas });

/** A ledger on a clock of its own: each `look` is 10 s after the one before. */
function ledger() {
	const books = new TcpLedger();
	/** Who holds what, as the helper would say: pid by socket number. */
	const holders = new Map<number, number>();
	const asked: number[][] = [];
	const gone = new Set<number>();
	const state = { truncated: false, fails: false };
	let at = 0;
	return {
		holders,
		asked,
		gone,
		state,
		look(sockets: TcpSocket[], { after = 10_000, cut = false } = {}) {
			at += after;
			return books.look(
				{ sockets, truncated: cut },
				at,
				(pid) => !gone.has(pid),
				async (inodes): Promise<ProcSocketsResult> => {
					asked.push(inodes);
					if (state.fails) throw new Error("no helper");
					return {
						found: inodes.flatMap((inode) => {
							const pid = holders.get(inode);
							return pid === undefined ? [] : [{ inode, pid, startTime: 1 }];
						}),
						truncated: state.truncated,
					};
				},
			);
		},
	};
}

const of = (entry: { processes: ReadonlyMap<string, unknown> }, pid: number) =>
	entry.processes.get(processId(pid, 1));

describe("what a socket moved", () => {
	it("counts nothing at the first look, then what came in since the look before", async () => {
		const l = ledger();
		l.holders.set(5, 100);
		const first = await l.look([socket(5, 900 * KIB, 100 * KIB)]);
		expect(first).toMatchObject({ ms: 0, partial: false, nfs: null });
		expect(first.processes.size).toBe(0);
		expect(l.asked).toEqual([]);
		const next = await l.look([socket(5, 1900 * KIB, 150 * KIB)]);
		expect(next.ms).toBe(10_000);
		expect(of(next, 100)).toEqual({ rx: 1000 * KIB, tx: 50 * KIB });
	});

	it("counts a socket from 0 when it was opened since the look before", async () => {
		const l = ledger();
		l.holders.set(6, 100);
		await l.look([]);
		const next = await l.look([socket(6, BIG, 7)]);
		expect(of(next, 100)).toEqual({ rx: BIG, tx: 7 });
	});

	it("counts a socket from its first look when the listing before was cut", async () => {
		const l = ledger();
		l.holders.set(6, 100);
		l.holders.set(7, 101);
		await l.look([socket(7)]);
		await l.look([socket(7)], { cut: true });
		const next = await l.look([socket(6, 5 * BIG), socket(7, BIG)]);
		expect(of(next, 100)).toEqual({ rx: 0, tx: 0 });
		const after = await l.look([socket(6, 6 * BIG), socket(7, 2 * BIG)]);
		expect(of(after, 100)).toEqual({ rx: BIG, tx: 0 });
	});

	it("counts nothing across a gap", async () => {
		const l = ledger();
		l.holders.set(6, 100);
		await l.look([socket(7)]);
		const next = await l.look([socket(6, 5 * BIG), socket(7, BIG)], {
			after: 40_000,
		});
		expect(next).toMatchObject({ ms: 0, partial: false });
		expect(l.asked).toEqual([]);
		const after = await l.look([socket(6, 6 * BIG), socket(7, BIG)]);
		expect(of(after, 100)).toEqual({ rx: BIG, tx: 0 });
	});

	it("counts nothing for a socket the listing before left out: neither all of it nor two looks' worth", async () => {
		const l = ledger();
		l.holders.set(5, 100);
		await l.look([socket(5)]);
		await l.look([socket(5, 50 * BIG)]);
		await l.look([]);
		const next = await l.look([socket(5, 52 * BIG)]);
		expect(of(next, 100)).toEqual({ rx: 0, tx: 0 });
		const after = await l.look([socket(5, 53 * BIG)]);
		expect(of(after, 100)).toEqual({ rx: BIG, tx: 0 });
		expect(l.asked).toHaveLength(1);
	});

	it("never counts backwards: a count that fell is another socket's, asked about again", async () => {
		const l = ledger();
		l.holders.set(5, 100);
		await l.look([socket(5, 10 * BIG, 10 * BIG)]);
		await l.look([socket(5, 12 * BIG, 10 * BIG)]);
		l.holders.set(5, 200);
		const next = await l.look([socket(5, BIG, BIG)]);
		expect(next.processes.size).toBe(0);
		const after = await l.look([socket(5, 3 * BIG, BIG)]);
		expect(of(after, 100)).toBeUndefined();
		expect(of(after, 200)).toEqual({ rx: 2 * BIG, tx: 0 });
	});

	it("adds up the sockets of one process", async () => {
		const l = ledger();
		for (const inode of [1, 2, 3]) l.holders.set(inode, 100);
		await l.look([socket(1), socket(2), socket(3)]);
		const next = await l.look([socket(1, BIG, 1), socket(2, 5, 2), socket(3)]);
		expect(of(next, 100)).toEqual({ rx: BIG + 5, tx: 3 });
	});
});

describe("when the helper is asked whose a socket is", () => {
	const settled = async () => {
		const l = ledger();
		l.holders.set(1, 100);
		l.holders.set(2, 101);
		await l.look([socket(1), socket(2), socket(3)]);
		return l;
	};

	it("not while the sockets nobody is known for move less than 64 KiB together", async () => {
		const l = await settled();
		await l.look([socket(1, BIG - 2), socket(2, 1), socket(3)]);
		expect(l.asked).toEqual([]);
		await l.look([socket(1, BIG + BIG / 2), socket(2, BIG), socket(3)]);
		expect(l.asked).toHaveLength(1);
	});

	it("when small ones move 64 KiB together, and then about every socket nobody is known for, the busiest first", async () => {
		const l = await settled();
		await l.look([socket(1, BIG / 2), socket(2, BIG / 2 + 1), socket(3)]);
		expect(l.asked).toEqual([[2, 1, 3]]);
	});

	it("once per socket, whether or not somebody holds it", async () => {
		const l = await settled();
		for (let i = 1; i <= 5; i += 1)
			await l.look([
				socket(1, i * BIG),
				socket(2, i * BIG),
				socket(3, i * BIG),
			]);
		expect(l.asked).toEqual([[1, 2, 3]]);
	});

	it("not again for a socket that was out of six listings, and it counts 0 when it returns", async () => {
		const l = await settled();
		await l.look([socket(1, BIG)]);
		for (let i = 0; i < 6; i += 1) await l.look([]);
		const next = await l.look([socket(1, 9 * BIG)]);
		expect(of(next, 100)).toEqual({ rx: 0, tx: 0 });
		expect(l.asked).toHaveLength(1);
		const after = await l.look([socket(1, 10 * BIG)]);
		expect(of(after, 100)).toEqual({ rx: BIG, tx: 0 });
	});

	it("again when a socket left the listing for good and its number comes back", async () => {
		const l = await settled();
		await l.look([socket(1, BIG)]);
		for (let i = 0; i < 7; i += 1) await l.look([]);
		await l.look([socket(1, BIG)]);
		expect(l.asked).toHaveLength(2);
	});

	it("again a minute later about one that no process held and that still moves", async () => {
		const l = ledger();
		await l.look([socket(1)]);
		await l.look([socket(1, BIG)]);
		// it was on its way from one process to another
		l.holders.set(1, 100);
		for (let i = 2; i <= 6; i += 1) await l.look([socket(1, i * BIG)]);
		expect(l.asked).toHaveLength(1);
		const next = await l.look([socket(1, 7 * BIG)]);
		expect(l.asked).toEqual([[1], [1]]);
		expect(of(next, 100)).toEqual({ rx: BIG, tx: 0 });
	});

	it("not again about one that no process held and that is quiet, nor about the NAS's", async () => {
		const l = ledger();
		await l.look([socket(1), socket(2, 0, 0, true)]);
		await l.look([socket(1, BIG), socket(2, BIG, 0, true)]);
		for (let i = 2; i <= 20; i += 1)
			await l.look([socket(1, BIG), socket(2, i * BIG, 0, true)]);
		expect(l.asked).toEqual([[1, 2]]);
	});

	it("again when the process it was is gone", async () => {
		const l = await settled();
		await l.look([socket(1, BIG), socket(2), socket(3)]);
		l.gone.add(100);
		l.holders.set(1, 300);
		const next = await l.look([socket(1, 2 * BIG), socket(2), socket(3)]);
		expect(l.asked).toEqual([[1, 2, 3], [1]]);
		expect(of(next, 300)).toEqual({ rx: BIG, tx: 0 });
		expect(of(next, 100)).toBeUndefined();
	});

	it("at most 2,048 at once", async () => {
		const l = ledger();
		const many = (bytes: number) =>
			Array.from({ length: PROC_SOCKETS_MAX + 5 }, (_, i) =>
				socket(i + 1, bytes),
			);
		await l.look(many(0));
		await l.look(many(100));
		expect(l.asked[0]).toHaveLength(PROC_SOCKETS_MAX);
	});
});

describe("when a number cannot be whole", () => {
	it("is partial when the helper could not look at every process and moved bytes are left over, and asks again a minute later", async () => {
		const l = ledger();
		l.holders.set(1, 100);
		l.state.truncated = true;
		await l.look([socket(1), socket(2)]);
		const next = await l.look([socket(1, BIG), socket(2, BIG)]);
		expect(next.partial).toBe(true);
		l.state.truncated = false;
		for (let i = 2; i <= 6; i += 1) {
			const waiting = await l.look([socket(1, i * BIG), socket(2, i * BIG)]);
			expect(waiting.partial).toBe(true);
		}
		expect(l.asked).toEqual([[1, 2]]);
		const after = await l.look([socket(1, 7 * BIG), socket(2, 7 * BIG)]);
		expect(l.asked).toEqual([[1, 2], [2]]);
		expect(after.partial).toBe(false);
	});

	it("is not partial when a cut look still found every socket that moved", async () => {
		const l = ledger();
		l.holders.set(1, 100);
		l.state.truncated = true;
		await l.look([socket(1)]);
		expect((await l.look([socket(1, BIG)])).partial).toBe(false);
	});

	it("is partial when the helper does not answer", async () => {
		const l = ledger();
		await l.look([socket(1)]);
		l.state.fails = true;
		expect((await l.look([socket(1, BIG)])).partial).toBe(true);
	});

	it("is partial when more sockets exist than are listed", async () => {
		const l = ledger();
		await l.look([socket(1)]);
		expect((await l.look([socket(1)], { cut: true })).partial).toBe(true);
	});
});

describe("the kernel's connection to the NAS", () => {
	it("is what goes to the NAS's NFS service and no process holds", async () => {
		const l = ledger();
		l.holders.set(2, 100);
		await l.look([socket(1, 0, 0, true), socket(2, 0, 0, true)]);
		// a few hundred bytes of it are enough to ask
		const next = await l.look([
			socket(1, 300, 200, true),
			socket(2, 10, 10, true),
		]);
		expect(l.asked).toEqual([[1, 2]]);
		expect(next.nfs).toEqual({ rx: 300, tx: 200 });
		expect(of(next, 100)).toEqual({ rx: 10, tx: 10 });
	});

	it("is not what no process holds and goes somewhere else", async () => {
		const l = ledger();
		await l.look([socket(1)]);
		const next = await l.look([socket(1, BIG)]);
		expect(next).toMatchObject({ nfs: null, partial: false });
		expect(next.processes.size).toBe(0);
	});

	it("is not named before the helper looked at every process", async () => {
		const l = ledger();
		l.state.truncated = true;
		await l.look([socket(1, 0, 0, true)]);
		expect((await l.look([socket(1, 300, 0, true)])).nfs).toBeNull();
	});

	it("is no process's even when it moves nothing", async () => {
		const l = ledger();
		await l.look([socket(1, 0, 0, true)]);
		await l.look([socket(1, BIG, 0, true)]);
		expect((await l.look([socket(1, BIG, 0, true)])).nfs).toEqual({
			rx: 0,
			tx: 0,
		});
	});

	it("keeps its owner over a gap, with nothing counted across it", async () => {
		const l = ledger();
		await l.look([socket(1, 0, 0, true)]);
		await l.look([socket(1, BIG, 0, true)]);
		const next = await l.look([socket(1, 9 * BIG, 0, true)], { after: 60_000 });
		expect(next).toMatchObject({ ms: 0, nfs: { rx: 0, tx: 0 } });
		expect(l.asked).toHaveLength(1);
	});
});

describe("nasAddresses", () => {
	it("are those of the NFS mounts under neod's mount folder", () => {
		const line = (point: string, type: string, options: string) =>
			`61 25 0:42 / ${point} rw,relatime shared:1 - ${type} server:/x ${options}`;
		expect(
			nasAddresses(
				[
					line("/mnt/neo/photos", "nfs4", "rw,vers=4.2,addr=192.168.1.10"),
					line("/mnt/neo/media", "nfs4", "rw,vers=4.2,addr=192.168.1.10"),
					line(
						"/mnt/neo/backups",
						"nfs",
						"rw,vers=3,mountaddr=192.168.1.99,addr=fd00::10,x",
					),
					line("/srv/other", "nfs", "rw,addr=192.168.1.11"),
					line("/mnt/neo/usb", "ext4", "rw,addr=192.168.1.12"),
					line("/mnt/neo/smb", "cifs", "rw,addr=192.168.1.13"),
					"nonsense",
				].join("\n"),
			),
		).toEqual(["192.168.1.10", "fd00::10"]);
	});
});
