import type { SecretStore } from "../secrets/store.js";
import { hashToken } from "./links.js";

/** What has an address: a public link or a room. */
export type Addressed = "link" | "room";

export type AddressSecrets = Pick<
	SecretStore,
	"available" | "put" | "get" | "has" | "delete" | "list"
>;

const prefixOf = (kind: Addressed) => `drop/${kind}/`;

/**
 * The token of a link's or a room's address, sealed under neod's key, so that the owner can copy the address again. The row of
 * the link or room keeps only the hash, as before: that is what a guest's address is checked against. A sealed token opens
 * only under its own name and counts only when it matches that hash. Without the key nothing is kept and nothing is shown.
 */
export class DropAddresses {
	constructor(private readonly secrets: AddressSecrets | undefined) {}

	keep(kind: Addressed, id: string, token: string): void {
		if (this.secrets?.available) this.secrets.put(prefixOf(kind) + id, token);
	}

	has(kind: Addressed, id: string): boolean {
		return (
			this.secrets?.available === true && this.secrets.has(prefixOf(kind) + id)
		);
	}

	/** The token, or nothing when none is kept, it does not open, or it is not the one of this hash. */
	token(kind: Addressed, id: string, hash: string): string | undefined {
		if (!this.has(kind, id)) return undefined;
		try {
			const token = this.secrets?.get(prefixOf(kind) + id)?.reveal();
			return token && hashToken(token) === hash ? token : undefined;
		} catch {
			return undefined;
		}
	}

	forget(kind: Addressed, id: string): void {
		this.secrets?.delete(prefixOf(kind) + id);
	}

	/** Forgets every kept address of `kind` whose link or room `open` says is no longer open. Returns how many went. */
	sweep(kind: Addressed, open: (id: string) => boolean): number {
		if (!this.secrets) return 0;
		const prefix = prefixOf(kind);
		let removed = 0;
		for (const { name } of this.secrets.list(prefix)) {
			if (open(name.slice(prefix.length))) continue;
			this.secrets.delete(name);
			removed++;
		}
		return removed;
	}
}
