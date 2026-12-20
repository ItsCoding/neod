import { describe, expect, test } from "vitest";
import {
	evaluateInternet,
	type Member,
	OutageBook,
	scopesOf,
	TargetTracker,
} from "./state.js";

describe("TargetTracker", () => {
	test("a first success is up; the first failures leave an up target up until the threshold", () => {
		const t = new TargetTracker(3);
		expect(t.observe("ok", 100)).toBe(true);
		expect(t.state).toBe("up");
		expect(t.since).toBe(100);
		expect(t.observe("fail", 130)).toBe(false);
		expect(t.observe("fail", 160)).toBe(false);
		expect(t.state).toBe("up");
		expect(t.failures).toBe(2);
		expect(t.observe("fail", 190)).toBe(true);
		expect(t.state).toBe("down");
		// down since the first failure of the streak, not since the threshold
		expect(t.since).toBe(130);
		expect(t.streakStart).toBe(130);
	});

	test("a single success brings a down target back at once and resets the streak", () => {
		const t = new TargetTracker(2);
		t.observe("fail", 1);
		t.observe("fail", 2);
		expect(t.state).toBe("down");
		expect(t.observe("ok", 50)).toBe(true);
		expect(t).toMatchObject({
			state: "up",
			since: 50,
			failures: 0,
			streakStart: null,
		});
		t.observe("fail", 60);
		expect(t.streakStart).toBe(60);
	});

	test("a target that never answered stays unknown below the threshold and goes down at it", () => {
		const t = new TargetTracker(3);
		t.observe("fail", 1);
		t.observe("fail", 2);
		expect(t.state).toBe("unknown");
		t.observe("fail", 3);
		expect(t.state).toBe("down");
		expect(t.since).toBe(1);
	});

	test("a threshold of one is down at the first failure", () => {
		const t = new TargetTracker(1);
		t.observe("ok", 1);
		expect(t.observe("fail", 2)).toBe(true);
		expect(t.state).toBe("down");
	});

	test("off clears the streak and is not a failure", () => {
		const t = new TargetTracker(2);
		t.observe("fail", 1);
		t.observe("off", 2);
		expect(t).toMatchObject({ state: "off", failures: 0, streakStart: null });
		t.observe("fail", 3);
		expect(t.state).toBe("unknown");
	});
});

const m = (
	id: string,
	state: Member["state"],
	over: Partial<Member> = {},
): Member => ({
	id,
	name: id.toUpperCase(),
	group: "internet",
	state,
	streakStart: state === "down" ? 1000 : null,
	...over,
});

describe("evaluateInternet (quorum 2 of 3)", () => {
	test("all up, or one down, is up", () => {
		expect(
			evaluateInternet([m("a", "up"), m("b", "up"), m("c", "up")], 2).state,
		).toBe("up");
		const one = evaluateInternet(
			[m("a", "up"), m("b", "up"), m("c", "down")],
			2,
		);
		expect(one).toMatchObject({
			state: "up",
			up: 2,
			total: 3,
			quorum: 2,
			downSince: null,
		});
	});

	test("two down is down, and it began when the second failure streak began", () => {
		const r = evaluateInternet(
			[
				m("a", "up"),
				m("b", "down", { streakStart: 5000 }),
				m("c", "down", { streakStart: 9000 }),
			],
			2,
		);
		expect(r.state).toBe("down");
		expect(r.downSince).toBe(9000);
		expect(r.downTargets.map((t) => t.id)).toEqual(["b", "c"]);
	});

	test("with all three down the quorum was lost when the second one failed, not the first", () => {
		const r = evaluateInternet(
			[
				m("a", "down", { streakStart: 100 }),
				m("b", "down", { streakStart: 7000 }),
				m("c", "down", { streakStart: 7500 }),
			],
			2,
		);
		expect(r.downSince).toBe(7000);
	});

	test("an old failure of one target is not the start of an outage that two others cause later", () => {
		const r = evaluateInternet(
			[
				m("a", "down", { streakStart: 1 }),
				m("b", "down", { streakStart: 50_000 }),
				m("c", "up"),
			],
			2,
		);
		expect(r.state).toBe("down");
		expect(r.downSince).toBe(50_000);
	});

	test("unknown targets keep it unknown while the quorum could still be reached", () => {
		expect(
			evaluateInternet([m("a", "up"), m("b", "unknown"), m("c", "unknown")], 2)
				.state,
		).toBe("unknown");
		expect(
			evaluateInternet([m("a", "up"), m("b", "down"), m("c", "unknown")], 2)
				.state,
		).toBe("unknown");
		expect(
			evaluateInternet(
				[m("a", "unknown"), m("b", "unknown"), m("c", "unknown")],
				2,
			).state,
		).toBe("unknown");
		expect(
			evaluateInternet([m("a", "down"), m("b", "down"), m("c", "unknown")], 2)
				.state,
		).toBe("down");
	});

	test("off and non-internet targets do not vote; the quorum is never more than the voters", () => {
		const r = evaluateInternet(
			[m("a", "up"), m("b", "off"), m("net", "down", { group: "network" })],
			2,
		);
		expect(r).toMatchObject({ state: "up", total: 1, quorum: 1 });
		expect(evaluateInternet([], 2)).toMatchObject({
			state: "unknown",
			total: 0,
		});
		expect(evaluateInternet([m("a", "up"), m("b", "up")], 1).quorum).toBe(1);
		expect(evaluateInternet([m("a", "up"), m("b", "down")], 5)).toMatchObject({
			quorum: 2,
			state: "down",
		});
	});
});

