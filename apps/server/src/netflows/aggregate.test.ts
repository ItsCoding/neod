import { describe, expect, test } from "vitest";
import { Aggregator, type Observed } from "./aggregate.js";
import { MAX_ROWS_PER_MESSAGE } from "./ipc.js";

const obs = (over: Partial<Observed> = {}): Observed => ({
	proto: "tcp",
	src: "172.21.0.2",
	dst: "140.82.121.4",
	dport: 443,
	rsrc: "140.82.121.4",
	rdst: "172.21.0.2",
	mark: 0,
	bytesOrig: 100,
	bytesReply: 1000,
	flows: 1,
	ts: 1_000,
	...over,
});

describe("Aggregator", () => {
	test("flows of the same tuple add up in one row; the time range grows", () => {
		const a = new Aggregator(0);
		a.add(obs({ ts: 1_000 }));
		a.add(obs({ ts: 3_000, bytesOrig: 50, bytesReply: 500 }));
		const w = a.flush(5_000);
		expect(w?.rows).toHaveLength(1);
		expect(w?.rows[0]).toMatchObject({
			bytesOrig: 150,
			bytesReply: 1500,
			flows: 2,
			firstTs: 1_000,
			lastTs: 3_000,
		});
		expect(w?.window).toBe(0);
	});

	test("another destination, port or mark is another row", () => {
		const a = new Aggregator(0);
		a.add(obs());
		a.add(obs({ dst: "1.1.1.1" }));
		a.add(obs({ dport: 80 }));
		a.add(obs({ mark: 0x11 }));
		expect(a.flush(1)?.rows).toHaveLength(4);
	});

	test("a window with nothing in it flushes to null, the next window starts at the flush", () => {
		const a = new Aggregator(0);
		expect(a.flush(5_000)).toBeNull();
		a.add(obs());
		expect(a.flush(10_000)?.window).toBe(5_000);
		expect(a.windowStart).toBe(10_000);
	});

	test("a lossy window says so, even with no rows, and the next one is clean", () => {
		const a = new Aggregator(0);
		a.markLossy();
		expect(a.flush(1)).toMatchObject({ lossy: true, rows: [] });
		a.add(obs());
		expect(a.flush(2)?.lossy).toBe(false);
	});

	test("keys beyond the cap fold into one 'other' row per source and mark, and are counted", () => {
		const a = new Aggregator(0, 3);
		for (let i = 0; i < 10; i++) a.add(obs({ dst: `8.8.8.${i}` }));
		const w = a.flush(1);
		const other = w?.rows.filter((r) => r.proto === "other") ?? [];
		expect(w?.rows.filter((r) => r.proto !== "other")).toHaveLength(3);
		expect(other).toHaveLength(1);
		expect(other[0]).toMatchObject({
			src: "172.21.0.2",
			dst: "",
			flows: 7,
			bytesOrig: 700,
			bytesReply: 7000,
		});
		expect(a.overflowed).toBe(7);
		// no bytes are lost in the fold
		const total = (w?.rows ?? []).reduce((s, r) => s + r.bytesReply, 0);
		expect(total).toBe(10_000);
	});

	test("a flood of sources cannot grow the window without bound", () => {
		const a = new Aggregator(0, 10);
		for (let i = 0; i < 1000; i++)
			a.add(
				obs({
					src: `10.0.${i >> 8}.${i & 255}`,
					dst: `9.9.${i >> 8}.${i & 255}`,
				}),
			);
		const w = a.flush(1);
		expect(w?.rows.length).toBeLessThanOrEqual(10 + 1 + 10 / 10 + 1);
		expect((w?.rows ?? []).reduce((s, r) => s + r.flows, 0)).toBe(1000);
	});

	test("chunks keep each message under the row limit of the protocol", () => {
		const a = new Aggregator(0);
		for (let i = 0; i < MAX_ROWS_PER_MESSAGE * 2 + 5; i++)
			a.add(obs({ dport: i + 1 }));
		const w = a.flush(1);
		const chunks = w ? Aggregator.chunks(w) : [];
		expect(chunks).toHaveLength(3);
		expect(chunks.every((c) => c.rows.length <= MAX_ROWS_PER_MESSAGE)).toBe(
			true,
		);
		expect(chunks.reduce((s, c) => s + c.rows.length, 0)).toBe(
			MAX_ROWS_PER_MESSAGE * 2 + 5,
		);
	});
});
