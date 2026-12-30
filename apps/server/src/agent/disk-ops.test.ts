import { once } from "node:events";
import { gzipSync } from "node:zlib";
import { createMockHelper, type ScanOnBoxOptions, scanOnBox } from "@neo/host";
import {
	AGENT_HELPER_OPS,
	BOX_DISK_LIMITS,
	DISK_MAX_DEPTH,
	DISK_SCAN_LOCAL_MAX_MS,
	type DiskNode,
	type DiskScanProgress,
	type DiskScanResult,
	type HelperOp,
	NeoError,
} from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createDiskModule } from "../helper/disk-scan.js";
import { type AgentHelper, createAgentOps } from "./ops.js";
import type { StreamIo } from "./session.js";
import { startTestBox, type TestBox } from "./test-rig.js";

// `disk.scan` of a second box over the real agent session, in this process: what the first server gets of an honest box, and what it
// takes of one that was taken over.

const boxes: TestBox[] = [];
afterEach(async () => {
	for (const box of boxes.splice(0)) await box.stop();
});
async function start(o: Parameters<typeof startTestBox>[0]): Promise<TestBox> {
	const box = await startTestBox(o);
	boxes.push(box);
	return box;
}

/** The mock helper of a box, with what it was asked. */
function mockHelper(diskScanMs = 0) {
	const helper = createMockHelper({ secondBox: true, diskScanMs });
	const asked: { op: string; args: unknown }[] = [];
	const agent: AgentHelper = {
		call: (op, args, opts) => {
			asked.push({ op, args });
			return helper.call(op as HelperOp, args as never, {
				signal: opts.signal,
				onProgress: opts.onProgress as never,
			});
		},
	};
	return { agent, asked, helper };
}

const scan = (box: TestBox, root = "/", opts: Partial<ScanOnBoxOptions> = {}) =>
	scanOnBox(box.connection, root, { name: "box-2", ...opts });

const whole = (root = "/") => ({
	root,
	maxMs: DISK_SCAN_LOCAL_MAX_MS,
	allowedNas: [],
});

