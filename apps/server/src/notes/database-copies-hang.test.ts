// The copies of databases on a share that hangs or refuses. No real clock decides anything: the deadline is a fake timer.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	closeAll,
	drive,
	failure,
	held,
	never,
	resetShare,
	share,
} from "../../test/faulty-share.js";
import { setup } from "../../test/notes-database-copies.js";

vi.mock("node:fs/promises", async (original) =>
	(await import("../../test/faulty-share.js")).faulty(await original()),
);

const DEADLINE = 5000;
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(async () => {
	resetShare();
	await closeAll();
	vi.useRealTimers();
});

function one() {
	const t = setup({ fileDeadlineMs: DEADLINE, answers: async () => true });
	const id = t.create();
	const run = () => drive(t.copies.runNow(), DEADLINE);
	return { ...t, id, run };
}

describe("a share with faults", () => {
	test("a call that never answers ends the run, and no new one starts while it is out", async () => {
		const t = one();
		let opens = 0;
		share.fault = (call) => {
			if (call.op !== "open") return undefined;
			opens += 1;
			return never();
		};
		await t.run();
		expect(t.copies.lastError()).toContain("did not answer");
		await t.run();
		expect(opens).toBe(1);
		// editing goes on: nothing of it waits for the share
		t.add(t.id, "One");
	});

	test("a rename that comes back late is followed by a run that knows the file as its own", async () => {
		const t = one();
		await t.run();
		t.add(t.id, "One");
		let release: (() => Promise<void>) | undefined;
		share.fault = (call) => {
			if (call.op !== "rename" || release) return undefined;
			const late = held(call);
			release = late.release;
			return late.promise;
		};
		await t.run();
		expect(t.copies.lastError()).not.toBeNull();
		share.fault = null;
		await release?.();
		t.add(t.id, "Two");
		await t.run();
		expect(t.copies.lastError()).toBeNull();
		expect(t.read(t.id).entries).toHaveLength(2);
		expect(t.aside()).toEqual({});
	});

	test("a large file gets to a slow share, piece by piece, each under its own deadline", async () => {
		const t = one();
		// 40 MB of text in the entries
		const text = t.column(t.id, "text");
		for (let i = 0; i < 2000; i++)
			t.add(t.id, `${i}`, { values: { [text]: "x".repeat(20_000) } });
		const pieces = { "handle.writeFile": 0, "handle.read": 0 };
		/** Each call takes four fifths of the deadline, so that two of them take longer than one may. */
		share.fault = (call) => {
			if (!(call.op in pieces)) return undefined;
			pieces[call.op as keyof typeof pieces] += 1;
			// the wait starts with the call, as its deadline does
			const slow = new Promise((resolve) =>
				setTimeout(resolve, DEADLINE * 0.8),
			);
			return Promise.all([call.run(), slow]).then(([value]) => value);
		};
		await t.run();
		expect(t.copies.lastError()).toBeNull();
		expect(pieces["handle.writeFile"]).toBeGreaterThan(30);
		// and reading it again, to see whether it is still what was written
		await drive(t.make().runNow(), DEADLINE);
		expect(pieces["handle.read"]).toBeGreaterThan(30);
		expect(t.read(t.id).entries).toHaveLength(2000);
		expect(t.aside()).toEqual({});
	}, 60_000);

	test("a database whose file cannot be written does not hold up the ones after it", async () => {
		const t = one();
		const others = [t.create("B"), t.create("C")];
		const [first] = [t.id, ...others].sort();
		share.fault = (call) =>
			call.op === "rename" && call.to?.endsWith(`${first}.json`)
				? Promise.reject(failure("EACCES"))
				: undefined;
		await t.run();
		expect(t.copies.lastError()).toContain("EACCES");
		expect(t.names()).toEqual(
			[t.id, ...others]
				.filter((id) => id !== first)
				.map((id) => `${id}.json`)
				.sort(),
		);
		share.fault = null;
		await t.run();
		expect(t.copies.lastError()).toBeNull();
		expect(t.names()).toHaveLength(3);
	});

	test("a full share is said, and the next run writes what is missing", async () => {
		const t = one();
		await t.run();
		t.add(t.id, "One");
		share.fault = (call) =>
			call.op === "handle.writeFile"
				? Promise.reject(failure("ENOSPC"))
				: undefined;
		await t.run();
		expect(t.copies.lastError()).toContain("ENOSPC");
		expect(t.read(t.id).entries).toHaveLength(0);
		share.fault = null;
		await t.run();
		expect(t.read(t.id).entries).toHaveLength(1);
		expect(t.names()).toEqual([`${t.id}.json`]);
		expect(t.aside()).toEqual({});
	});
});
