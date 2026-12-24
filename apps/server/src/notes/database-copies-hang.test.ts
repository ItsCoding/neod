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
