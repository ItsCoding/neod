import type { TerminalDriver } from "@neo/host";
import {
	BoxId,
	ExistingMachineName,
	FILES,
	type FilesMachineState,
	type FilesMachineView,
	type FilesWhere,
	isServerTarget,
	type Machine,
	NeoError,
} from "@neo/shared";
import { FirstListings } from "../docker/volume-files.js";
import type { TerminalRegistry } from "../terminal/registry.js";
import { HelperUnavailable } from "./executor.js";
import { type NodeProbe, probeMessage } from "./node-lookup.js";
import type { AllowShells, ServerFiles } from "./servers.js";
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
	/** The terminal access of a machine, by its UUID. */
	enrolmentOf?: (id: string) => { user: string } | undefined;
	/** The UUID of the machine whose terminal access was set up under this name. */
	enrolledAs?: (name: string) => string | undefined;
	/** What the owner calls the second server, for a machine whose server is away. */
	boxName?: (box: BoxId) => string | undefined;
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
		super(code, message, true);
		this.name = "MachineFilesRefusal";
	}
}

/** Why the machine is off, in its own word (`files.machine`). */
const STOPPED: Record<Exclude<Machine["state"], "running">, string> = {
	stopped: "is off",
	paused: "is paused",
	stopping: "is shutting down",
	crashed: "has crashed",
	suspended: "is suspended",
};

/** ssh's words when the other side does not take the key it was offered. */
const KEY_REFUSED = /Permission denied \([^)]*publickey/;

/** A terminal target that is a second server. Not `local`: a machine may be called that, and no added server is. */
const isSecondServer = (target: string) =>
	target !== "local" && BoxId.safeParse(target).success;

/** A machine whose name means something else to the terminal (a box, a saved server, this computer) is not opened. */
const openableName = (name: string) =>
	ExistingMachineName.safeParse(name).success &&
	!isSecondServer(name) &&
	!isServerTarget(name);

/**
 * Which file service answers a call. A call that names nothing is about the host and gets the host's service, as it
 * always did. A call with `machine` (a UUID) or with a session on a machine is about that machine: it is found here, on
 * the server, from neod's own list (the client names no address or account), only through the machine's terminal access
 * (the ssh account, key and pinned host key of its terminal sessions), only with `terminal.vms` on and only for who may
 * use "Terminals and consoles". By session, changes need the session's controller, as pasting a file into it does. A
 * call that names something is never answered with the host's files.
 */
export class MachineFiles {
	readonly #o: MachineFilesOptions;
	/** By the machine's UUID, or by its name for a session on a machine that is not in the list. */
	readonly #held = new Map<string, Held>();
	/** Which sign-in has looked into which machine: audited once, not once per folder. */
	readonly opened = new FirstListings();

	constructor(options: MachineFilesOptions) {
		this.#o = options;
	}

