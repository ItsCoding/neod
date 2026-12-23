/**
 * The life of a handle, on a server that does with handle numbers what OpenSSH's `sftp-server` does: requests are served in the
 * order they were sent, and the number of a closed handle goes to the very next OPEN. A request that still names it then acts on
 * another file. So for every moment a transfer can be given up, the whole list of packets is compared: one CLOSE, and nothing
 * for that handle after it.
 */
import { once } from "node:events";
import { addAbortSignal, type Readable, type Writable } from "node:stream";
import { describe, expect, test } from "vitest";
import { FX, FXP, type SftpRequest } from "./packets.js";
import { ANY, pattern, scripted, settle } from "./test-support.js";

const CHUNK = 32 * 1024;

type Request = SftpRequest & { id: number };

/** One line per packet. Writes and reads are named by the number of their 32 KiB piece. */
const label = (r: Request): string => {
	switch (r.type) {
		case FXP.OPEN:
			return `OPEN ${r.path}`;
		case FXP.OPENDIR:
			return `OPENDIR ${r.path}`;
		case FXP.CLOSE:
			return `CLOSE ${r.handle}`;
		case FXP.READ:
			return `READ ${r.handle}#${Math.floor(r.offset / CHUNK)}`;
		case FXP.WRITE:
			return `WRITE ${r.handle}#${r.offset / CHUNK}`;
		case FXP.READDIR:
			return `READDIR ${r.handle}`;
		case FXP.EXTENDED:
			return `FSYNC ${r.data.subarray(4)}`;
		default:
			return `type ${r.type}`;
	}
};
const writes = (handle: string, count: number): string[] =>
	Array.from({ length: count }, (_, i) => `WRITE ${handle}#${i}`);
const reads = (handle: string, count: number): string[] =>
	Array.from({ length: count }, (_, i) => `READ ${handle}#${i}`);

async function openssh(o: { readCap?: number; names?: boolean } = {}) {
	const s = await scripted();
	/** Every packet of the client, in the order it was sent. */
	const wire: string[] = [];
	const queue: Request[] = [];
	const free: number[] = [];
	let count = 0;

	const arrived = async (): Promise<void> => {
		await settle();
		for (const r of s.take()) {
			wire.push(label(r));
			queue.push(r);
		}
	};
	const status = (id: number, code: number): Promise<void> =>
		s.send({ type: FXP.STATUS, id, code, message: "", lang: "" });
	const answer = (r: Request): Promise<void> => {
		switch (r.type) {
			case FXP.OPEN:
			case FXP.OPENDIR:
				return s.send({
					type: FXP.HANDLE,
					id: r.id,
					handle: Buffer.from(`h${free.pop() ?? count++}`),
				});
			case FXP.CLOSE:
				free.push(Number(r.handle.toString().slice(1)));
				return status(r.id, FX.OK);
			case FXP.READ:
				return s.send({
					type: FXP.DATA,
					id: r.id,
					data: Buffer.alloc(Math.min(r.length, o.readCap ?? r.length)),
				});
			case FXP.READDIR:
				if (!o.names) return status(r.id, FX.EOF);
				return s.send({
					type: FXP.NAME,
					id: r.id,
					entries: [
						{
							filename: Buffer.from("f"),
							longname: Buffer.alloc(0),
							attrs: {},
						},
					],
				});
			default:
				return status(r.id, FX.OK);
		}
	};
	const next = async (): Promise<Request> => {
		await arrived();
		const r = queue.shift();
		if (!r) throw new Error("nothing to serve");
		return r;
	};
	/** Serves the next `n` requests, in order. */
	const serve = async (n = 1): Promise<void> => {
		for (let i = 0; i < n; i++) await answer(await next());
		await arrived();
	};
	/** Serves until the client asks nothing more. */
	const serveAll = async (): Promise<void> => {
		for (;;) {
			await arrived();
			const r = queue.shift();
			if (!r) return;
			await answer(r);
		}
	};
	/** Refuses the next request. */
	const refuse = async (): Promise<void> => {
		await status((await next()).id, FX.FAILURE);
		await arrived();
	};
	return { s, c: s.client, wire, arrived, serve, serveAll, refuse };
}
type Server = Awaited<ReturnType<typeof openssh>>;

