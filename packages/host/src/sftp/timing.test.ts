/**
 * Time limits, on a server played by hand with a fake clock: a slow link that keeps sending is never cut, a silent server is,
 * a single request that is left out is not waited for for ever, and a server that is busy writing a large file to disk gets the
 * time for that.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { encodeResponse, FX, FXP, type SftpRequest } from "./packets.js";
import {
	collect,
	pattern,
	type Scripted,
	scripted,
	settle,
} from "./test-support.js";

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
	vi.useRealTimers();
});

const CHUNK = 32 * 1024;
const HANDLE = Buffer.from("h1");

const tick = async (ms: number): Promise<void> => {
	await vi.advanceTimersByTimeAsync(ms);
	await settle();
};
/** Watches a promise without waiting for it. */
const watch = <T>(p: Promise<T>) => {
	const state: { value?: T; error?: unknown; done: boolean } = { done: false };
	p.then(
		(value) => {
			state.value = value;
			state.done = true;
		},
		(error: unknown) => {
			state.error = error;
			state.done = true;
		},
	);
	return state;
};
const ok = (s: Scripted, id: number) =>
	s.send({ type: FXP.STATUS, id, code: FX.OK, message: "", lang: "" });
const attrs = (id: number) =>
	({ type: FXP.ATTRS, id, attrs: { size: 1 } }) as const;
/** The one request that arrived, which must be of this type. */
const only = (s: Scripted, type: SftpRequest["type"]) => {
	const got = s.take();
	expect(got.map((r) => r.type)).toEqual([type]);
	const [req] = got;
	if (!req) throw new Error("no request");
	return req;
};

/** A write stream that is open on the server and has one small write answered; `end()` was called. */
const upload = async (s: Scripted) => {
	const stream = s.client.createWriteStream("/up", { exclusive: true });
	const finished = watch(
		new Promise<void>((resolve, reject) => {
			stream.once("finish", resolve);
			stream.once("error", reject);
		}),
	);
	stream.end(Buffer.from("data"));
	await settle();
	await s.send({
		type: FXP.HANDLE,
		id: only(s, FXP.OPEN).id,
		handle: HANDLE,
	});
	await ok(s, only(s, FXP.WRITE).id);
	return { stream, finished };
};

describe("a slow link is not cut", () => {
	test("a download that gets one answer every 20 s arrives in full", async () => {
		const s = await scripted();
		const total = 16 * CHUNK;
		const data = pattern(total);
		const got = watch(
			collect(
				s.client.createReadStream("/f", { end: total - 1, maxBytes: total }),
			),
		);
		await settle();
		await s.send({
			type: FXP.HANDLE,
			id: only(s, FXP.OPEN).id,
			handle: HANDLE,
		});
		const reads = s.take();
		expect(reads).toHaveLength(16);
		for (const r of reads) {
			if (r.type !== FXP.READ) throw new Error("not a read");
			await tick(20_000);
			await s.send({
				type: FXP.DATA,
				id: r.id,
				data: data.subarray(r.offset, r.offset + r.length),
			});
		}
		await ok(s, only(s, FXP.CLOSE).id);
		expect(got.error).toBeUndefined();
		expect(got.value?.equals(data)).toBe(true);
		expect(s.client.alive).toBe(true);
	});

	test("an upload whose writes are acknowledged one every 20 s finishes", async () => {
		const s = await scripted();
		const stream = s.client.createWriteStream("/up", { exclusive: true });
		const finished = watch(
			new Promise<boolean>((resolve, reject) => {
				stream.once("finish", () => resolve(true));
				stream.once("error", reject);
			}),
		);
		stream.end(pattern(16 * CHUNK));
		await settle();
		await s.send({
			type: FXP.HANDLE,
			id: only(s, FXP.OPEN).id,
			handle: HANDLE,
		});
		const writes = s.take();
		expect(writes).toHaveLength(16);
		for (const w of writes) {
			await tick(20_000);
			await ok(s, w.id);
		}
		await ok(s, only(s, FXP.EXTENDED).id);
		await ok(s, only(s, FXP.CLOSE).id);
		expect(finished.error).toBeUndefined();
		expect(finished.value).toBe(true);
	});

	test("one packet that trickles in for longer than the limit is accepted", async () => {
		const s = await scripted();
		const stat = watch(s.client.stat("/f"));
		await settle();
		const answer = encodeResponse(attrs(only(s, FXP.STAT).id));
		// Six pieces, 20 s apart: two minutes for one packet.
		const piece = Math.ceil(answer.length / 6);
		for (let pos = 0; pos < answer.length; pos += piece) {
			await tick(20_000);
			await s.raw(answer.subarray(pos, pos + piece));
		}
		expect(stat.error).toBeUndefined();
		expect(stat.value).toMatchObject({ size: 1 });
	});

	test("the limit counts from the last answer, not from when a request was sent", async () => {
		const s = await scripted();
		const first = watch(s.client.stat("/a"));
		const second = watch(s.client.stat("/b"));
		await settle();
		const [a, b] = s.take();
		await tick(25_000);
		await s.send(attrs(a?.id ?? 0));
		await tick(25_000);
		expect(second.done).toBe(false);
		await s.send(attrs(b?.id ?? 0));
		expect(first.value).toMatchObject({ size: 1 });
		expect(second.value).toMatchObject({ size: 1 });
	});
});

