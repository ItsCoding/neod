import { SERVER_FORWARD_KEY_OPTIONS, SERVER_KEY_OPTIONS } from "@neo/host";
import { NeoError } from "@neo/shared";
import { generateEd25519 } from "../secrets/sshkey.js";
import type { SecretStore } from "../secrets/store.js";
import { describeKey, parsePrivateKey } from "../vault/keyformat.js";
import {
	keyIdOf,
	keyOfId,
	privateKeyOf,
	type VaultEnv,
} from "../vault/keys.js";
import type { SshServerRow, SshServerStore } from "./store.js";

// The secrets of the saved servers: a key per server and a saved password, both sealed in the secret store under the server's
// id. A private key leaves this module through `privateOf` only, a password through `getter` only; both are for the resolver
// and the service, and no procedure returns either.

export const sshServerKeyName = (id: string): string => `ssh-servers/${id}/key`;
export const sshServerPasswordName = (id: string): string =>
	`ssh-servers/${id}/password`;

export const VAULT_OFF =
	'The ssh key vault is off (run "sudo neo secrets init")';

/** What the owner reads while a server has nothing to sign in with. */
export const notSignedIn = (name: string): NeoError =>
	new NeoError(
		"UNAVAILABLE",
		`neod is not signed in to ${name}. Enter the password or set up a key (Servers › ${name} › Sign-in).`,
	);

/** The public side of the key a server signs in with. */
export interface ServerKeyInfo {
	/** `<type> <base64>`. */
	publicKey: string;
	/** The line for `authorized_keys`: the options, the key and `neod-<id>`. */
	publicLine: string;
	fingerprint: string;
	/** Set for a key of Security & keys. */
	vaultKeyName?: string;
}

type KeyedServer = Pick<
	SshServerRow,
	"id" | "name" | "keySource" | "vaultKeyId"
>;

const gone = (name: string): NeoError =>
	new NeoError(
		"UNAVAILABLE",
		`The key chosen for ${name} is gone. Choose another in Servers › ${name} › Sign-in.`,
	);

function infoOf(
	id: string,
	publicKey: string,
	fingerprint: string,
	forwarding: boolean,
) {
	const plain = publicKey.split(" ").slice(0, 2).join(" ");
	const options = forwarding ? SERVER_FORWARD_KEY_OPTIONS : SERVER_KEY_OPTIONS;
	return {
		publicKey: plain,
		publicLine: `${options} ${plain} neod-${id}`,
		fingerprint,
	};
}

export class ServerKeys {
	readonly #secrets: SecretStore;
	readonly #vault: VaultEnv | undefined;
	/** Whether the line of this server's key also allows port forwarding ("VS Code" is on there). */
	readonly forwards: (id: string) => boolean;

	constructor(
		secrets: SecretStore,
		vault: VaultEnv | undefined,
		forwards: (id: string) => boolean = () => false,
	) {
		this.#secrets = secrets;
		this.#vault = vault;
		this.forwards = forwards;
	}

	#on(): VaultEnv {
		if (!this.#vault || !this.#secrets.available)
			throw new NeoError("UNAVAILABLE", VAULT_OFF);
		return this.#vault;
	}

