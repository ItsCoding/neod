import { describe, expect, test } from "vitest";
import {
	PASSIVE_OFFLINE_MS,
	type PresenceState,
	stepPresence,
} from "./presence.js";

const A = "aa:aa:aa:aa:aa:01";
const B = "aa:aa:aa:aa:aa:02";
const on = (lastSeen: number, misses = 0): PresenceState => ({
	online: true,
	misses,
	lastSeen,
});

const round = (
	at: number,
	seen: string[],
	kind: "sweep" | "passive" = "sweep",
) => ({ at, seen: new Set(seen), kind });

describe("sweep rounds", () => {
	test("a new MAC enters online", () => {
		const { next, changes } = stepPresence(new Map(), round(10, [A]), true);
		expect(next.get(A)).toEqual({ online: true, misses: 0, lastSeen: 10 });
		expect(changes).toEqual([{ mac: A, online: true, at: 10 }]);
	});

	test("two sweeps without a sighting turn it offline, not one", () => {
		let prev = new Map([[A, on(0)]]);
		const first = stepPresence(prev, round(300_000, []), true);
		expect(first.changes).toEqual([]);
		expect(first.next.get(A)).toMatchObject({ online: true, misses: 1 });
		prev = first.next;
		const second = stepPresence(prev, round(600_000, []), true);
		expect(second.changes).toEqual([{ mac: A, online: false, at: 600_000 }]);
		expect(second.next.get(A)).toMatchObject({ online: false, misses: 2 });
		// still gone: no second change
		expect(stepPresence(second.next, round(900_000, []), true).changes).toEqual(
			[],
		);
	});

	test("a sighting resets the misses; a returning device comes online again", () => {
		const one = stepPresence(new Map([[A, on(0, 1)]]), round(5, [A]), true);
		expect(one.next.get(A)).toEqual({ online: true, misses: 0, lastSeen: 5 });
		expect(one.changes).toEqual([]);
		const gone: PresenceState = { online: false, misses: 2, lastSeen: 0 };
		const back = stepPresence(new Map([[A, gone]]), round(9, [A]), true);
		expect(back.changes).toEqual([{ mac: A, online: true, at: 9 }]);
	});

	test("other devices are not touched", () => {
		const prev = new Map([
			[A, on(0)],
			[B, on(0)],
		]);
		const { next, changes } = stepPresence(prev, round(7, [A]), true);
		expect(next.get(B)).toMatchObject({ online: true, misses: 1 });
		expect(changes).toEqual([]);
	});
});

describe("passive rounds", () => {
	test("with the sweep on, absence from a passive round changes nothing", () => {
		const prev = new Map([[A, on(0)]]);
		const { next, changes } = stepPresence(
			prev,
			round(PASSIVE_OFFLINE_MS * 5, [], "passive"),
			true,
		);
		expect(changes).toEqual([]);
		expect(next.get(A)?.online).toBe(true);
	});

	test("a sighting in a passive round counts, and a new device enters", () => {
		const { next, changes } = stepPresence(
			new Map([[A, on(0, 1)]]),
			round(60_000, [A, B], "passive"),
			true,
		);
		expect(next.get(A)).toMatchObject({ online: true, misses: 0 });
		expect(next.get(B)).toMatchObject({ online: true });
		expect(changes).toEqual([{ mac: B, online: true, at: 60_000 }]);
	});

	test("with the sweep off, 10 minutes without a sighting turn it offline", () => {
		const prev = new Map([[A, on(0)]]);
		const before = stepPresence(
			prev,
			round(PASSIVE_OFFLINE_MS - 1, [], "passive"),
			false,
		);
		expect(before.changes).toEqual([]);
		const after = stepPresence(
			prev,
			round(PASSIVE_OFFLINE_MS, [], "passive"),
			false,
		);
		expect(after.changes).toEqual([
			{ mac: A, online: false, at: PASSIVE_OFFLINE_MS },
		]);
	});

	test("with the sweep off, each sighting moves the 10 minutes", () => {
		let state = stepPresence(
			new Map([[A, on(0)]]),
			round(9 * 60_000, [A], "passive"),
			false,
		);
		state = stepPresence(state.next, round(18 * 60_000, [], "passive"), false);
		expect(state.next.get(A)?.online).toBe(true);
		state = stepPresence(state.next, round(19 * 60_000, [], "passive"), false);
		expect(state.next.get(A)?.online).toBe(false);
	});
});

test("the previous map is not changed", () => {
	const prev = new Map([[A, on(0)]]);
	stepPresence(prev, round(1, [B]), true);
	expect(prev.get(A)).toEqual(on(0));
	expect(prev.has(B)).toBe(false);
});