/** What a stream emitted until now. */
const events = (stream: Readable | Writable) => {
	const seen = { finish: 0, error: 0, close: 0 };
	stream.on("finish", () => seen.finish++);
	stream.on("error", () => seen.error++);
	stream.on("close", () => seen.close++);
	return seen;
};

/** Another file, opened right after the cancel: it gets the number that was just freed. */
const bystander = (t: Server): void => {
	t.c.createWriteStream("/b", { exclusive: true }).on("error", () => undefined);
};

describe("an upload that is given up", () => {
	const BIG = pattern(40 * CHUNK);
	const SMALL = pattern(CHUNK);
	const moments: Array<{
		moment: string;
		data: Buffer;
		cancel: (t: Server, up: Writable) => Promise<void>;
		wire: string[];
	}> = [
		{
			moment: "before the open is answered",
			data: SMALL,
			cancel: async (t, up) => {
				await t.arrived();
				up.destroy();
				bystander(t);
			},
			wire: ["OPEN /a", "OPEN /b", "CLOSE h0"],
		},
		{
			moment: "in a large write with a full window",
			data: BIG,
			cancel: async (t, up) => {
				await t.serve();
				up.destroy();
				bystander(t);
			},
			wire: ["OPEN /a", ...writes("h0", 16), "CLOSE h0", "OPEN /b"],
		},
		{
			moment: "in a large write after some answers",
			data: BIG,
			cancel: async (t, up) => {
				await t.serve(4);
				up.destroy();
				bystander(t);
			},
			wire: ["OPEN /a", ...writes("h0", 19), "CLOSE h0", "OPEN /b"],
		},
		{
			moment:
				"in a large write with a partly filled window (ssh takes no more)",
			data: BIG,
			cancel: async (t, up) => {
				await t.arrived();
				t.s.stdin.pause();
				await t.serve();
				up.destroy();
				await settle();
				t.s.stdin.resume();
				bystander(t);
			},
			// Three writes fit into the stream towards the server before it takes no more; the window has room for 16.
			wire: ["OPEN /a", ...writes("h0", 3), "CLOSE h0", "OPEN /b"],
		},
		{
			moment: "while the last writes are on their way",
			data: SMALL,
			cancel: async (t, up) => {
				await t.serve();
				up.destroy();
				bystander(t);
			},
			wire: ["OPEN /a", "WRITE h0#0", "CLOSE h0", "OPEN /b"],
		},
		{
			moment: "during fsync",
			data: SMALL,
			cancel: async (t, up) => {
				await t.serve(2);
				up.destroy();
				bystander(t);
			},
			wire: ["OPEN /a", "WRITE h0#0", "FSYNC h0", "CLOSE h0", "OPEN /b"],
		},
		{
			moment: "during the normal close",
			data: SMALL,
			cancel: async (t, up) => {
				await t.serve(3);
				up.destroy();
				bystander(t);
			},
			wire: ["OPEN /a", "WRITE h0#0", "FSYNC h0", "CLOSE h0", "OPEN /b"],
		},
		{
			moment: "twice, in a large write",
			data: BIG,
			cancel: async (t, up) => {
				await t.serve();
				up.destroy();
				up.destroy();
				await settle();
				up.destroy(new Error("again"));
				bystander(t);
			},
			wire: ["OPEN /a", ...writes("h0", 16), "CLOSE h0", "OPEN /b"],
		},
		{
			moment: "because the server refused one write",
			data: BIG,
			cancel: async (t) => {
				await t.serve();
				await t.refuse();
				bystander(t);
			},
			wire: ["OPEN /a", ...writes("h0", 16), "CLOSE h0", "OPEN /b"],
		},
	];

	test.each(moments)("$moment", async ({ data, cancel, wire }) => {
		const t = await openssh();
		const up = t.c.createWriteStream("/a", { exclusive: true });
		const seen = events(up);
		up.end(data);
		await cancel(t, up);
		await t.serveAll();
		expect(t.wire).toEqual(wire);
		expect(seen.finish).toBe(0);
		expect(seen.close).toBe(1);
		expect(t.c.alive).toBe(true);
		t.c.close();
	});

	test("given up in a large write without an error, it does not report one of its own", async () => {
		const t = await openssh();
		const up = t.c.createWriteStream("/a", { exclusive: true });
		const seen = events(up);
		up.end(BIG);
		await t.serve();
		up.destroy();
		await t.serveAll();
		expect(up.errored).toBeNull();
		expect(seen.error).toBe(0);
		t.c.close();
	});

	test("an upload that is not given up closes once, as its last request", async () => {
		const t = await openssh();
		const up = t.c.createWriteStream("/a", { exclusive: true });
		const seen = events(up);
		up.end(SMALL);
		await t.serveAll();
		expect(t.wire).toEqual(["OPEN /a", "WRITE h0#0", "FSYNC h0", "CLOSE h0"]);
		expect(seen).toEqual({ finish: 1, error: 0, close: 1 });
		t.c.close();
	});

	test("because the connection ends: nothing more is sent", async () => {
		const t = await openssh();
		const up = t.c.createWriteStream("/a", { exclusive: true });
		const seen = events(up);
		up.end(BIG);
		await t.serve();
		t.c.close();
		up.destroy();
		await t.arrived();
		expect(t.wire).toEqual(["OPEN /a", ...writes("h0", 16)]);
		expect(seen.finish).toBe(0);
		expect(seen.close).toBe(1);
	});
});

