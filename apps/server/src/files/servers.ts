import type { TerminalDriver } from "@neo/host";
import {
	FILES,
	type FilesCapabilities,
	type FilesWhere,
	isServerTarget,
	NeoError,
} from "@neo/shared";
import type { SshServerRow, SshServerStore } from "../ssh-servers/store.js";
import type { TerminalRegistry } from "../terminal/registry.js";
import { MachineFilesRefusal } from "./machines.js";
import { FilesService } from "./service.js";
import { createSftpExecutor, type SftpExecutor } from "./sftp-executor.js";

/** A delete on a server is a walk over the network: longer than a quick call, but not for ever. */
const REMOVE_TIMEOUT_MS = 10 * 60_000;
/** A save reads the old file and sends the new one over the server's uplink: longer than a quick call. */
const WRITE_TIMEOUT_MS = 5 * 60_000;
/** How long the shutdown waits for the connections to be gone (their key files go with them). */
const CLOSE_TIMEOUT_MS = 3000;

const NOTHING: FilesCapabilities = {
	zip: false,
	extract: false,
	copy: false,
	search: false,
	folderSize: false,
};

/**
 * Throws unless this request may use a shell on another computer (a saved server or a machine): `view` for a call that
 * reads, `change` for one that changes.
 */
export type AllowShells = (
	kind: "view" | "change",
	what: "server" | "machine",
) => void;

export interface ServerFilesOptions {
	store: Pick<SshServerStore, "get">;
	registry: Pick<TerminalRegistry, "get">;
	/** The terminal driver: it opens the sftp subsystem of a server with the server's saved sign-in. */
	driver: () => Pick<TerminalDriver, "openSftp">;
	/** Largest upload; the host service's limit when it has one. */
	maxUploadBytes?: number;
	/** How long an unused connection is kept (2 minutes; tests shorten it). */
	idleMs?: number;
}

interface Held {
	/** What the connection was made with. */
	identity: string;
	executor: SftpExecutor;
	service: FilesService;
}

/** Everything a connection to a server is made with. One that was made with something else is not used again. */
const signInOf = (row: SshServerRow | undefined) =>
	row && [
		row.address,
		row.port,
		row.user,
		row.hostKey,
		row.signIn,
		row.keySource,
		row.vaultKeyId,
		row.passwordEpoch,
		row.passwordRefusedAt,
	];

/**
 * Which file service answers a call about a saved ssh server, like `MachineFiles` for a machine. The call names the server
 * (`where.server`, or a terminal session that runs there), never an address: address, account and keys come from the saved
 * record. Saved servers are shells, so a call also needs `shells` on this network (`allow`), and a change that comes from a
 * session needs the session's controller.
 */
export class ServerFiles {
	readonly #o: ServerFilesOptions;
	readonly #held = new Map<string, Held>();
	/**
	 * The temporary files of neod's that a lost connection left on each server: handed to the next connection for as long as
	 * it is the same account on the same machine.
	 */
	readonly #leftovers = new Map<string, { at: string; paths: Set<string> }>();

	constructor(options: ServerFilesOptions) {
		this.#o = options;
	}

	forCall(
		where: FilesWhere,
		options: { mutating: boolean; allow: AllowShells },
	): FilesService {
		// first: without it nothing is said about which servers there are
		options.allow(options.mutating ? "change" : "view", "server");
		if (where.session !== undefined && where.server !== undefined) {
			throw new MachineFilesRefusal(
				400,
				"INVALID",
				"Name a session or a server, not both",
			);
		}
		let id = where.server;
		if (where.session !== undefined) {
			const session = this.#o.registry.get(where.session);
			if (!session || !isServerTarget(session.target)) {
				throw new MachineFilesRefusal(
					404,
					"NOT_FOUND",
					"There is no such session",
				);
			}
			if (session.state === "ended") {
				throw new MachineFilesRefusal(
					409,
					"CONFLICT",
					"That session has ended",
				);
			}
			if (
				options.mutating &&
				(where.device === undefined ||
					session.controller?.device.id !== where.device)
			) {
				throw new MachineFilesRefusal(
					403,
					"FORBIDDEN",
					"This device only watches the session (or another device took it over); take it over to change files on the server",
				);
			}
			id = session.target;
		}
		const row = id === undefined ? undefined : this.#o.store.get(id);
		if (!row) {
			if (id !== undefined) this.drop(id);
			throw new MachineFilesRefusal(
				404,
				"NOT_FOUND",
				"There is no such server",
			);
		}
		if (!row.hostKey) {
			this.drop(row.id);
			throw new MachineFilesRefusal(
				409,
				"CONFLICT",
				`Trust ${row.name}'s host key first (Servers › ${row.name}).`,
			);
		}
		return this.#serviceFor(row);
	}

	/** Ends the server's connection: it was removed, or its sign-in or its address changed. */
	drop(id: string): void {
		const held = this.#held.get(id);
		if (!held) return;
		this.#held.delete(id);
		void held.executor.close();
	}

	/** Ends every connection (neod is stopping). */
	async close(): Promise<void> {
		const gone = [...this.#held.values()].map((h) => h.executor.close());
		this.#held.clear();
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.all(gone),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
			}),
		]);
		clearTimeout(timer);
	}

	#serviceFor(row: SshServerRow): FilesService {
		const jump = row.jumpId ? this.#o.store.get(row.jumpId) : undefined;
		const identity = JSON.stringify([signInOf(row), signInOf(jump)]);
		let held = this.#held.get(row.id);
		if (held && held.identity !== identity) {
			this.drop(row.id);
			held = undefined;
		}
		if (!held) {
			const at = JSON.stringify([row.address, row.port, row.user, row.hostKey]);
			let left = this.#leftovers.get(row.id);
			if (left?.at !== at) {
				left = { at, paths: new Set() };
				this.#leftovers.set(row.id, left);
			}
			const executor = createSftpExecutor({
				open: () => this.#open(row.id),
				name: row.name,
				user: row.user,
				idleMs: this.#o.idleMs,
				leftovers: left.paths,
			});
			held = { identity, executor, service: this.#service(row, executor) };
			this.#held.set(row.id, held);
		}
		// renamed: the connection, its running transfers and the order of saves stay, and messages and the audit take the new
		// name
		if (held.service.machine !== row.name) {
			held.executor.renameServer(row.name);
			held.service.renameMachine(row.name, `server ${row.name}`);
		}
		return held.service;
	}

	#service(row: SshServerRow, executor: SftpExecutor): FilesService {
		return new FilesService({
			executor,
			user: row.user,
			machine: row.name,
			auditAs: `server ${row.name}`,
			capabilities: NOTHING,
			maxUploadBytes: this.#o.maxUploadBytes ?? FILES.DEFAULT_MAX_UPLOAD_BYTES,
			// one connection carries all of them
			maxQuick: 4,
			maxTransfers: 2,
			removeTimeoutMs: REMOVE_TIMEOUT_MS,
			writeTimeoutMs: WRITE_TIMEOUT_MS,
		});
	}

	#open(id: string) {
		const driver = this.#o.driver();
		if (!driver.openSftp)
			throw new NeoError(
				"UNAVAILABLE",
				"This server cannot open files on saved servers",
			);
		return driver.openSftp(id);
	}
}
