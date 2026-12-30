import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import type { SpawnStream } from "../ports.js";
import { followDocker } from "./follow.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
let nano = 0;
const line = (Action: string, id: string, Type = "container") =>
	`${JSON.stringify({ Type, Action, Actor: { ID: id }, timeNano: 1_762_244_400_000_000_000 + ++nano * 1_000_000 })}\n`;

/** Docker with this in its memory. The live stream tells that first, unless `silent`. */
function daemon(memory: string, o: { silent?: boolean } = {}) {
	let now: string | null = memory;
	const out = new PassThrough();
	const seen = { asked: [] as string[][], opened: [] as string[][], kills: 0 };
	let exit: (code: number | null) => void = () => {};
	const open = (args: string[]): ReturnType<SpawnStream> => {
		seen.opened.push(args);
		if (!o.silent) out.write(memory);
		return {
			stdout: out,
			stderr: new PassThrough(),
			kill() {
				seen.kills += 1;
				exit(null);
			},
			onExit(cb) {
				exit = cb;
			},
		};
	};
	const follow = () =>
		followDocker({
			run: async (args) => {
				seen.asked.push(args);
				if (now === null) throw new Error("no answer");
				return now;
			},
			open,
			waitMs: 60,
		});
	const remember = (text: string | null) => {
		now = text;
	};
	return { seen, out, follow, remember, exit: () => exit(1) };
}

describe("followDocker", () => {
	test("a start from before is not a new one, and one that comes later is", async () => {
		const d = daemon(line("start", A) + line("start", B));
		const f = await d.follow();
		expect([f.started(A), f.started(B)]).toEqual([false, false]);
		d.out.write(line("start", B) + line("destroy", A) + line("destroy", B));
		expect(await f.toldRemoved([A, B])).toBe(true);
		expect([f.started(A), f.started(B)]).toEqual([false, true]);
	});

	test("a start between the look at the past and the stream counts", async () => {
		const d = daemon(line("create", A));
		d.out.write(line("start", A));
		expect((await d.follow()).started(A)).toBe(true);
	});

	test("it asks for the whole past and then for all that follows, without a filter", async () => {
		const d = daemon(line("create", A));
		(await d.follow()).stop();
		const since = ["events", "--since", "1970-01-01T00:00:01Z"];
		expect(d.seen.asked[0]?.slice(0, 4)).toEqual([...since, "--until"]);
		expect(d.seen.opened).toEqual([[...since, "--format", "{{json .}}"]]);
		expect(d.seen.kills).toBe(1);
	});

	test("it waits for a removal that is told later, also in pieces", async () => {
		const d = daemon(line("create", A));
		const f = await d.follow();
		const told = f.toldRemoved([A]);
		const text = line("start", A) + line("destroy", A);
		d.out.write(text.slice(0, 40));
		setTimeout(() => d.out.write(text.slice(40)), 10);
		expect(await told).toBe(true);
		expect(f.started(A)).toBe(true);
	});

	test("a removal that is not told in time, or a thing of another kind with that id: false", async () => {
		const d = daemon(line("create", A));
		const f = await d.follow();
		d.out.write(line("destroy", A, "volume") + line("destroy", B));
		expect(await f.toldRemoved([A])).toBe(false);
		expect(await f.toldRemoved([B])).toBe(true);
	});

	test("Docker stops telling: false, also for what was told before, and at once for who waits", async () => {
		const d = daemon(line("create", A));
		const f = await d.follow();
		d.out.write(line("destroy", A));
		expect(await f.toldRemoved([A])).toBe(true);
		const waiting = f.toldRemoved([B]);
		d.exit();
		expect(await waiting).toBe(false);
		expect(await f.toldRemoved([A])).toBe(false);
	});

	test("its output ends while the client lives: the client is ended, once", async () => {
		const d = daemon(line("create", A));
		const f = await d.follow();
		d.out.end();
		expect(await f.toldRemoved([A])).toBe(false);
		expect(d.seen.kills).toBe(1);
		f.stop();
		expect(d.seen.kills).toBe(1);
	});

	test("nothing comes, or no event: it is not taken for an answer, and the client is ended", async () => {
		const quiet = daemon(line("create", A) + line("destroy", A), {
			silent: true,
		});
		const f = await quiet.follow();
		expect(quiet.seen.kills).toBe(1);
		expect(await f.toldRemoved([A])).toBe(false);
		const odd = daemon("Error response from daemon\n");
		expect(await (await odd.follow()).toldRemoved([])).toBe(false);
	});

	test("Docker was started anew: the starts it remembers since then are asked for, the old ones do not count", async () => {
		const first = line("start", A);
		const d = daemon(first);
		const f = await d.follow();
		d.exit();
		d.remember(first + line("start", B));
		expect(await f.toldRemoved([A, B])).toBe(false);
		expect([f.started(A), f.started(B)]).toEqual([false, true]);
	});

	test("Docker cannot be asked: that is an error", async () => {
		const d = daemon("");
		d.remember(null);
		await expect(d.follow()).rejects.toThrow("no answer");
		expect(d.seen.opened).toEqual([]);
	});
});
