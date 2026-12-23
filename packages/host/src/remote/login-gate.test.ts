import { describe, expect, test, vi } from "vitest";
import {
	createLoginGates,
	type LoginOutcome,
	LoginRefused,
	LoginWaitEnded,
} from "./login-gate.js";
import { guardedHop } from "./server-ssh.js";

/** A check that is answered by the test. */
function held() {
	let done: (outcome: LoginOutcome) => void = () => {};
	const check = vi.fn(
		() =>
			new Promise<LoginOutcome>((resolve) => {
				done = resolve;
			}),
	);
	return { check, done: (outcome: LoginOutcome) => done(outcome) };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const WRONG = { reason: "password" as const };

describe("login gates", () => {
	test("one check for a closed gate however many wait; open, nothing is checked", async () => {
		const gates = createLoginGates();
		const { check, done } = held();
		const all = Array.from({ length: 5 }, () => gates.pass(["a/1"], check));
		await settle();
		expect(check).toHaveBeenCalledTimes(1);
		done({ open: ["a/1"] });
		await Promise.all(all);
		await gates.pass(["a/1"], check);
		expect(check).toHaveBeenCalledTimes(1);
	});

	test("a refusal fails every waiting call and every later one, with no further check", async () => {
		const gates = createLoginGates();
		const { check, done } = held();
		const all = Array.from({ length: 3 }, () => gates.pass(["a/1"], check));
		await settle();
		done({ open: [], refused: { gate: "a/1", refusal: WRONG } });
		for (const run of all)
			await expect(run).rejects.toMatchObject({
				gate: "a/1",
				refusal: WRONG,
			});
		await expect(gates.pass(["a/1"], check)).rejects.toBeInstanceOf(
			LoginRefused,
		);
		expect(check).toHaveBeenCalledTimes(1);
		// a new password is a new name
		const next = vi.fn(async () => ({ open: ["a/2"] }));
		await gates.pass(["a/2"], next);
		expect(next).toHaveBeenCalledTimes(1);
	});

	test("a check that could not log in is every waiting call's answer, and the next call checks again", async () => {
		const gates = createLoginGates();
		const { check, done } = held();
		const failed = new Error("cannot be reached");
		const all = Array.from({ length: 5 }, () => gates.pass(["a/1"], check));
		const results = Promise.allSettled(all);
		await settle();
		done({ open: [], failed });
		expect(
			(await results).map((r) => r.status === "rejected" && r.reason),
		).toEqual(Array.from({ length: 5 }, () => failed));
		expect(check).toHaveBeenCalledTimes(1);
		const next = vi.fn(async () => ({ open: ["a/1"] }));
		await gates.pass(["a/1"], next);
		expect(next).toHaveBeenCalledTimes(1);
	});

	test("a check that throws is a failed one", async () => {
		const gates = createLoginGates();
		await expect(
			gates.pass(["a/1"], async () => {
				throw new Error("no folder");
			}),
		).rejects.toThrow("no folder");
		await gates.pass(["a/1"], async () => ({ open: ["a/1"] }));
	});

	test("two servers behind one jump: the second waits for the jump, then checks its own", async () => {
		const gates = createLoginGates();
		const first = held();
		const second = held();
		const one = gates.pass(["jump/1", "a/1"], first.check);
		const two = gates.pass(["jump/1", "b/1"], second.check);
		await settle();
		expect(second.check).not.toHaveBeenCalled();
		// the first server failed for a reason of its own, past the jump
		first.done({ open: ["jump/1"], failed: new Error("a is down") });
		await expect(one).rejects.toThrow("a is down");
		await settle();
		expect(second.check).toHaveBeenCalledTimes(1);
		second.done({ open: ["jump/1", "b/1"] });
		await two;
	});

	test("two servers behind one jump with a wrong jump password: one check", async () => {
		const gates = createLoginGates();
		const first = held();
		const second = held();
		const one = gates.pass(["jump/1", "a/1"], first.check);
		const two = gates.pass(["jump/1", "b/1"], second.check);
		await settle();
		first.done({ open: [], refused: { gate: "jump/1", refusal: WRONG } });
		await expect(one).rejects.toMatchObject({ gate: "jump/1" });
		await expect(two).rejects.toMatchObject({ gate: "jump/1" });
		expect(second.check).not.toHaveBeenCalled();
	});

	test("refusing marks once; closing makes the next call check; a refusal stays", async () => {
		const gates = createLoginGates();
		const check = vi.fn(async () => ({ open: ["a/1"] }));
		await gates.pass(["a/1"], check);
		gates.close(["a/1"]);
		await gates.pass(["a/1"], check);
		expect(check).toHaveBeenCalledTimes(2);
		expect(gates.refuse("a/1", WRONG)).toBe(true);
		expect(gates.refuse("a/1", { reason: "otp" })).toBe(false);
		expect(gates.refused("a/1")).toEqual(WRONG);
		gates.close(["a/1"]);
		await expect(gates.pass(["a/1"], check)).rejects.toBeInstanceOf(
			LoginRefused,
		);
		expect(check).toHaveBeenCalledTimes(2);
	});

	test("a refusal that arrives while the check runs wins over its opening", async () => {
		const gates = createLoginGates();
		const { check, done } = held();
		const run = gates.pass(["a/1"], check);
		await settle();
		gates.refuse("a/1", WRONG);
		done({ open: ["a/1"] });
		await expect(run).rejects.toBeInstanceOf(LoginRefused);
	});

	test("no password, no gate: nothing is checked", async () => {
		const check = vi.fn(async () => ({ open: [] }));
		await createLoginGates().pass([], check);
		expect(check).not.toHaveBeenCalled();
	});
});

describe("who waits", () => {
	/** Whether `run` has ended by now. */
	const ended = (run: Promise<unknown>) =>
		Promise.race([
			run.then(
				() => true,
				() => true,
			),
			settle().then(() => false),
		]);
	/** A gate with one call proving it and one waiting. */
	async function two(gate = "a/1") {
		const gates = createLoginGates();
		const first = held();
		const prover = gates.pass([gate], first.check);
		prover.catch(() => {});
		await settle();
		const next = vi.fn(async () => ({ open: [gate] }));
		const waiting = vi.fn();
		const waiter = gates.pass([gate], next, { waiting });
		waiter.catch(() => {});
		await settle();
		return { gates, first, prover, next, waiter, waiting };
	}

	test("goes on at the mark, before the check has ended", async () => {
		const { gates, first, prover, next, waiter, waiting } = await two();
		expect(waiting.mock.calls).toEqual([[true]]);
		gates.proven("a/1");
		await waiter;
		expect(waiting.mock.calls).toEqual([[true], [false]]);
		expect(await ended(prover)).toBe(false);
		first.done({ open: ["a/1"] });
		await prover;
		expect(next).not.toHaveBeenCalled();
	});

	test("goes on for the gate that is marked, while the other is still being proven", async () => {
		const gates = createLoginGates();
		const first = held();
		const prover = gates.pass(["jump/1", "a/1"], first.check);
		await settle();
		const next = vi.fn(async () => ({ open: ["jump/1", "b/1"] }));
		const behind = gates.pass(["jump/1", "b/1"], next);
		await settle();
		gates.proven("jump/1");
		await behind;
		expect(next).toHaveBeenCalledTimes(1);
		first.done({ open: ["jump/1", "a/1"] });
		await prover;
	});

	test("tries itself after a sign-in that was ended before its password was asked for", async () => {
		const { first, prover, next, waiter } = await two();
		first.done({
			open: [],
			unanswered: true,
			failed: new Error("did not answer"),
		});
		await expect(prover).rejects.toThrow("did not answer");
		await waiter;
		expect(next).toHaveBeenCalledTimes(1);
	});

	test("is told at once of a refusal that another ssh brought", async () => {
		const { gates, waiter, next } = await two();
		gates.refuse("a/1", WRONG);
		await expect(waiter).rejects.toBeInstanceOf(LoginRefused);
		expect(next).not.toHaveBeenCalled();
	});

	test("leaves when it went away, and the check goes on", async () => {
		const gates = createLoginGates();
		const first = held();
		const prover = gates.pass(["a/1"], first.check);
		await settle();
		const gone = new AbortController();
		const next = vi.fn(async () => ({ open: ["a/1"] }));
		const waiting = vi.fn();
		const waiter = gates.pass(["a/1"], next, {
			signal: gone.signal,
			waiting,
		});
		await settle();
		gone.abort(new Error("the tab was closed"));
		await expect(waiter).rejects.toThrow("the tab was closed");
		expect(waiting.mock.calls).toEqual([[true], [false]]);
		await expect(
			gates.pass(["a/1"], next, { signal: gone.signal }),
		).rejects.toThrow("the tab was closed");
		first.done({ open: ["a/1"] });
		await prover;
		expect(next).not.toHaveBeenCalled();
	});

	test("is told when the sign-in of its server was changed or removed", async () => {
		const { gates, first, prover, waiter, next } = await two("srv-1/1");
		// another server's, which only starts alike
		gates.drop("srv");
		expect(await ended(waiter)).toBe(false);
		gates.drop("srv-1");
		await expect(waiter).rejects.toMatchObject({
			gate: "srv-1/1",
			why: "changed",
		});
		first.done({ open: ["srv-1/1"] });
		await prover;
		expect(next).not.toHaveBeenCalled();
	});

	test("is told that neod is stopping, and nothing is checked from then on", async () => {
		const { gates, first, prover, waiter } = await two();
		gates.stop();
		await expect(waiter).rejects.toBeInstanceOf(LoginWaitEnded);
		first.done({ open: [], failed: new Error("ended") });
		await expect(prover).rejects.toThrow("ended");
		const late = vi.fn(async () => ({ open: ["b/1"] }));
		await expect(gates.pass(["b/1"], late)).rejects.toMatchObject({
			why: "stopping",
		});
		expect(late).not.toHaveBeenCalled();
		// a connection with keys only has nothing to wait for
		await gates.pass([], late);
	});
});

describe("the password of a hop", () => {
	test("is not handed out any more once its gate is refused, also to an ssh that already runs", () => {
		const gates = createLoginGates();
		const signIn = guardedHop(
			{
				address: "192.168.1.50",
				port: 22,
				user: "user",
				hostKey: "ssh-ed25519 AAAA",
				signIn: { kind: "password", password: () => "secret", gate: "a/1" },
			},
			gates,
		).signIn;
		const read = () => signIn.kind === "password" && signIn.password();
		expect(read()).toBe("secret");
		gates.refuse("a/1", WRONG);
		expect(read()).toBeNull();
	});
});
