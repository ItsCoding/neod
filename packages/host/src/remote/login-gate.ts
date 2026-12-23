import type { LoginRefusal } from "./server-ssh.js";

// One login check at a time for each saved password (design D5b). A gate is closed when neod starts, and a new password has a new
// name, so a new gate. While it is closed one login is tried alone and every other call waits for it. Open, calls need no check,
// but their sign-ins still go one after the other (`turn`): a password the server stopped taking is sent once, not once by every
// call that runs. Refused, nothing is started with that password again. In memory only: the lasting mark is the resolver's.

/** What one login check came to. */
export interface LoginOutcome {
	/** The gates it got through. */
	open: string[];
	/** The one whose password was refused. */
	refused?: { gate: string; refusal: LoginRefusal };
	/** Why there was no login, when no password was refused: the gates not in `open` stay closed. */
	failed?: Error;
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

export interface LoginGates {
	/**
	 * Returns when every gate is open. For closed ones `check` is run, once however many calls wait for it. Throws `LoginRefused`
	 * for a refused gate, or why the check could not log in (every waiting call gets the same).
	 */
	pass(gates: string[], check: () => Promise<LoginOutcome>): Promise<void>;
	/**
	 * Returns when no ssh is signing in with any of these passwords, and takes them: one sign-in per password at a time. Throws
	 * `LoginRefused` for one that was refused meanwhile. The returned call gives back one gate, or all that are still held.
	 */
	turn(gates: string[]): Promise<(gate?: string) => void>;
	refused(gate: string): LoginRefusal | undefined;
	/** Marks a password as refused; true when it was not already. */
	refuse(gate: string, refusal: LoginRefusal): boolean;
	/** Open gates are closed again: the next call checks the login first. */
	close(gates: string[]): void;
}

interface Done {
	/** The gates this check was run for. */
	claimed: string[];
	outcome: LoginOutcome;
}

export function createLoginGates(): LoginGates {
	const open = new Set<string>();
	const refusals = new Map<string, LoginRefusal>();
	const checking = new Map<string, Promise<Done>>();
	/** The passwords a sign-in is under way with; the promise ends when it is given back. */
	const signing = new Map<string, Promise<void>>();

	const refuse = (gate: string, refusal: LoginRefusal): boolean => {
		open.delete(gate);
		if (refusals.has(gate)) return false;
		refusals.set(gate, refusal);
		return true;
	};

	function throwRefused(gates: string[]): void {
		for (const gate of gates) {
			const refusal = refusals.get(gate);
			if (refusal) throw new LoginRefused(gate, refusal);
		}
	}

	/** Runs one check for `claimed`; the gates are set before anyone who waits goes on. */
	function start(
		claimed: string[],
		check: () => Promise<LoginOutcome>,
	): Promise<Done> {
		const run = Promise.resolve()
			.then(check)
			.catch((failed: Error): LoginOutcome => ({ open: [], failed }))
			.then((outcome) => {
				if (outcome.refused)
					refuse(outcome.refused.gate, outcome.refused.refusal);
				for (const gate of outcome.open)
					if (!refusals.has(gate)) open.add(gate);
				for (const gate of claimed) checking.delete(gate);
				return { claimed, outcome };
			});
		for (const gate of claimed) checking.set(gate, run);
		return run;
	}

	return {
		async pass(gates, check) {
			for (;;) {
				throwRefused(gates);
				const closed = gates.filter((gate) => !open.has(gate));
				if (closed.length === 0) return;
				// all or none: a call never holds one gate while it waits for another
				const running = closed
					.map((gate) => checking.get(gate))
					.find((run) => run !== undefined);
				const { claimed, outcome } = await (running ?? start(closed, check));
				throwRefused(gates);
				// a check that left one of its gates closed is the answer to everyone who waits for that gate
				if (
					closed.some(
						(gate) => claimed.includes(gate) && !outcome.open.includes(gate),
					)
				)
					throw outcome.failed ?? new Error("the login could not be checked");
			}
		},
		async turn(gates) {
			for (;;) {
				throwRefused(gates);
				// all or none, as in `pass`
				const busy = gates
					.map((gate) => signing.get(gate))
					.find((under) => under !== undefined);
				if (!busy) break;
				await busy;
			}
			const held = new Map<string, () => void>();
			for (const gate of new Set(gates)) {
				let done = () => {};
				signing.set(
					gate,
					new Promise<void>((resolve) => {
						done = resolve;
					}),
				);
				held.set(gate, () => {
					signing.delete(gate);
					done();
				});
			}
			return (only) => {
				for (const gate of only === undefined ? [...held.keys()] : [only]) {
					held.get(gate)?.();
					held.delete(gate);
				}
			};
		},
		refused: (gate) => refusals.get(gate),
		refuse,
		close(gates) {
			for (const gate of gates) open.delete(gate);
		},
	};
}

/** The gates of this process: every way to a saved server goes through the same ones. */
export const loginGates = createLoginGates();