describe("a scan of a second box", () => {
	test("the whole result arrives as the box's helper gave it, with progress on the way", async () => {
		const { agent, helper } = mockHelper(100);
		const box = await start({ helper: agent });
		const seen: DiskScanProgress[] = [];
		const result = await scan(box, "/", { onProgress: (p) => seen.push(p) });
		expect(result).toEqual(await helper.call("disk.scan", whole()));
		expect(seen.length).toBeGreaterThan(0);
		expect(seen[0]?.folder).toMatch(/^\//);
	});

	test("the box decides the time limit and that no network share is walked: only a root can be named", async () => {
		const { agent, asked } = mockHelper();
		const box = await start({ helper: agent });
		await scan(box);
		expect(asked).toEqual([{ op: "disk.scan", args: whole() }]);

		const extra = { root: "/", allowedNas: ["/mnt/share"] };
		await expect(
			box.connection.stream("disk.scan", extra as never),
		).rejects.toMatchObject({ code: "INVALID" });
		// and the agent itself takes no more than that
		const { defs } = createAgentOps({
			info: async () => {
				throw new Error("unused");
			},
			now: () => 0,
		});
		const { args } = defs["disk.scan"];
		expect(args.safeParse({ root: "/" }).success).toBe(true);
		for (const more of [{ allowedNas: ["/mnt/share"] }, { maxMs: 5 }, { x: 1 }])
			expect(args.safeParse({ root: "/", ...more }).success).toBe(false);
		expect(args.safeParse({ root: "/srv/../etc" }).success).toBe(false);
	});

	test("a network share of the box is refused by the box", async () => {
		const walk = vi.fn();
		const module = createDiskModule({
			readMounts: async () =>
				"36 25 0:31 / /mnt/share rw,relatime shared:1 - nfs4 192.168.1.5:/x rw\n",
			probe: async () => ({ sizeBytes: 1 }),
			walk,
			now: Date.now,
		} as never);
		const box = await start({
			helper: {
				call: (_op, args) => module.ops["disk.scan"](args as never) as never,
			},
		});
		await expect(scan(box, "/mnt/share")).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "That mount point cannot be scanned",
		});
		expect(walk).not.toHaveBeenCalled();
	});

	test("the helper's own call is no second way: refused on both sides", async () => {
		const { agent, asked } = mockHelper();
		const box = await start({ helper: agent });
		expect(AGENT_HELPER_OPS).not.toContain("disk.scan");
		await expect(box.helper.call("disk.scan", whole())).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			box.connection.call("helper.call", { op: "disk.scan", args: whole() }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(asked).toEqual([]);
	});

	test("Stop gives the tree so far", async () => {
		const box = await start({ helper: mockHelper(20_000).agent });
		const stop = new AbortController();
		const running = scan(box, "/", { signal: stop.signal });
		setTimeout(() => stop.abort(), 50);
		const result = await running;
		expect(result.complete).toBe(false);
		expect(result.tree.name).toBe("/");
	});

	test("a scan that was stopped before it began does not start on the box", async () => {
		const { agent, asked } = mockHelper();
		const box = await start({ helper: agent });
		await expect(
			scan(box, "/", { signal: AbortSignal.abort() }),
		).rejects.toBeDefined();
		expect(asked).toEqual([]);
	});

	test("a box that does not stop is given up", async () => {
		const box = await start({
			helper: { call: () => new Promise(() => {}) },
		});
		const stop = new AbortController();
		const running = scan(box, "/", { signal: stop.signal, stopGraceMs: 50 });
		setTimeout(() => stop.abort(), 20);
		await expect(running).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("why the box's helper refused arrives, and what is not meant for the owner does not", async () => {
		let error: Error = new NeoError(
			"UNAVAILABLE",
			"A disk scan is already running",
		);
		const box = await start({
			helper: {
				call: async () => {
					throw error;
				},
			},
		});
		await expect(scan(box)).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "A disk scan is already running",
		});
		error = new Error("EACCES /secret/path");
		await expect(scan(box)).rejects.toSatisfy(
			(e: Error) => e instanceof NeoError && !e.message.includes("secret"),
		);
	});

	test("a lost connection fails the scan here and ends the walk there", async () => {
		let ended: AbortSignal | undefined;
		const box = await start({
			helper: {
				call: (_op, _args, opts) => {
					ended = opts.signal;
					opts.onProgress?.({ bytes: 1, entries: 1, folder: "/srv" });
					return new Promise(() => {});
				},
			},
		});
		const running = scan(box, "/", { onProgress: () => box.setAway(true) });
		await expect(running).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "The connection to box-2 was lost while it was scanned",
		});
		await vi.waitFor(() => expect(ended?.aborted).toBe(true));
	});

	test("without a helper the box says so", async () => {
		const box = await start({});
		await expect(scan(box)).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

describe("a box on another release", () => {
	test("an older agent is told as an update that is missing, not as an error", async () => {
		const box = await start({
			helper: mockHelper().agent,
			release: "0.9.0-old",
		});
		await expect(scan(box)).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "box-2 is being updated",
		});
	});

	test("an agent that does not know the operation too", async () => {
		const box = await start({
			agentOps: (real) => {
				const { "disk.scan": _gone, ...defs } = real.defs;
				return { ...real, defs: defs as typeof real.defs };
			},
		});
		await expect(scan(box)).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message:
				"box-2 runs an older neod that cannot scan its disks yet. Update it first.",
		});
	});
});

const leaf = (name: string, disk = 1): DiskNode => ({
	name,
	disk,
	size: disk,
	dir: false,
});
const answer = (tree: DiskNode, root = "/"): DiskScanResult => ({
	root,
	fsType: "ext4",
	device: "/dev/sda2",
	total: { disk: 1, size: 1 },
	files: 1,
	dirs: 1,
	unreadable: 0,
	skipped: [],
	complete: true,
	tree,
});
const rootOf = (children: DiskNode[], name = "/"): DiskNode => ({
	name,
	disk: 1,
	size: 1,
	dir: true,
	children,
});

