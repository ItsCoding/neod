import {
	type ServerAuthReport,
	type ServerEndpoint,
	type ServerHop,
	ServerSignInError,
	type ServerWords,
	serverFailureText,
} from "@neo/host";
import { NeoError, serverFailureKind } from "@neo/shared";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import {
	notSignedIn,
	type ServerKeys,
	type ServerPasswords,
	VAULT_OFF,
} from "./keys.js";
import type { SshServerRow, SshServerStore } from "./store.js";

// How a saved server is reached: its row, its secrets and its jump host, put together for one connection. The resolver of the
// terminal and the service both come through here, so there is one place that refuses to start anything (no trusted host key, a
// saved password that was refused, nothing to sign in with) and one place that takes in what a login with a saved password came
// to.

/** The password a connection was resolved with: its server and its epoch. */
export interface BoundPassword {
	id: string;
	epoch: number;
}

/**
 * Whom a report is about. `server`: the one being connected to (its "last" is written); null while it is not saved. `dest` and
 * `jump`: the saved passwords of the hops; null for a hop without one, and for a password that is only being tried.
 */
export interface ReportBinding {
	server: string | null;
	dest: BoundPassword | null;
	jump: BoundPassword | null;
}

export interface Connection {
	endpoint: ServerEndpoint;
	words: ServerWords;
	binding: ReportBinding;
	report: (r: ServerAuthReport) => void;
}

export const boundPassword = (
	row: SshServerRow | undefined,
): BoundPassword | null =>
	row?.signIn === "password" ? { id: row.id, epoch: row.passwordEpoch } : null;

/** Whether neod does not try this server's saved password until the owner acts. */
export const isMarked = (row: SshServerRow): boolean =>
	row.signIn === "password" && row.passwordRefusedAt !== null;

const trustFirst = (name: string): NeoError =>
	new NeoError(
		"CONFLICT",
		`Trust ${name}'s host key first (Servers › ${name}).`,
	);

export interface ServerConnectionsDeps {
	store: SshServerStore;
	keys: ServerKeys;
	passwords: ServerPasswords;
	db: Db;
	clock: () => number;
}

export class ServerConnections {
	readonly #o: ServerConnectionsDeps;

	constructor(deps: ServerConnectionsDeps) {
		this.#o = deps;
	}

	/** The names the sentences of a failure use. */
	words(row: SshServerRow, jump = this.#jumpRowOf(row)): ServerWords {
		return {
			name: row.name,
			address: row.address,
			port: row.port,
			user: row.user,
			...(jump ? { jumpName: jump.name, jumpUser: jump.user } : {}),
		};
	}

	#jumpRowOf(row: SshServerRow): SshServerRow | undefined {
		return row.jumpId ? this.#o.store.get(row.jumpId) : undefined;
	}

	/** The server another one names as its jump host; it must exist and have none of its own (one hop). */
	jumpRow(jumpId: string): SshServerRow {
		const jump = this.#o.store.require(jumpId);
		if (jump.jumpId !== null)
			throw new NeoError(
				"CONFLICT",
				`${jump.name} has a jump host of its own and cannot be one for another server.`,
			);
		return jump;
	}

	/** The sentence of a refused saved password of this server. */
	refusalText(row: SshServerRow): NeoError {
		return serverFailureText(
			new ServerSignInError("dest", {
				reason: row.passwordRefusedReason ?? "password",
			}),
			{ name: row.name, address: row.address, port: row.port, user: row.user },
		);
	}

	/**
	 * One hop, ready to sign in. Refused before anything is started: no trusted host key, a saved password that is marked as
	 * refused, nothing to sign in with.
	 */
	hop(row: SshServerRow): ServerHop {
		const { hostKey } = row;
		if (!hostKey) throw trustFirst(row.name);
		const at = {
			address: row.address,
			port: row.port,
			user: row.user,
			hostKey,
		};
		if (row.signIn === "key")
			return {
				...at,
				signIn: { kind: "key", privateKey: this.#o.keys.privateOf(row) },
			};
		if (isMarked(row)) throw this.refusalText(row);
		if (!this.#o.passwords.available)
			throw new NeoError("UNAVAILABLE", VAULT_OFF);
		if (!this.#o.passwords.has(row.id)) throw notSignedIn(row.name);
		return {
			...at,
			signIn: {
				kind: "password",
				password: this.#o.passwords.getter(row.id, row.passwordEpoch),
				gate: `${row.id}/${row.passwordEpoch}`,
			},
		};
	}

	/** The connection to a saved server as it is saved now. The jump host is looked at first, as its gate is passed first. */
	endpoint(row: SshServerRow): Connection {
		const jumpRow = row.jumpId ? this.jumpRow(row.jumpId) : undefined;
		const jump = jumpRow ? this.hop(jumpRow) : undefined;
		const binding = {
			server: row.id,
			jump: boundPassword(jumpRow),
			dest: boundPassword(row),
		};
		return {
			endpoint: { ...this.hop(row), ...(jump ? { jump } : {}) },
			words: this.words(row, jumpRow),
			binding,
			report: this.report(binding),
		};
	}

	/**
	 * Remembers how the last use of a server went. A server that is gone is left alone. While it keeps failing in the same way,
	 * the time stays the first failure's: what is shown is since when it has not worked.
	 */
	noteLast(id: string, ok: boolean, text: string | null): void {
		const row = this.#o.store.get(id);
		if (!row) return;
		const same =
			!ok &&
			row.lastOk === false &&
			serverFailureKind(row.lastText ?? "") === serverFailureKind(text ?? "");
		const since = same ? row.lastAt : null;
		this.#o.store.update(id, {
			lastAt: since ?? this.#o.clock(),
			lastOk: ok,
			lastText: text,
		});
	}

	/**
	 * Takes in what a login with a saved password came to (before the calls that wait for it go on). A refusal marks the server
	 * whose password it was, once. One of a password that is not the saved one any more (the epoch moved on) is dropped.
	 */
	report(binding: ReportBinding): (r: ServerAuthReport) => void {
		return (r) => {
			if (r.result === "ok") {
				if (binding.server) this.noteLast(binding.server, true, null);
				return;
			}
			const of = r.hop === "jump" ? binding.jump : binding.dest;
			if (!of) return;
			const { store, db, clock } = this.#o;
			store.transaction(() => {
				const row = store.get(of.id);
				if (
					!row ||
					row.passwordEpoch !== of.epoch ||
					row.passwordRefusedAt !== null
				)
					return;
				const marked = store.update(row.id, {
					passwordRefusedAt: clock(),
					passwordRefusedReason: r.reason,
				});
				const text = this.refusalText(marked).message;
				this.noteLast(row.id, false, text);
				if (binding.server && binding.server !== row.id)
					this.noteLast(binding.server, false, text);
				writeAudit(db, clock(), {
					actor: "system",
					action: `ssh-server.password-refused ${r.reason}`,
					target: row.name,
					detail: { server: row.id },
				});
			});
		};
	}
}
