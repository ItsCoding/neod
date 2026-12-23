import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { type AwayWait, whileAway } from "./on-box.js";

const wait = (): AwayWait & { slept: number } => {
	const w = {
		maxMs: 1000,
		pollMs: 10,
		slept: 0,
		now: () => w.slept,
		sleep: async (ms: number) => {
			w.slept += ms;
		},
	};
	return w;
};

describe("whileAway", () => {
	test("asks again while the box answers UNAVAILABLE and returns when it answers", async () => {
		const w = wait();
		let calls = 0;
		const out = await whileAway(async () => {
			calls += 1;
			if (calls < 3) throw new NeoError("UNAVAILABLE", "box 2 is offline");
			return "done";
		}, w);
		expect(out).toBe("done");
		expect(calls).toBe(3);
	});

	test("gives up with the last error when the box does not come back in time", async () => {
		const w = wait();
		await expect(
			whileAway(async () => {
				throw new NeoError("UNAVAILABLE", "box 2 is offline");
			}, w),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(w.slept).toBeGreaterThanOrEqual(1000);
	});

	test("the wait counts from when the box is found away, not from the start of a long call", async () => {
		const w = wait();
		let calls = 0;
		const out = await whileAway(async () => {
			calls += 1;
			if (calls === 1) {
				// the call ran for longer than the whole wait, then the connection broke
				w.slept += w.maxMs * 2;
				throw new NeoError("UNAVAILABLE", "the box went away");
			}
			return "done";
		}, w);
		expect(out).toBe("done");
		expect(calls).toBe(2);
	});

	test("does not wait for the refusal that a machine cannot be read: that is not the connection (review m-3)", async () => {
		const w = wait();
		let calls = 0;
		await expect(
			whileAway(async () => {
				calls += 1;
				throw new NeoError(
					"UNAVAILABLE",
					"The machine broken cannot be read just now (libvirt is busy), so it is not known what it holds.",
				);
			}, w),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(calls).toBe(1);
		expect(w.slept).toBe(0);
	});

	test("another error is the caller's at once", async () => {
		const w = wait();
		let calls = 0;
		await expect(
			whileAway(async () => {
				calls += 1;
				throw new NeoError("CONFLICT", "held");
			}, w),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(calls).toBe(1);
	});
});
