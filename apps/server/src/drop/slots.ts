import type { ServerResponse } from "node:http";

/**
 * Places for answers that stay open as long as the guest likes (a download, a zip, a preview): so many for each key and so many
 * in all. A place is given back when the answer is over, however it ends.
 */
export class Slots {
	private readonly byKey = new Map<string, number>();
	private all = 0;

	constructor(
		private readonly perKey: number,
		private readonly total: number,
	) {}

	get size(): number {
		return this.all;
	}

	/** Takes a place until `answer` closes; false when none is free. */
	hold(key: string, answer: Pick<ServerResponse, "destroyed" | "once">) {
		const mine = this.byKey.get(key) ?? 0;
		if (mine >= this.perKey || this.all >= this.total) return false;
		// the guest left already: it would never say so again
		if (answer.destroyed) return true;
		this.byKey.set(key, mine + 1);
		this.all++;
		answer.once("close", () => {
			this.all--;
			const left = (this.byKey.get(key) ?? 1) - 1;
			if (left > 0) this.byKey.set(key, left);
			else this.byKey.delete(key);
		});
		return true;
	}
}