describe("scopesOf and OutageBook", () => {
	const members: Member[] = [
		m("a", "down", { streakStart: 10 }),
		m("b", "down", { streakStart: 20 }),
		m("c", "up"),
		m("gw", "down", { group: "network", streakStart: 5 }),
		m("tun", "up", { group: "service" }),
	];

	test("one scope for the internet and one per target that is not an internet voter", () => {
		const scopes = scopesOf(members, evaluateInternet(members, 2));
		expect(scopes.map((s) => s.scope)).toEqual(["internet", "gw", "tun"]);
		expect(scopes[0]?.down?.startedAt).toBe(20);
		expect(scopes[1]?.down).toEqual({
			startedAt: 5,
			targets: [{ id: "gw", name: "GW" }],
		});
		expect(scopes[2]?.down).toBeNull();
	});

	test("opens an outage back-dated to its start, grows its target list, and closes it at the first evaluation without it", () => {
		let n = 0;
		const book = new OutageBook(() => `o${++n}`);
		const down = (targets: string[], at = 20) => ({
			scope: "internet",
			name: "Internet",
			down: {
				startedAt: at,
				targets: targets.map((id) => ({ id, name: id.toUpperCase() })),
			},
		});
		const up = { scope: "internet", name: "Internet", down: null };

		expect(book.apply(up, 10)).toBeNull();
		const opened = book.apply(down(["a", "b"]), 80);
		expect(opened).toMatchObject({
			type: "opened",
			outage: { id: "o1", startedAt: 20 },
		});
		// the same state again changes nothing
		expect(book.apply(down(["a", "b"], 25), 110)).toBeNull();
		// a third target going down is added, the start stays
		const grew = book.apply(down(["a", "b", "c"], 99), 140);
		expect(grew?.type).toBe("grew");
		expect(grew?.type === "grew" && [...grew.outage.targets.keys()]).toEqual([
			"a",
			"b",
			"c",
		]);
		expect(book.get("internet")?.startedAt).toBe(20);
		const closed = book.apply(up, 200);
		expect(closed).toMatchObject({
			type: "closed",
			endedAt: 200,
			outage: { id: "o1", startedAt: 20 },
		});
		expect(book.get("internet")).toBeUndefined();
		// a new outage is a new record
		expect(book.apply(down(["a", "b"], 300), 330)).toMatchObject({
			type: "opened",
			outage: { id: "o2" },
		});
	});

	test("an outage never starts after the moment it is noticed", () => {
		const book = new OutageBook(() => "x");
		const change = book.apply(
			{ scope: "gw", name: "GW", down: { startedAt: 500, targets: [] } },
			400,
		);
		expect(change?.type === "opened" && change.outage.startedAt).toBe(400);
	});

	test("drop closes the outage of a scope that no longer exists", () => {
		const book = new OutageBook(() => "x");
		book.apply(
			{ scope: "gw", name: "GW", down: { startedAt: 1, targets: [] } },
			2,
		);
		expect(book.drop("gw", 9)).toMatchObject({ type: "closed", endedAt: 9 });
		expect(book.drop("gw", 10)).toBeNull();
		expect(book.openScopes()).toEqual([]);
	});
});
