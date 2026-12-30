import type { BoxId, OpsFacts } from "@neo/shared";

/** `ops.facts` of each computer: asked once for everybody who wants it at the same time, and the last answer kept. */
export class HostFacts {
	private readonly last = new Map<BoxId, OpsFacts>();
	private readonly asking = new Map<BoxId, Promise<OpsFacts>>();

	constructor(private readonly ask: (box: BoxId) => Promise<OpsFacts>) {}

	/** Throws when the computer does not answer. */
	read(box: BoxId): Promise<OpsFacts> {
		const going = this.asking.get(box);
		if (going) return going;
		const asked = this.ask(box)
			.then((facts) => {
				this.last.set(box, facts);
				return facts;
			})
			.finally(() => this.asking.delete(box));
		this.asking.set(box, asked);
		return asked;
	}

	/** What it said last; null when it never did. */
	known(box: BoxId): OpsFacts | null {
		return this.last.get(box) ?? null;
	}

	forget(box: BoxId): void {
		this.last.delete(box);
	}
}