describe("a transfer cancelled before it could open anything", () => {
	const cancels: Array<[string, (stream: Readable | Writable) => void]> = [
		["destroyed in the tick it was created", (stream) => stream.destroy()],
		[
			"given a signal that has aborted already",
			(stream) => addAbortSignal(AbortSignal.abort(), stream),
		],
	];
	// Without `exclusive` the OPEN truncates: sent for a cancelled upload, it would empty the target.
	const transfers: Array<[string, (t: Server) => Readable | Writable]> = [
		["upload", (t) => t.c.createWriteStream("/a", { exclusive: false })],
		["download", (t) => t.c.createReadStream("/a", ANY)],
	];

	describe.each(transfers)("%s", (_kind, create) => {
		test.each(cancels)("%s: nothing is sent", async (_how, cancel) => {
			const t = await openssh();
			const stream = create(t);
			const seen = events(stream);
			cancel(stream);
			await t.serveAll();
			expect(t.wire).toEqual([]);
			expect(seen.close).toBe(1);
			expect(seen.finish).toBe(0);
			expect(t.c.alive).toBe(true);
			t.c.close();
		});
	});
});

describe("a download that is given up", () => {
	const moments: Array<{
		moment: string;
		readCap?: number;
		cancel: (t: Server, down: Readable) => Promise<void>;
		wire: string[];
	}> = [
		{
			moment: "before the open is answered",
			cancel: async (t, down) => {
				await t.arrived();
				down.destroy();
				bystander(t);
			},
			wire: ["OPEN /a", "OPEN /b", "CLOSE h0"],
		},
		{
			moment: "with reads on their way",
			cancel: async (t, down) => {
				await t.serve();
				down.destroy();
				bystander(t);
			},
			wire: ["OPEN /a", ...reads("h0", 16), "CLOSE h0", "OPEN /b"],
		},
		{
			moment: "with short answers still to come",
			readCap: 100,
			cancel: async (t, down) => {
				await t.serve();
				down.destroy();
				bystander(t);
			},
			wire: ["OPEN /a", ...reads("h0", 16), "CLOSE h0", "OPEN /b"],
		},
		{
			moment: "twice",
			cancel: async (t, down) => {
				await t.serve();
				down.destroy();
				down.destroy();
				await settle();
				down.destroy(new Error("again"));
				bystander(t);
			},
			wire: ["OPEN /a", ...reads("h0", 16), "CLOSE h0", "OPEN /b"],
		},
	];

	test.each(moments)("$moment", async ({ readCap, cancel, wire }) => {
		const t = await openssh({ readCap });
		const down = t.c.createReadStream("/a", ANY);
		const seen = events(down);
		await cancel(t, down);
		await t.serveAll();
		expect(t.wire).toEqual(wire);
		expect(seen.close).toBe(1);
		expect(t.c.alive).toBe(true);
		t.c.close();
	});

	test("after it has all it needs, when the caller destroys it too", async () => {
		const t = await openssh();
		const down = t.c.createReadStream("/a", { ...ANY, end: CHUNK - 1 });
		const closed = once(down, "close");
		down.resume();
		await t.serve(2);
		down.destroy();
		await t.serveAll();
		await closed;
		bystander(t);
		await t.serveAll();
		expect(t.wire).toEqual(["OPEN /a", "READ h0#0", "CLOSE h0", "OPEN /b"]);
		t.c.close();
	});

	test("because the connection ends: nothing more is sent", async () => {
		const t = await openssh();
		const down = t.c.createReadStream("/a", ANY);
		const seen = events(down);
		await t.serve();
		t.c.close();
		down.destroy();
		await t.arrived();
		expect(t.wire).toEqual(["OPEN /a", ...reads("h0", 16)]);
		expect(seen.close).toBe(1);
	});
});

