// The unlock: one confirmation (password and code) arms sending for one sign-in and one terminal session for 10 minutes.
// In memory only: a restart of neo locks everything again.

export const ARM_MS = 600_000;

export class ArmRegistry {
	readonly #now: () => number;
	readonly #until = new Map<string, number>();

	constructor(now: () => number) {
		this.#now = now;
	}

	#key(owner: string, terminalId: string): string {
		return `${owner}\n${terminalId}`;
	}

	/** Returns the time the unlock ends; arming again extends it. */
	arm(owner: string, terminalId: string): number {
		const until = this.#now() + ARM_MS;
		this.#until.set(this.#key(owner, terminalId), until);
		return until;
	}

	armedUntil(owner: string, terminalId: string): number | null {
		const key = this.#key(owner, terminalId);
		const until = this.#until.get(key);
		if (until === undefined) return null;
		if (this.#now() >= until) {
			this.#until.delete(key);
			return null;
		}
		return until;
	}

	disarm(owner: string, terminalId: string): void {
		this.#until.delete(this.#key(owner, terminalId));
	}
}