	/** The service for a call, or a refusal. `mutating` calls (save, create, rename, delete, upload) change files. */
	forCall(
		where: FilesWhere,
		options: { mutating: boolean; allow?: AllowShells },
	): FilesService {
		if (where.machine !== undefined)
			return this.#byUuid(where, where.machine, options);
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
		// a terminal on the second server is not a machine: its files are not browsed this way
		if (isSecondServer(session.target)) {
			throw new MachineFilesRefusal(
				404,
				"NOT_FOUND",
				"Files of the second server are not browsed from its terminal",
			);
		}
		this.#allowMachine(options);
		this.#requireVms();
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
		// The machine as the terminal's resolver finds it: by its name, else by the name its access was set up under (it was
		// renamed since), so that a session and the UUID share one service.
		const machines = this.#o.machines?.();
		let machine = machines?.find((m) => m.name === session.target);
		const enrolledAs = machine
			? undefined
			: this.#o.enrolledAs?.(session.target);
		machine ??= machines?.find((m) => m.id === enrolledAs);
		return this.#heldFor(
			machine?.id ?? enrolledAs,
			machine?.name ?? session.target,
		).service;
	}

	/**
	 * Whether the files of the machine of this name can be opened, decided in the order of `FilesMachineState`. The
	 * machine is asked only when everything neod knows itself allows it.
	 */
	async state(
		name: string,
		{ allow }: { allow: AllowShells },
	): Promise<FilesMachineView> {
		this.#allowMachine({ mutating: false, allow });
		this.#requireVms();
		const machine = this.#listed(
			(m) => m.name === name,
			`There is no machine called ${name}`,
		);
		this.#requireOpenableName(machine.name);
		const enrolment = this.#o.enrolmentOf?.(machine.id);
		const view = (
			state: FilesMachineState,
			text: string | null = null,
		): FilesMachineView => ({
			id: machine.id,
			name: machine.name,
			box: machine.box,
			address: machine.ip,
			user: enrolment?.user ?? null,
			state,
			text,
		});
		// what the list says of a machine of an away server is old; only an address it had is worth a try, as for its terminal
		if (machine.offline && (machine.state !== "running" || !machine.ip)) {
			const box = this.#o.boxName?.(machine.box) ?? "The other server";
			return view("away", `${box} is away`);
		}
		const op = machine.busy?.op;
		if (op === "move" || op === "restore") {
			const doing = op === "move" ? "moved" : "restored";
			return view("off", `${machine.name} is being ${doing}`);
		}
		if (machine.state !== "running")
			return view("off", `${machine.name} ${STOPPED[machine.state]}`);
		if (!enrolment) return view("setup");
		if (!machine.ip)
			return view("starting", `${machine.name} has no address yet`);
		const held = this.#heldFor(machine.id, machine.name);
		let probe: NodeProbe;
		try {
			probe = await held.probe();
		} catch (error) {
			if (!(error instanceof HelperUnavailable)) throw error;
			// the connection never started: that is neod's to say, not the machine's silence
			if (error.own !== undefined) return view("notstarted", error.own);
			const { cause } = error;
			// neod's own sentence about a changed key; ssh's words about anything else are not shown
			if (cause instanceof NeoError && cause.code === "CONFLICT")
				return view("hostkey", cause.message);
			// ssh got an answer and was turned away: the machine is there, so it must not read as silent
			return cause instanceof Error && KEY_REFUSED.test(cause.message)
				? view("keyrefused")
				: view("unreachable");
		}
		if (probe.ok) return view("ready");
		return view(
			"node",
			probe.reason === "missing" ? null : probeMessage(machine.name, probe),
		);
	}

	#byUuid(
		where: FilesWhere,
		uuid: string,
		options: { mutating: boolean; allow?: AllowShells },
	): FilesService {
		// first: without it nothing is said about which machines there are
		this.#allowMachine(options);
		if (where.session !== undefined || where.server !== undefined) {
			throw new MachineFilesRefusal(
				400,
				"INVALID",
				"Name a machine, a session or a server, only one of them",
			);
		}
		this.#requireVms();
		const machine = this.#listed(
			(m) => m.id === uuid,
			"There is no such machine",
		);
		this.#requireOpenableName(machine.name);
		// looked up at every call: access that was taken back is refused at once
		if (!this.#o.enrolmentOf?.(machine.id)) {
			throw new MachineFilesRefusal(
				409,
				"CONFLICT",
				`${machine.name} has no terminal access set up (Machines > ${machine.name} > Terminal access)`,
			);
		}
		return this.#heldFor(machine.id, machine.name).service;
	}

	/** A caller that cannot say what this request may do reaches no machine. */
	#allowMachine({
		mutating,
		allow,
	}: {
		mutating: boolean;
		allow?: AllowShells;
	}): void {
		if (!allow) {
			throw new MachineFilesRefusal(
				403,
				"FORBIDDEN",
				"Machines are not available here.",
			);
		}
		allow(mutating ? "change" : "view", "machine");
	}

	#requireVms(): void {
		if (!this.#o.vmsEnabled()) {
			throw new MachineFilesRefusal(
				501,
				"UNAVAILABLE",
				"Files of machines are not available (terminal.vms is off)",
			);
		}
	}

	#requireOpenableName(name: string): void {
		if (!openableName(name)) {
			throw new MachineFilesRefusal(
				409,
				"CONFLICT",
				"neod cannot open the files of a machine with this name",
			);
		}
	}

	/** One machine of neod's list; 503 while the list was not read, 404 when it is not in it. */
	#listed(wanted: (m: Machine) => boolean, unknown: string): Machine {
		const machines = this.#o.machines?.();
		if (!machines) {
			throw new MachineFilesRefusal(
				503,
				"UNAVAILABLE",
				"The machines are not read yet; try again in a moment",
			);
		}
		const found = machines.find(wanted);
		if (!found) throw new MachineFilesRefusal(404, "NOT_FOUND", unknown);
		return found;
	}

	#server(
		where: FilesWhere,
		{ mutating, allow }: { mutating: boolean; allow?: AllowShells },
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
			driver: () => {
				// the driver finds a machine by name: asked again at every connection that it is still the same one
				const now = this.#o.machines?.();
				if (
					id !== undefined &&
					now &&
					now.find((m) => m.name === name)?.id !== id
				) {
					const gone = `${name} is not the machine whose files were opened any more`;
					throw new HelperUnavailable(gone, { own: gone });
				}
				return this.#o.driver();
			},
			target: name,
		});
		const service = new FilesService({
			executor,
			user: name,
			machine: name,
			placesExist: true,
			maxUploadBytes:
				this.#o.maxUploadBytes ??
				this.#o.host()?.maxUploadBytes ??
				FILES.DEFAULT_MAX_UPLOAD_BYTES,
			// Each call is an ssh connection: fewer at once than on the host.
			maxQuick: 4,
			maxTransfers: 2,
			quickTimeoutMs: this.#o.quickTimeoutMs,
		});
		return { service, probe: () => executor.probe({ fresh: true }) };
	}
}

interface Held extends BuiltMachineFiles {
	name: string;
}
