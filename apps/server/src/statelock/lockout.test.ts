import type { LockoutCheckResult } from "@neo/shared";
import { AttentionItem } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	LOCKOUT_FIRST_RUN_MS,
	LOCKOUT_FOLLOW_MS,
	LOCKOUT_INTERVAL_MS,
	LOCKOUT_RETRY_MS,
	LockoutWatch,
} from "./lockout.js";

// Home's item "the host may not be reachable after a reboot while it is locked" (review m8): the helper's read-only check, asked
// a minute after neo starts and every few hours, and shown as long as it names a problem.

function setup(
	answers: Array<LockoutCheckResult | Error> = [{ problems: [] }],
	login: string | null = "user",
) {
	const timers: Array<{ fn: () => void; ms: number; repeat: boolean }> = [];
	const asked: Array<{ login: string; addresses: string[] }> = [];
	const warnings: string[] = [];
	const queue = [...answers];
	const watch = new LockoutWatch({
		check: async (args) => {
			asked.push(args);
			const a =
				queue.length > 1
					? (queue.shift() as LockoutCheckResult | Error)
					: (queue[0] as LockoutCheckResult | Error);
			if (a instanceof Error) throw a;
			return a;
		},
		login: () => login ?? undefined,
		addresses: async () => ["192.168.1.20", "100.64.0.7"],
		log: { warn: (_o, m) => warnings.push(m) },
		setTimer: (fn, ms) => {
			timers.push({ fn, ms, repeat: false });
			return timers.length;
		},
		setRepeat: (fn, ms) => {
			timers.push({ fn, ms, repeat: true });
			return timers.length;
		},
		clearTimer: () => {},
	});
	return { watch, timers, asked, warnings };
}

describe("LockoutWatch", () => {
	test("nothing is shown before the first answer, and none when the host can be reached", async () => {
		const s = setup();
		expect(s.watch.attention()).toEqual([]);
		await s.watch.run();
		expect(s.watch.attention()).toEqual([]);
	});

	test("a problem becomes one warning item that names every problem, links to Security, and goes when the problem is gone", async () => {
		const s = setup([
			{ problems: ["the lock page has no certificate yet", "ssh key missing"] },
			{ problems: [] },
		]);
		await s.watch.run();
		const items = s.watch.attention();
		expect(items).toHaveLength(1);
		const [item] = items;
		expect(item?.id).toBe("state-lock-lockout");
		expect(item?.level).toBe("warn");
		expect(item?.title).toContain("locked");
		expect(item?.detail).toContain("the lock page has no certificate yet");
		expect(item?.detail).toContain("ssh key missing");
		expect(item?.href).toBe("/settings/sign-in");
		expect(() => AttentionItem.parse(item)).not.toThrow();
		await s.watch.run();
		expect(s.watch.attention()).toEqual([]);
	});

	test("the detail fits the attention schema however many problems there are", async () => {
		const s = setup([
			{
				problems: Array.from(
					{ length: 20 },
					(_, i) => `${i} ${"x".repeat(290)}`,
				),
			},
		]);
		await s.watch.run();
		expect(() => AttentionItem.parse(s.watch.attention()[0])).not.toThrow();
	});

	test("the helper is asked with the login user and the LAN and Tailscale addresses", async () => {
		const s = setup();
		await s.watch.run();
		expect(s.asked).toEqual([
			{ login: "user", addresses: ["192.168.1.20", "100.64.0.7"] },
		]);
	});

	test("without a login user nothing is asked and the item says so (ssh while locked cannot be checked)", async () => {
		const s = setup([{ problems: [] }], null);
		await s.watch.run();
		expect(s.asked).toEqual([]);
		expect(s.watch.attention()[0]?.detail).toContain("login user");
	});

	// review 3, p10: a check that cannot run (an old helper without the op, a timeout) must not leave Home silent for good.
	test("one failure after an answer keeps that answer; a second failure in a row says the check could not run", async () => {
		const s = setup([
			{ problems: [] },
			new Error("helper gone"),
			new Error("helper gone"),
			{ problems: [] },
		]);
		await s.watch.run();
		await s.watch.run();
		expect(s.watch.attention()).toEqual([]);
		expect(s.warnings).toEqual(["the lockout check could not run"]);
		await s.watch.run();
		const [item] = s.watch.attention();
		expect(item?.id).toBe("state-lock-lockout");
		expect(item?.detail).toContain("could not run");
		expect(item?.detail).toContain("verify.sh");
		expect(() => AttentionItem.parse(item)).not.toThrow();
		await s.watch.run();
		expect(s.watch.attention()).toEqual([]);
	});

	test("a check that fails before any answer shows nothing yet; the retry in 5 minutes says it could not run when it fails too (review 4, m4)", async () => {
		const s = setup([new Error("unknown op")]);
		await s.watch.run();
		expect(s.watch.attention()).toEqual([]);
		expect(s.timers.map((t) => [t.ms, t.repeat])).toEqual([
			[LOCKOUT_RETRY_MS, false],
		]);
		s.timers[0]?.fn();
		await new Promise((r) => setTimeout(r, 0));
		expect(s.watch.attention()[0]?.detail).toContain("could not run");
	});

	test("a failure at start and an answer at the retry leaves no item (review 4, m4)", async () => {
		const s = setup([new Error("helper restarting"), { problems: [] }]);
		await s.watch.run();
		expect(s.watch.attention()).toEqual([]);
		expect(s.timers.at(-1)?.ms).toBe(LOCKOUT_RETRY_MS);
		await s.watch.run();
		expect(s.watch.attention()).toEqual([]);
		// a second failure in a row after that answer would be only the first again: it retries, shows nothing
		expect(s.asked).toHaveLength(2);
	});

	test("a login the helper would refuse (capitals, more than 32 characters) is not sent; Home says ssh cannot be checked", async () => {
		for (const login of ["Nuc", `n${"x".repeat(32)}`, "-oProxy"]) {
			const s = setup([{ problems: [] }], login);
			await s.watch.run();
			expect(s.asked).toEqual([]);
			const detail = s.watch.attention()[0]?.detail ?? "";
			expect(detail, login).toContain("cannot be checked");
			expect(detail).toContain("verify.sh");
		}
	});

	test("start asks a minute after neod starts and then every few hours; stop clears them", () => {
		const s = setup();
		s.watch.start();
		expect(s.timers.map((t) => [t.ms, t.repeat])).toEqual([
			[LOCKOUT_FIRST_RUN_MS, false],
			[LOCKOUT_INTERVAL_MS, true],
		]);
		expect(LOCKOUT_FIRST_RUN_MS).toBe(60_000);
		expect(LOCKOUT_INTERVAL_MS).toBeLessThanOrEqual(6 * 3600_000);
		s.watch.stop();
	});
});