describe("a listing that is given up", () => {
	const list = (t: Server, stop: AbortSignal) =>
		t.c.readdir("/a", { maxEntries: 10, signal: stop }).then(
			() => "listed",
			(err: Error) => err.name,
		);

	test("before the open is answered", async () => {
		const t = await openssh();
		const stop = new AbortController();
		const listing = list(t, stop.signal);
		await t.arrived();
		stop.abort();
		bystander(t);
		await t.serveAll();
		expect(await listing).toBe("AbortError");
		expect(t.wire).toEqual(["OPENDIR /a", "OPEN /b", "CLOSE h0"]);
		t.c.close();
	});

	test("while names are on their way", async () => {
		const t = await openssh({ names: true });
		const stop = new AbortController();
		const listing = list(t, stop.signal);
		await t.serve();
		stop.abort();
		stop.abort();
		await t.serveAll();
		expect(await listing).toBe("AbortError");
		bystander(t);
		await t.serveAll();
		expect(t.wire).toEqual(["OPENDIR /a", "READDIR h0", "CLOSE h0", "OPEN /b"]);
		t.c.close();
	});

	test("because the connection ends: nothing more is sent", async () => {
		const t = await openssh();
		const listing = list(t, new AbortController().signal);
		await t.serve();
		t.c.close();
		expect(await listing).toBe("SftpConnectionError");
		await t.arrived();
		expect(t.wire).toEqual(["OPENDIR /a", "READDIR h0"]);
	});
});

describe("the cap on requests and the CLOSE", () => {
	test("a CLOSE is sent although 256 requests wait; anything else is refused", async () => {
		const t = await openssh();
		const downs = Array.from({ length: 16 }, () => {
			const down = t.c.createReadStream("/a", ANY);
			down.on("error", () => undefined);
			return down;
		});
		await t.serve(16);
		expect(t.wire).toHaveLength(16 + 256);
		await expect(t.c.stat("/x")).rejects.toMatchObject({ reason: "busy" });
		downs[3]?.destroy();
		await t.arrived();
		expect(t.wire.slice(16 + 256)).toEqual(["CLOSE h3"]);
		t.c.close();
	});

	test("a file whose CLOSE is not answered yet still counts as open, so that waiting CLOSEs are bounded", async () => {
		const t = await openssh();
		const open = () => {
			const up = t.c.createWriteStream("/a", { exclusive: true });
			up.on("error", () => undefined);
			return up;
		};
		const ups = Array.from({ length: 16 }, open);
		await t.serve(16);
		ups[0]?.destroy();
		await t.arrived();
		const [error] = await once(open(), "error");
		expect(error).toMatchObject({ reason: "busy" });
		await t.serveAll();
		open();
		await t.serveAll();
		expect(t.wire.slice(16)).toEqual(["CLOSE h0", "OPEN /a"]);
		t.c.close();
	});
});
