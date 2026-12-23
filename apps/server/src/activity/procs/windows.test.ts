import type { HeldFile, MountName } from "@neo/shared";
import { describe, expect, it } from "vitest";
import type { ShareDelta } from "../../storage/nfs-activity.js";
import type { ProcessChange } from "./ended.js";
import {
	type FilesLook,
	type LookHolder,
	type Member,
	RollingWindows,
	type SamplerEntry,
} from "./windows.js";

const MIB = 1024 * 1024;
const photos = "photos" as MountName;
const groups = [{ label: "photos", members: [photos], device: "0:41" }];

/** Program `k<pid>` for each process, `comm` the same for all unless said. */
const members =
	(over: Record<number, Partial<Member>> = {}) =>
	(pid: number): Member => ({
		program: `k${pid}`,
		comm: `c${pid}`,
		described: true,
		...over[pid],
	});

const moved = (o: Partial<ShareDelta>): Map<string, ShareDelta> =>
	new Map([
		[
			"photos",
			{
				readBytes: 0,
				writeBytes: 0,
				dataOps: 0,
				listOps: 0,
				checkOps: 0,
				...o,
			},
		],
	]);

const change = (
	pid: number,
	o: Partial<ProcessChange> = {},
): ProcessChange => ({
	pid,
	startTime: 1,
	readBytes: 0,
	writeBytes: 0,
	ofChildren: false,
	ticks: 0,
	isNew: false,
	unknownBytes: false,
	...o,
});

const file: HeldFile & { device: string } = {
	fd: 3,
	mountPoint: "/mnt/neo/photos",
	below: "/a.jpg",
	kind: "file",
	access: "readwrite",
	append: false,
	pos: 0,
	deleted: false,
	source: "192.168.1.10:/volume1/photos",
	device: "0:41",
};

const holder = (pid: number, o: Partial<LookHolder> = {}): LookHolder => ({
	pid,
	startTime: 1,
	share: "photos",
	held: [file],
	moved: [{ ...file, movedBytes: MIB }],
	seen: new Set(),
	more: 0,
	...o,
});

const look = (
	holders: LookHolder[],
	o: Partial<FilesLook> = {},
): FilesLook => ({
	at: 0,
	holders,
	shares: [],
	truncated: false,
	...o,
});

/** The look that ends `at` seconds in, three seconds long. */
const entry = (at: number, o: Partial<SamplerEntry> = {}): SamplerEntry => ({
	from: at * 1000 - 3000,
	at: at * 1000,
	procMs: 3000,
	sharesMs: 3000,
	gap: false,
	shares: moved({}),
	changes: [],
	truncated: false,
	files: null,
	failed: false,
	...o,
});

function read(
	entries: SamplerEntry[],
	options: {
		windows?: RollingWindows;
		memberOf?: (pid: number, startTime: number) => Member;
		down?: boolean;
	} = {},
) {
	const windows = options.windows ?? new RollingWindows();
	for (const e of entries) windows.add(e);
	const out = windows.read(groups, options.memberOf ?? members(), {
		down: options.down,
	});
	if (!out) throw new Error("nothing read");
	return out;
}

describe("the TCP of a window", () => {
	it("is partial when any of its looks was, not only the newest", () => {
		const tcp = (partial: boolean) => ({
			ms: 3000,
			processes: new Map(),
			nfs: null,
			partial,
		});
		const out = read([
			entry(3, { tcp: tcp(true) }),
			entry(6, { tcp: tcp(false) }),
		]);
		expect(out.tcp).toMatchObject({ ms: 6000, partial: true });
	});
});

describe("the window and the span before it", () => {
	it("reads and lists from the window, writes also from the 35 s before", () => {
		const bytes = { readBytes: MIB, writeBytes: 2 * MIB, dataOps: 1 };
		const out = read([
			entry(3, {
				shares: moved(bytes),
				changes: [change(1, { readBytes: 7, writeBytes: 11 })],
				files: look([holder(1)]),
			}),
			entry(30, {
				shares: moved(bytes),
				changes: [change(1, { readBytes: 7, writeBytes: 11 })],
				files: look([holder(1)]),
			}),
		]);
		expect(out.window.shares[0]).toMatchObject({
			readBytes: MIB,
			writeBytes: 2 * MIB,
			writeBytesSpan: 4 * MIB,
			dataOps: 1,
		});
		expect(out.window.programs[0]).toMatchObject({
			readBytes: 7,
			writeBytes: 11,
			writeBytesSpan: 22,
		});
		expect(out.window.programs[0]?.holds[0]?.files[0]).toMatchObject({
			movedBytes: MIB,
			movedBytesSpan: 2 * MIB,
		});
		expect([out.ms, out.procMs, out.sharesMs]).toEqual([3000, 3000, 3000]);
	});

	it("a look a fraction after the window's start belongs before it", () => {
		const out = read([
			entry(4.3, { shares: moved({ readBytes: MIB }) }),
			entry(10, { shares: moved({ readBytes: MIB }) }),
		]);
		expect(out.window.shares[0]?.readBytes).toBe(MIB);
	});

	it("keeps no more than the window and the write-back before it", () => {
		const windows = new RollingWindows();
		for (let at = 3; at <= 300; at += 3)
			windows.add(entry(at, { shares: moved({ writeBytes: 1 }) }));
		// 41 s of 3 s looks
		expect(
			windows.read(groups, members())?.window.shares[0]?.writeBytesSpan,
		).toBe(14);
	});

	it("a window of a minute sums the minute", () => {
		const windows = new RollingWindows(60_000);
		const out = read(
			Array.from({ length: 40 }, (_, i) =>
				entry((i + 1) * 3, { shares: moved({ readBytes: 1 }) }),
			),
			{ windows },
		);
		expect(out.window.shares[0]?.readBytes).toBe(20);
		expect(out.ms).toBe(60_000);
	});

	it("a window given its start holds exactly the looks after it, with the 35 s before for writes", () => {
		const windows = new RollingWindows(60_000);
		for (const at of [10, 30, 50, 60.2, 70, 110, 121])
			windows.add(
				entry(at, { shares: moved({ readBytes: 1, writeBytes: 1 }) }),
			);
		windows.probe(photos, 59_000);
		const out = windows.read(groups, members(), { since: 60_000 });
		// 60.2 ends a fraction after the start: with a start that is given it belongs to the window
		expect(out?.window.shares[0]).toMatchObject({
			readBytes: 4,
			writeBytes: 4,
			writeBytesSpan: 6,
			neodChecks: 1,
		});
	});

	it("after a look with nothing to compare with, no process rate reaches back over it", () => {
		const looks = [
			entry(3, { changes: [change(1, { readBytes: 100 })] }),
			entry(6, { gap: true, sharesMs: 0 }),
		];
		const gap = read(looks);
		expect([gap.processes.size, gap.procMs, gap.sharesMs]).toEqual([
			0, 0, 3000,
		]);
		const next = read([
			...looks,
			entry(9, { changes: [change(1, { readBytes: 40 })] }),
		]);
		expect(next.processes.get("1:1")?.readBytes).toBe(40);
		expect(next.procMs).toBe(3000);
	});

	it("neod's probes count for the window, one reported just before it too", () => {
		const windows = new RollingWindows();
		for (const at of [1000, 2500, 5000]) windows.probe(photos, at);
		windows.probe("media" as MountName, 5000);
		const out = read([entry(9)], { windows });
		// the window begins at 3 s; a probe 0.5 s before it can raise a request in it
		expect(out.window.shares[0]?.neodChecks).toBe(2);
	});
});