	#own(id: string): string | null {
		this.#on();
		return this.#secrets.get(sshServerKeyName(id))?.reveal() ?? null;
	}

	/** The row id of a key of Security & keys, by the name it has there. */
	vaultKeyId(name: string): string {
		return keyIdOf(this.#on(), name);
	}

	/** The server's own key, made now when it has none. */
	ensure(id: string): ServerKeyInfo {
		let privateKey = this.#own(id);
		if (privateKey === null) {
			privateKey = generateEd25519(`neod-${id}`).privateKey;
			this.#secrets.put(sshServerKeyName(id), privateKey);
		}
		const described = describeKey(parsePrivateKey(privateKey).key, "neod");
		return infoOf(
			id,
			described.publicKey,
			described.fingerprint,
			this.forwards(id),
		);
	}

	publicOf(server: KeyedServer): ServerKeyInfo {
		if (server.keySource === "vault") {
			const key = keyOfId(this.#on(), server.vaultKeyId ?? "");
			if (!key) throw gone(server.name);
			return {
				...infoOf(
					server.id,
					key.publicKey,
					key.fingerprint,
					this.forwards(server.id),
				),
				vaultKeyName: key.name,
			};
		}
		const privateKey = this.#own(server.id);
		if (privateKey === null) throw notSignedIn(server.name);
		const described = describeKey(parsePrivateKey(privateKey).key, "neod");
		return infoOf(
			server.id,
			described.publicKey,
			described.fingerprint,
			this.forwards(server.id),
		);
	}

	/** Whether the key of Security & keys that was chosen for the server has been deleted. */
	gone(server: KeyedServer): boolean {
		return (
			server.keySource === "vault" &&
			!keyOfId(this.#on(), server.vaultKeyId ?? "")
		);
	}

	/** The private key, for the connection that is about to be made. Never returned by a procedure. */
	privateOf(server: KeyedServer): string {
		if (server.keySource === "vault") {
			const key = privateKeyOf(
				this.#on(),
				{ actor: "system" },
				server.vaultKeyId ?? "",
			);
			if (key === null) throw gone(server.name);
			return key;
		}
		const key = this.#own(server.id);
		if (key === null) throw notSignedIn(server.name);
		return key;
	}

	forget(id: string): void {
		this.#secrets.delete(sshServerKeyName(id));
	}
}

const UNMARKED = {
	passwordRefusedAt: null,
	passwordRefusedReason: null,
} as const;

/**
 * The saved passwords. Every change raises the server's `password_epoch` in the same transaction, so that a connection which was
 * started before it gets nothing from its getter.
 */
export class ServerPasswords {
	readonly #secrets: SecretStore;
	readonly #store: SshServerStore;
	readonly #clock: () => number;
	readonly #changed: (id: string) => void;

	constructor(
		secrets: SecretStore,
		store: SshServerStore,
		clock: () => number = Date.now,
		/** Told that what a server signs in with was changed or removed (its epoch moved on). */
		changed: (id: string) => void = () => {},
	) {
		this.#secrets = secrets;
		this.#store = store;
		this.#clock = clock;
		this.#changed = changed;
	}

	#change(
		id: string,
		patch: (row: SshServerRow) => Partial<SshServerRow>,
	): void {
		this.#store.transaction(() => {
			const row = this.#store.require(id);
			this.#store.update(id, {
				...patch(row),
				...UNMARKED,
				passwordEpoch: row.passwordEpoch + 1,
			});
		});
		this.#changed(id);
	}

	/** Whether the secret key is loaded: without it no password is saved or read. */
	get available(): boolean {
		return this.#secrets.available;
	}

	save(id: string, password: string): void {
		if (!this.#secrets.available) throw new NeoError("UNAVAILABLE", VAULT_OFF);
		this.#store.transaction(() => {
			this.#secrets.put(sshServerPasswordName(id), password);
			this.#change(id, () => ({ passwordSavedAt: this.#clock() }));
		});
	}

	/** "Try the saved password again": the mark goes, the password stays. */
	retry(id: string): void {
		this.#change(id, () => ({}));
	}

	forget(id: string): void {
		this.#store.transaction(() => {
			this.#secrets.delete(sshServerPasswordName(id));
			this.#change(id, () => ({ passwordSavedAt: null }));
		});
	}

	has(id: string): boolean {
		return this.#secrets.has(sshServerPasswordName(id));
	}

	/**
	 * Reads the password of this epoch, when a prompt is answered. null: there is none (any more), or it cannot be opened. It
	 * never throws: whoever asks must get an answer or nothing.
	 */
	getter(id: string, epoch: number): () => string | null {
		return () => {
			try {
				if (this.#store.get(id)?.passwordEpoch !== epoch) return null;
				return this.#secrets.get(sshServerPasswordName(id))?.reveal() ?? null;
			} catch {
				return null;
			}
		};
	}
}