describe("a silent server is cut", () => {
	test("a drip of one byte every 29 s does not hold a request for more than 5 minutes", async () => {
		const s = await scripted();
		const stat = watch(s.client.stat("/f"));
		await settle();
		// The start of a packet of 1000 bytes that never gets complete.
		await s.raw(Buffer.from([0, 0, 3, 232]));
		for (let i = 0; i < 10; i++) {
			await tick(29_000);
			await s.raw(Buffer.from([0]));
		}
		expect(stat.done).toBe(false);
		await tick(10_000);
		expect(stat.error).toMatchObject({ reason: "timeout" });
		expect(s.client.alive).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("after exactly 30 s without a byte", async () => {
		const s = await scripted();
		const stat = watch(s.client.stat("/f"));
		await tick(29_999);
		expect(stat.done).toBe(false);
		await tick(1);
		expect(stat.error).toMatchObject({
			reason: "timeout",
			message: "web-02 did not answer in time",
		});
		expect(s.client.alive).toBe(false);
	});

	test("new requests do not push the limit back", async () => {
		const s = await scripted();
		const calls = [watch(s.client.stat("/a"))];
		for (let i = 0; i < 2; i++) {
			await tick(10_000);
			calls.push(watch(s.client.stat("/b")));
		}
		await tick(10_000);
		for (const c of calls) expect(c.error).toMatchObject({ reason: "timeout" });
	});

	test("with nothing asked there is no timer, and nothing ends", async () => {
		const s = await scripted();
		const stat = watch(s.client.stat("/f"));
		await settle();
		await s.send(attrs(only(s, FXP.STAT).id));
		expect(stat.done).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
		await tick(3_600_000);
		expect(s.client.alive).toBe(true);
	});

	test("a request that is left out while others are answered ends after 5 minutes", async () => {
		const s = await scripted();
		const forgotten = watch(s.client.stat("/forgotten"));
		await settle();
		s.take();
		// 14 other calls, one every 20 s, all answered.
		for (let i = 0; i < 14; i++) {
			await tick(20_000);
			const other = watch(s.client.stat("/other"));
			await settle();
			await s.send(attrs(only(s, FXP.STAT).id));
			expect(other.done).toBe(true);
		}
		await tick(19_999);
		expect(forgotten.done).toBe(false);
		await tick(1);
		expect(forgotten.error).toMatchObject({ reason: "timeout" });
		expect(s.client.alive).toBe(false);
	});
});

describe("a server that is busy writing a file to disk", () => {
	test("may take minutes for fsync and for the close", async () => {
		const s = await scripted();
		const { finished } = await upload(s);
		const fsync = only(s, FXP.EXTENDED);
		await tick(240_000);
		await ok(s, fsync.id);
		const close = only(s, FXP.CLOSE);
		await tick(240_000);
		await ok(s, close.id);
		expect(finished.error).toBeUndefined();
		expect(finished.done).toBe(true);
		expect(s.client.alive).toBe(true);
	});

	test("may take long for the close when it offers no fsync", async () => {
		const s = await scripted({}, []);
		const { finished } = await upload(s);
		const close = only(s, FXP.CLOSE);
		await tick(45_000);
		await ok(s, close.id);
		expect(finished.error).toBeUndefined();
		expect(finished.done).toBe(true);
	});

	test("may take long for the close of an upload that was given up", async () => {
		const s = await scripted();
		const stream = s.client.createWriteStream("/up", { exclusive: true });
		await settle();
		await s.send({
			type: FXP.HANDLE,
			id: only(s, FXP.OPEN).id,
			handle: HANDLE,
		});
		stream.destroy();
		await settle();
		const close = only(s, FXP.CLOSE);
		await tick(45_000);
		await ok(s, close.id);
		expect(s.client.alive).toBe(true);
	});

	test("but not for ever: an fsync that never comes back ends after 5 minutes", async () => {
		const s = await scripted();
		const { finished } = await upload(s);
		await tick(299_999);
		expect(finished.done).toBe(false);
		await tick(1);
		expect(finished.error).toMatchObject({ reason: "timeout" });
		expect(s.client.alive).toBe(false);
	});

	test("calls queued behind the fsync wait with it, and the limit goes back to 30 s afterwards", async () => {
		const s = await scripted();
		const { finished } = await upload(s);
		const fsync = only(s, FXP.EXTENDED);
		const stat = watch(s.client.stat("/f"));
		await settle();
		const behind = only(s, FXP.STAT);
		await tick(90_000);
		expect(stat.done).toBe(false);
		await ok(s, fsync.id);
		await s.send(attrs(behind.id));
		await ok(s, only(s, FXP.CLOSE).id);
		expect(stat.value).toMatchObject({ size: 1 });
		expect(finished.error).toBeUndefined();
		const later = watch(s.client.stat("/f"));
		await tick(30_000);
		expect(later.error).toMatchObject({ reason: "timeout" });
	});
});
