import { BACKUP_KEY_NAME, NeoError } from "@neo/shared";
import { generateEd25519 } from "../../secrets/sshkey.js";
import type { SecretStore } from "../../secrets/store.js";

// neo's one SSH key for other servers (B6): an ed25519 key "neo-backups", made on first use and sealed in the vault with the other
// secrets (`sealed_secret`, name `backup-servers/ssh-key`). The private half is read by the code that opens a connection and by
// nothing else: no procedure returns it, no log, argument or error carries it. The public half is what the owner adds on a server.

const SECRET = "backup-servers/ssh-key";

interface Stored {
	privateKey: string;
	publicKey: string;
	fingerprint: string;
}

export interface PublicKey {
	publicKey: string;
	fingerprint: string;
}

export class BackupKeys {
	constructor(private readonly secrets: SecretStore) {}

	/** False: the key vault of this host is off (`sudo neo secrets init`). */
	get available(): boolean {
		return this.secrets.available;
	}

	private read(): Stored | null {
		const secret = this.secrets.get(SECRET);
		if (!secret) return null;
		try {
			const parsed = JSON.parse(secret.reveal()) as Partial<Stored>;
			if (
				typeof parsed.privateKey === "string" &&
				typeof parsed.publicKey === "string" &&
				typeof parsed.fingerprint === "string"
			)
				return parsed as Stored;
		} catch {}
		throw new NeoError("INVALID", "The backup key cannot be read");
	}

	/** The public half, or null when no key was made yet. */
	peek(): PublicKey | null {
		if (!this.available) return null;
		const stored = this.read();
		return stored
			? { publicKey: stored.publicKey, fingerprint: stored.fingerprint }
			: null;
	}

	/** The public half; the key is made first when there is none. */
	ensure(): PublicKey {
		if (!this.available)
			throw new NeoError(
				"UNAVAILABLE",
				'The key vault is off (run "sudo neo secrets init" on the host)',
			);
		const known = this.peek();
		if (known) return known;
		const made = generateEd25519(BACKUP_KEY_NAME);
		this.secrets.put(
			SECRET,
			JSON.stringify({
				privateKey: made.privateKey,
				publicKey: made.publicKey,
				fingerprint: made.fingerprint,
			} satisfies Stored),
		);
		return { publicKey: made.publicKey, fingerprint: made.fingerprint };
	}

	/** The private half, for one connection. Never to be returned, logged or put in an argument. */
	privateKey(): string {
		if (!this.available)
			throw new NeoError(
				"UNAVAILABLE",
				'The key vault is off (run "sudo neo secrets init" on the host)',
			);
		const stored = this.read();
		if (!stored)
			throw new NeoError(
				"NOT_FOUND",
				"neod has no backup key yet; open Add a server to make one",
			);
		return stored.privateKey;
	}
}