describe("LockoutWatch on a host that is encrypted later", () => {
	function gated(state: { on: boolean }) {
		const timers: Array<{ fn: () => void; ms: number; repeat: boolean }> = [];
		const asked: unknown[] = [];
		const watch = new LockoutWatch({
			enabled: () => state.on,
			check: async (args) => {
				asked.push(args);
				return { problems: ["no ssh key feeds the unlock environment"] };
			},
			login: () => "user",
			addresses: async () => [],
			log: { warn: () => {} },
			setTimer: (fn, ms) => {
				timers.push({ fn, ms, repeat: false });
				return timers.length;
			},
			setRepeat: (fn, ms) => {
				timers.push({ fn, ms, repeat: true });
				return timers.length;
			},
			clearTimer: () => {},
		});
		return { watch, timers, asked };
	}

	test("on a preboot host the item leads to the Encryption card", async () => {
		const watch = new LockoutWatch({
			needsLogin: () => false,
			check: async () => ({
				problems: ["no ssh key feeds the unlock environment"],
			}),
			login: () => undefined,
			addresses: async () => [],
			log: { warn: () => {} },
		});
		await watch.run();
		const [item] = watch.attention();
		expect(item?.href).toBe("/settings/sign-in#encryption");
		expect(() => AttentionItem.parse(item)).not.toThrow();
	});

	test("a plain host is never checked and shows nothing", async () => {
		const g = gated({ on: false });
		await g.watch.run();
		expect(g.asked).toEqual([]);
		expect(g.watch.attention()).toEqual([]);
	});

	test("the check runs at once when the host becomes encrypted, not at the next round; and the item goes when it is not any more", async () => {
		const state = { on: false };
		const g = gated(state);
		g.watch.start();
		const follow = g.timers.find((t) => t.repeat && t.ms === LOCKOUT_FOLLOW_MS);
		expect(follow?.repeat).toBe(true);
		follow?.fn();
		await g.watch.run().catch(() => {});
		expect(g.asked).toEqual([]);
		state.on = true;
		follow?.fn();
		await new Promise((r) => setTimeout(r, 5));
		expect(g.asked).toHaveLength(1);
		expect(g.watch.attention()).toHaveLength(1);
		state.on = false;
		follow?.fn();
		expect(g.watch.attention()).toEqual([]);
	});
});
