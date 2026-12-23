import type { LoginRefusal } from "./server-ssh.js";

// The one queue for a saved password (design D5b), one for each password. A password is proven once a login with it has
// worked: the end of the login check says so, and for a jump host already its mark. While it is not (neod has just started, the
// password is new or changed, an ssh of the server ended with 255) one sign-in goes alone and everybody else waits for it; then
// they all go on side by side, and while it stays proven nothing waits. Refused, nothing is started with that password again. In
// memory only: the lasting mark is the resolver's.

/** What one login check came to. */
export interface LoginOutcome {
	/** The gates it got through. */
	open: string[];
	/** The one whose password was refused. */
	refused?: { gate: string; refusal: LoginRefusal };
	/** Why there was no login, when no password was refused: the gates not in `open` stay closed. */
	failed?: Error;
	/** neod ended it at its limit before the password was asked for: that says nothing to who waits, the next one tries. */
	unanswered?: true;
}

export class LoginRefused extends Error {
	constructor(
		readonly gate: string,
		readonly refusal: LoginRefusal,
	) {
		super(`the saved password was refused (${refusal.reason})`);
		this.name = "LoginRefused";
	}
}

/** A wait that neod ended itself: the sign-in was changed or removed, or neod is stopping. */
export class LoginWaitEnded extends Error {
	constructor(
		readonly gate: string,
		readonly why: "changed" | "stopping",
	) {
		super(why === "changed" ? "the sign-in was changed" : "neod is stopping");
		this.name = "LoginWaitEnded";
	}
}

/** Whoever wants to sign in, as far as the queue needs to know. */
export interface LoginWaiter {
	/** Fires when it went away (a tab was closed, an upload stopped): it leaves the queue, and `pass` throws the reason. */
	signal?: AbortSignal;
	/** Told when it starts to wait for another's sign-in, and when that is over. */
	waiting?(on: boolean): void;
}

export interface LoginGates {
	/**
	 * Returns when every gate is open. For closed ones `check` is run, once however many calls wait for it, and seen through
	 * also when whoever asked went away. Throws `LoginRefused` for a refused gate, `LoginWaitEnded`, or why the check could not
	 * log in (every waiting call gets the same).
	 */
	pass(
		gates: string[],
		check: () => Promise<LoginOutcome>,
		waiter?: LoginWaiter,
	): Promise<void>;
	/** A login with this password worked: the gate opens, and whoever waits for it goes on. */
	proven(gate: string): void;
	refused(gate: string): LoginRefusal | undefined;
	/** Marks a password as refused; true when it was not already. */
	refuse(gate: string, refusal: LoginRefusal): boolean;
	/** Open gates are closed again: the next call checks the login first. */
	close(gates: string[]): void;
	/** The sign-in of this server was changed or removed: whoever waits for its password is told so. */
	drop(server: string): void;
	/** neod is stopping: whoever waits is told so, and nobody waits or checks a login from now on. */
	stop(): void;
}

/** Lets one who waits go on: with why it may not, or without to look at the gates again. */
type Go = (ended?: Error) => void;

function wait(
	queue: Set<Go>,
	signal?: AbortSignal,
): Promise<Error | undefined> {
	return new Promise((resolve, reject) => {
		const leave = () => {
			queue.delete(go);
			reject(signal?.reason);
		};
		const go: Go = (ended) => {
			signal?.removeEventListener("abort", leave);
			resolve(ended);
		};
		queue.add(go);
		signal?.addEventListener("abort", leave, { once: true });
	});
}

export function createLoginGates(): LoginGates {
	const open = new Set<string>();
	const refusals = new Map<string, LoginRefusal>();
	/** The passwords one sign-in is proving now, each with who waits for it. */
	const proving = new Map<string, Set<Go>>();
	let stopped = false;

	function release(gate: string, ended?: Error): void {
		const queue = proving.get(gate);
		proving.delete(gate);
		for (const go of queue ?? []) go(ended);
	}

	function proven(gate: string): void {
		if (refusals.has(gate)) return;
		open.add(gate);
		release(gate);
	}

	function refuse(gate: string, refusal: LoginRefusal): boolean {
		open.delete(gate);
		if (refusals.has(gate)) return false;
		refusals.set(gate, refusal);
		release(gate);
		return true;
	}

	function throwRefused(gates: string[]): void {
		for (const gate of gates) {
			const refusal = refusals.get(gate);
			if (refusal) throw new LoginRefused(gate, refusal);
		}
	}

	/** One check for `claimed`; the gates are set before anyone who waits goes on. */
	async function run(
		claimed: string[],
		check: () => Promise<LoginOutcome>,
	): Promise<LoginOutcome> {
		const mine = claimed.map((gate) => {
			const queue = new Set<Go>();
			proving.set(gate, queue);
			return { gate, queue };
		});
		const outcome = await Promise.resolve()
			.then(check)
			.catch((failed: Error): LoginOutcome => ({ open: [], failed }));
		if (outcome.refused) refuse(outcome.refused.gate, outcome.refused.refusal);
		for (const gate of outcome.open) proven(gate);
		// what is still waited for stays closed; a queue that was emptied meanwhile may be another check's now
		for (const { gate, queue } of mine)
			if (proving.get(gate) === queue)
				release(
					gate,
					outcome.unanswered
						? undefined
						: (outcome.failed ?? new Error("the login could not be checked")),
				);
		return outcome;
	}

	return {
		async pass(gates, check, { signal, waiting } = {}) {
			let waited = false;
			const over = () => {
				if (!waited) return;
				waited = false;
				waiting?.(false);
			};
			try {
				for (;;) {
					signal?.throwIfAborted();
					throwRefused(gates);
					const closed = gates.filter((gate) => !open.has(gate));
					const [first] = closed;
					if (first === undefined) return;
					if (stopped) throw new LoginWaitEnded(first, "stopping");
					// all or none: a call never holds one gate while it waits for another
					const queue = closed
						.map((gate) => proving.get(gate))
						.find((under) => under !== undefined);
					if (queue) {
						if (!waited) {
							waited = true;
							waiting?.(true);
						}
						const ended = await wait(queue, signal);
						throwRefused(gates);
						if (ended) throw ended;
						continue;
					}
					over();
					const outcome = await run(closed, check);
					throwRefused(gates);
					// a check that left one of its gates closed is its own call's answer
					if (closed.some((gate) => !outcome.open.includes(gate)))
						throw outcome.failed ?? new Error("the login could not be checked");
				}
			} finally {
				over();
			}
		},
		proven,
		refused: (gate) => refusals.get(gate),
		refuse,
		close(gates) {
			for (const gate of gates) open.delete(gate);
		},
		drop(server) {
			for (const gate of [...proving.keys()])
				if (gate.startsWith(`${server}/`))
					release(gate, new LoginWaitEnded(gate, "changed"));
		},
		stop() {
			stopped = true;
			for (const gate of [...proving.keys()])
				release(gate, new LoginWaitEnded(gate, "stopping"));
		},
	};
}

/** The gates of this process: every way to a saved server goes through the same ones. */
export const loginGates = createLoginGates();