describe("a box that was taken over", () => {
	/** A box whose `disk.scan` sends what `run` writes. */
	const evil = (run: (io: StreamIo) => Promise<void> | void) =>
		start({
			agentOps: (real) => ({
				...real,
				handlers: {
					...real.handlers,
					"disk.scan": async () => ({
						result: null,
						run: async (io: StreamIo) => {
							await run(io);
						},
					}),
				},
			}),
		});
	const line = (io: StreamIo, value: unknown) =>
		io.output.write(`${JSON.stringify(value)}\n`);
	/** Sends this as the packed result. */
	const packed = (value: unknown) => (io: StreamIo) => {
		const data = gzipSync(
			typeof value === "string" ? value : JSON.stringify(value),
		);
		line(io, { done: { bytes: data.length } });
		io.output.write(data);
	};
	const NOT_UNDERSTOOD = "box-2 sent a scan neod does not understand";
	const SILENT = "box-2 said nothing for too long while it was scanned";
	const LOST = "The connection to box-2 was lost while it was scanned";
	const refused = async (
		run: (io: StreamIo) => Promise<void> | void,
		opts: Partial<ScanOnBoxOptions> = {},
		message: string | null = NOT_UNDERSTOOD,
	) => {
		const box = await evil(run);
		const error = await scan(box, "/", opts).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(NeoError);
		if (message !== null) expect((error as NeoError).message).toBe(message);
		return error as NeoError;
	};

	test("a plain answer of this kind is taken (so the refusals below are about what they say)", async () => {
		const box = await evil(packed(answer(rootOf([leaf("a")]))));
		expect((await scan(box)).tree.children?.[0]?.name).toBe("a");
	});

	test("a line that is none of the protocol, or too long, ends it without repeating it", async () => {
		await refused((io) => void io.output.write("evil text\n"));
		await refused((io) => void line(io, { progress: { bytes: -1 } }));
		await refused((io) => void line(io, { hello: 1 }));
		await refused(
			(io) => void io.output.write(`${" ".repeat(1024 * 1024)}{}\n`),
		);
	});

	test("more bytes announced than allowed, more sent than announced, fewer sent than announced", async () => {
		await refused(
			(io) => void line(io, { done: { bytes: BOX_DISK_LIMITS.gzipBytes + 1 } }),
		);
		await refused((io) => {
			line(io, { done: { bytes: 10 } });
			io.output.write(Buffer.alloc(4096));
		});
		await refused(
			(io) => {
				line(io, { done: { bytes: 4096 } });
				io.output.write(Buffer.alloc(10));
			},
			{},
			LOST,
		);
	});

	test("a small file that unpacks to a large one, and one that is no gzip", async () => {
		const bomb = gzipSync(Buffer.alloc(64 * 2 ** 20, 0x20));
		expect(bomb.length).toBeLessThan(BOX_DISK_LIMITS.gzipBytes);
		await refused((io) => {
			line(io, { done: { bytes: bomb.length } });
			io.output.write(bomb);
		});
		await refused((io) => {
			line(io, { done: { bytes: 5 } });
			io.output.write("hello");
		});
		await refused(packed("{not json"));
	});

	test("too many nodes, and a tree deeper than a walk keeps", async () => {
		const many = rootOf(
			Array.from({ length: 50 }, (_, i) => ({
				...rootOf(
					Array.from({ length: 50 }, (_, j) => ({
						...rootOf(
							Array.from({ length: 24 }, (_, k) => leaf(`f${k}`)),
							`e${j}`,
						),
					})),
					`d${i}`,
				),
			})),
		);
		await refused(packed(answer(many)));

		const deep = (levels: number) => {
			let node = leaf("end");
			for (let i = 0; i < levels; i++) node = rootOf([node], `d${i}`);
			return rootOf([node]);
		};
		await refused(packed(answer(deep(1000))));
		const box = await evil(packed(answer(deep(DISK_MAX_DEPTH - 2))));
		await scan(box);
	});

	test("the answer for another root is not taken, nor a tree that is named otherwise, nor a name that is a path or no text", async () => {
		await refused(packed(answer(rootOf([], "/srv"), "/srv")));
		await refused(packed(answer(rootOf([], "/srv"))));
		await refused(packed(answer(rootOf([]), "/srv")));
		await refused(packed(answer(rootOf([leaf("../../etc")]))));
		await refused(packed(answer(rootOf([leaf("half \ud800")]))));
	});

	test("silence ends it", async () => {
		await refused(() => new Promise(() => {}), { silenceMs: 60 }, SILENT);
	});

	test("bytes that never come end it too", async () => {
		await refused(
			(io) => {
				line(io, { done: { bytes: 100 } });
				return new Promise(() => {});
			},
			{ silenceMs: 60 },
			SILENT,
		);
	});

	test("progress without an end: few are taken, and it is over after a while", async () => {
		const progress = { progress: { bytes: 1, entries: 1, folder: "/" } };
		let taken = 0;
		await refused(
			async (io) => {
				for (let i = 0; i < BOX_DISK_LIMITS.progressLines + 10; i++) {
					if (io.signal.aborted) return;
					if (!line(io, progress))
						await once(io.output, "drain", { signal: io.signal }).catch(
							() => undefined,
						);
				}
				await new Promise(() => {});
			},
			{ onProgress: () => (taken += 1) },
		);
		expect(taken).toBeLessThan(1000);

		// a line now and then: the clock ends it
		await refused(
			async (io) => {
				while (!io.signal.aborted) {
					line(io, progress);
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
			},
			{ silenceMs: 5_000, maxMs: 100 },
			"The scan of box-2 took too long",
		);
	});

	test("what it says about a failure is one short plain line", async () => {
		const error = await refused(
			(io) =>
				void line(io, {
					failed: { code: "INTERNAL", message: "a\u001b[31m\u202eb\nc" },
				}),
			{},
			null,
		);
		expect(error.message).toMatch(/^[\x20-\x7e]+$/);
	});
});
