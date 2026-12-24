import type { TerminalDriver } from "@neo/host";
import {
	FILES,
	type FilesWhere,
	isServerTarget,
	type Machine,
	NeoError,
} from "@neo/shared";
import type { TerminalRegistry } from "../terminal/registry.js";
import type { NodeProbe } from "./node-lookup.js";
import type { AllowServers, ServerFiles } from "./servers.js";
import { FilesService } from "./service.js";
import { createSshExecutor } from "./vm-executor.js";

/** A machine's file service and the check of its Node. */
export interface BuiltMachineFiles {
	service: FilesService;
	probe: () => Promise<NodeProbe>;
}

export type BuildMachineFiles = (machine: {
	id: string;
	name: string;
}) => BuiltMachineFiles;

export interface MachineFilesOptions {
	/** The host's file service (absent when the host has no files helper). */
	host: () => FilesService | undefined;
	registry: Pick<TerminalRegistry, "get">;
	/** The terminal driver: it reaches a machine over the machine's terminal ssh account. */
	driver: () => Pick<TerminalDriver, "spawnRemote" | "runsHere">;
	/** The machines as neod lists them; undefined until the list was read once. */
	machines?: () => Machine[] | undefined;
	/** The `terminal.vms` feature: sessions on a machine are served only with it. */
	vmsEnabled: () => boolean;
	/** Largest upload; the host service's limit when it has one. */
	maxUploadBytes?: number;
	/** Replaces how a machine's service is built (the mock host, tests). */
	build?: BuildMachineFiles;
	/** The files of saved ssh servers; absent while `terminal.servers` is off. */
	servers?: () => ServerFiles | undefined;
	quickTimeoutMs?: number;
}

/** Why a call about a machine's files was refused, with the status an HTTP route answers with. */
export class MachineFilesRefusal extends NeoError {
	constructor(
		readonly status: number,
		code: ConstructorParameters<typeof NeoError>[0],
		message: string,
	) {
		super(code, message);
		this.name = "MachineFilesRefusal";
	}
}

/**
 * Which file service answers a call. A call without a session is about the host and gets the host's service, as it
 * always did. A call with a session is about the machine that session runs on: the machine is found from the session
 * here, on the server (the client names no machine, address or account), and only through the machine's terminal
 * access (the ssh account, key and pinned host key of its terminal sessions) and only with `terminal.vms` on. Changes
 * need the session's controller, as pasting a file into the session does.
 */
export class MachineFiles {
	readonly #o: MachineFilesOptions;
	/** By the machine's UUID, or by its name for a session on a machine that is not in the list. */
	readonly #held = new Map<string, Held>();

	constructor(options: MachineFilesOptions) {
		this.#o = options;
	}

	/** The service for a call, or a refusal. `mutating` calls (save, create, rename, delete, upload) need the controller. */
	forCall(
		where: FilesWhere,
		options: { mutating: boolean; allow?: AllowServers },
	): FilesService {
		// a call that names a saved server is never answered from the host's files or a machine's
		if (where.server !== undefined) return this.#server(where, options);
		const host = this.#o.host();
		if (where.session === undefined) {
			if (!host) throw new NeoError("UNAVAILABLE", "Files are not available");
			return host;
		}
		const session = this.#o.registry.get(where.session);
		if (!session) {
			throw new MachineFilesRefusal(
				404,
				"NOT_FOUND",
				"There is no such session",
			);
		}
		if (session.state === "ended") {
			throw new MachineFilesRefusal(409, "CONFLICT", "That session has ended");
		}
		if (session.target === "host") {
			if (!host) throw new NeoError("UNAVAILABLE", "Files are not available");
			return host;
		}
		if (isServerTarget(session.target)) return this.#server(where, options);
		if (!this.#o.vmsEnabled()) {
			throw new MachineFilesRefusal(
				501,
				"UNAVAILABLE",
				"Files of machines are not available (terminal.vms is off)",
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
				"This device only watches the session (or another device took it over); take it over to change files in the machine",
			);
		}
		const listed = this.#o.machines?.()?.find((m) => m.name === session.target);
		return this.#heldFor(listed?.id, session.target).service;
	}

	#server(
		where: FilesWhere,
		{ mutating, allow }: { mutating: boolean; allow?: AllowServers },
	): FilesService {
		const servers = this.#o.servers?.();
		if (!servers) {
			throw new MachineFilesRefusal(
				501,
				"UNAVAILABLE",
				"Files on saved servers are not available here yet.",
			);
		}
		// a caller that cannot say what this request may do reaches no server
		if (!allow) {
			throw new MachineFilesRefusal(
				403,
				"FORBIDDEN",
				"Saved servers are not available here.",
			);
		}
		return servers.forCall(where, { mutating, allow });
	}

	/**
	 * The mock host's "machines" are this computer. Without a stand-in of its own (`build`) nothing of a machine's files
	 * is run there.
	 */
	#refuseThisComputer(): void {
		if (!this.#o.build && this.#o.driver().runsHere) {
			throw new MachineFilesRefusal(
				501,
				"UNAVAILABLE",
				"Files of machines are not available on the mock host.",
			);
		}
	}

	/** The service of a machine, made anew when the machine has another name than when it was made. */
	#heldFor(id: string | undefined, name: string): Held {
		this.#refuseThisComputer();
		const key = id ?? `name:${name}`;
		let held = this.#held.get(key);
		if (!held || held.name !== name) {
			held = { name, ...this.#build(id, name) };
			this.#held.set(key, held);
		}
		return held;
	}

	#build(id: string | undefined, name: string): BuiltMachineFiles {
		if (this.#o.build) {
			// a stand-in is about one machine by its UUID
			if (id === undefined) {
				throw new MachineFilesRefusal(
					404,
					"NOT_FOUND",
					`There is no machine called ${name}`,
				);
			}
			return this.#o.build({ id, name });
		}
		const executor = createSshExecutor({
			driver: this.#o.driver,
			target: name,
		});
		const service = new FilesService({
			executor,
			user: name,
			machine: name,
			maxUploadBytes:
				this.#o.maxUploadBytes ??
				this.#o.host()?.maxUploadBytes ??
				FILES.DEFAULT_MAX_UPLOAD_BYTES,
			// Each call is an ssh connection: fewer at once than on the host.
			maxQuick: 4,
			maxTransfers: 2,
			quickTimeoutMs: this.#o.quickTimeoutMs,
		});
		return { service, probe: () => executor.probe() };
	}
}

interface Held extends BuiltMachineFiles {
	name: string;
}