describe("partial: whether a holder could be missing", () => {
	const data = moved({ readBytes: MIB });
	const cut = holder(1, { more: 1 });
	const folder = holder(1, {
		more: 1,
		held: [file, { ...file, fd: 4, kind: "folder" }],
	});
	it.each([
		["a whole look", entry(3), false],
		["a failed call", entry(3, { failed: true }), true],
		["a truncated process look", entry(3, { truncated: true }), true],
		[
			"a truncated look at files",
			entry(3, { files: look([], { truncated: true }) }),
			true,
		],
		[
			"a cut list of files ending in a regular one",
			entry(3, { files: look([cut]) }),
			true,
		],
		[
			"a cut list ending in a folder",
			entry(3, { files: look([folder]) }),
			false,
		],
		["data moved and nobody looked", entry(3, { shares: data }), true],
		[
			"data moved and somebody looked",
			entry(3, { shares: data, files: look([]) }),
			false,
		],
		[
			"only requests and nobody looked",
			entry(3, { shares: moved({ listOps: 9 }) }),
			false,
		],
	])("%s", (_, one, partial) => {
		expect(read([one]).window.partial).toBe(partial);
	});

	it("data moved in the window: a look before it does not count as looked", () => {
		const out = read([
			entry(3, { files: look([]) }),
			entry(30, { shares: data }),
		]);
		expect(out.window.partial).toBe(true);
	});

	it("processes that cannot be read just now: no holder is offered", () => {
		const out = read([entry(3, { files: look([holder(1)]) })], { down: true });
		expect(out.window).toMatchObject({ partial: true, programs: [] });
		expect(out.files.size).toBe(0);
	});
});

describe("unknown bytes: a program whose numbers are not all there", () => {
	const unknown = (entries: SamplerEntry[], memberOf = members()) =>
		read(entries, { memberOf }).window.programs.find((p) => p.key === "k1")
			?.unknownBytes;
	const holding = look([holder(1)]);

	it("a holder seen in the process look is known", () => {
		expect(unknown([entry(3, { changes: [change(1)], files: holding })])).toBe(
			false,
		);
		// started between the two calls, seen at the next look
		expect(
			unknown([
				entry(3, { files: holding }),
				entry(6, { changes: [change(1)] }),
			]),
		).toBe(false);
	});

	it("a holder never in a process look", () => {
		expect(
			unknown([
				entry(3, { changes: [change(1)] }),
				entry(6, { files: holding }),
			]),
		).toBe(true);
	});

	it("a process whose counters were not read, also before the window", () => {
		expect(
			unknown([
				entry(3, { changes: [change(1, { unknownBytes: true })] }),
				entry(30, { changes: [change(1)], files: holding }),
			]),
		).toBe(true);
	});

	it("an undescribed process of the holder's name that moved bytes", () => {
		const loose = members({
			1: { comm: "cp" },
			2: { comm: "cp", described: false },
		});
		const looks = (readBytes: number) => [
			entry(3, {
				changes: [change(1), change(2, { readBytes })],
				files: holding,
			}),
		];
		expect(unknown(looks(1), loose)).toBe(true);
		expect(unknown(looks(0), loose)).toBe(false);
		expect(unknown(looks(1), members({ 1: { comm: "cp" } }))).toBe(false);
	});

	it("bytes of a reaped child are said to be a child's, in both sums", () => {
		const out = read([
			entry(3, {
				changes: [change(1, { readBytes: 5, writeBytes: 7, ofChildren: true })],
				files: holding,
			}),
		]);
		expect(out.window.programs[0]).toMatchObject({
			readOfChildren: 5,
			writeOfChildrenSpan: 7,
		});
	});
});
