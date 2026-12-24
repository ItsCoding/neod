import type { ResolvedTerminalTarget, TerminalTargetResolver } from "@neo/host";
import {
	type BoxId,
	type Machine,
	NeoError,
	type TerminalAccess,
	type TerminalTarget,
} from "@neo/shared";
import { and, eq, ne } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { vmTerminalTarget } from "../db/schema.js";

type Row = typeof vmTerminalTarget.$inferSelect;

export interface TerminalTargetsOptions {
	db: Db;
	/** The machines as the server sees them (name, uuid, state, address). */
	machines: () => Machine[];
	/** Epoch ms for the time tmux was last looked for; defaults to the system clock. */
	clock?: () => number;
	/** What the owner calls another box, for a machine whose box is away. */
	boxName?: (box: BoxId) => string | undefined;
}

/**
 * The machines whose VM user got neo's terminal key (2b.6), as terminal targets. A target is reached at the machine's
 * current address, so a new DHCP lease needs nothing; its host keys are kept under the alias stored at enrolment.
 */
export class TerminalTargets implements TerminalTargetResolver {
	readonly #db: Db;
	readonly #machines: () => Machine[];
	readonly #clock: () => number;
	readonly #boxName: (box: BoxId) => string | undefined;
	constructor(options: TerminalTargetsOptions) {
		this.#db = options.db;
		this.#machines = options.machines;
		this.#clock = options.clock ?? Date.now;
		this.#boxName = options.boxName ?? (() => undefined);
	}

	#byUuid(uuid: string): Row | undefined {
		return this.#db
			.select()
			.from(vmTerminalTarget)
			.where(eq(vmTerminalTarget.machineUuid, uuid))
			.get();
	}

	/** The name of the box of a machine when that box is away, else null. */
	#awayFrom(machine: Machine): string | null {
		return machine.offline
			? (this.#boxName(machine.box) ?? "The other box")
			: null;
	}

	/** The enrolment of a machine, found by its uuid (a rename does not lose it). */
	enrolmentOf(machine: Pick<Machine, "id">): Row | undefined {
		return this.#byUuid(machine.id);
	}

	/** The UUID of the machine whose access was set up under this name; a rename since then leaves it. */
	enrolledUnder(name: string): string | undefined {
		return this.#db
			.select()
			.from(vmTerminalTarget)
			.where(eq(vmTerminalTarget.machineName, name))
			.get()?.machineUuid;
	}

	/** The enrolment behind a terminal target id (the machine's current name, or the one it was enrolled under). */
	#rowFor(target: string): { row: Row; machine: Machine | undefined } | null {
		const machines = this.#machines();
		const named = machines.find((m) => m.name === target);
		if (named) {
			const row = this.#byUuid(named.id);
			return row ? { row, machine: named } : null;
		}
		const row = this.#db
			.select()
			.from(vmTerminalTarget)
			.where(eq(vmTerminalTarget.machineName, target))
			.get();
		return row
			? { row, machine: machines.find((m) => m.id === row.machineUuid) }
			: null;
	}

	/** The VM account of a terminal target, if it is one. */
	userOf(target: string): string | undefined {
		return this.#rowFor(target)?.row.user;
	}

	/**
	 * Records the enrolment (a second one for the same machine replaces the first). The name is unique, so a row left by
	 * another machine of that name (one that was deleted) is dropped in the same transaction; its host key aliases are
	 * returned so the caller can forget those keys.
	 */
	save(
		machine: Pick<Machine, "id" | "name">,
		input: { user: string; hostKeyAlias: string; tmux: boolean },
		now: number,
	): string[] {
		const dropped = this.#db.$client.transaction(() => {
			const stale = this.#db
				.select()
				.from(vmTerminalTarget)
				.where(
					and(
						eq(vmTerminalTarget.machineName, machine.name),
						ne(vmTerminalTarget.machineUuid, machine.id),
					),
				)
				.all();
			for (const row of stale) {
				this.#db
					.delete(vmTerminalTarget)
					.where(eq(vmTerminalTarget.machineUuid, row.machineUuid))
					.run();
			}
			this.#db
				.insert(vmTerminalTarget)
				.values({
					machineUuid: machine.id,
					machineName: machine.name,
					user: input.user,
					port: 22,
					enrolledAt: now,
					hostKeyAlias: input.hostKeyAlias,
					tmuxPresent: input.tmux ? 1 : 0,
					tmuxCheckedAt: now,
				})
				.onConflictDoUpdate({
					target: vmTerminalTarget.machineUuid,
					set: {
						machineName: machine.name,
						user: input.user,
						enrolledAt: now,
						hostKeyAlias: input.hostKeyAlias,
						tmuxPresent: input.tmux ? 1 : 0,
						tmuxCheckedAt: now,
					},
				})
				.run();
			return stale.map((row) => row.hostKeyAlias);
		})();
		return dropped.filter((alias) => alias !== input.hostKeyAlias);
	}

	/** Forgets the enrolment. Returns the alias the host keys were kept under, or null when there was none. */
	remove(machine: Pick<Machine, "id">): string | null {
		const row = this.#byUuid(machine.id);
		if (!row) return null;
		this.#db
			.delete(vmTerminalTarget)
			.where(eq(vmTerminalTarget.machineUuid, machine.id))
			.run();
		return row.hostKeyAlias;
	}

	/** Remembers whether tmux is in the machine (kept across restarts). False when the machine has no enrolment. */
	setTmux(
		machine: Pick<Machine, "id">,
		present: boolean,
		now: number,
	): boolean {
		const changed = this.#db
			.update(vmTerminalTarget)
			.set({ tmuxPresent: present ? 1 : 0, tmuxCheckedAt: now })
			.where(eq(vmTerminalTarget.machineUuid, machine.id))
			.run().changes;
		return changed > 0;
	}

	/** A session command found no tmux in the target (called by the terminal driver): the UI knows after a restart too. */
	tmuxMissing(target: string): void {
		const found = this.#rowFor(target);
		if (found)
			this.setTmux({ id: found.row.machineUuid }, false, this.#clock());
	}

	status(machine: Pick<Machine, "id">): TerminalAccess {
		const row = this.#byUuid(machine.id);
		return {
			enrolled: row !== undefined,
			user: (row?.user as TerminalAccess["user"]) ?? null,
			tmux: row && row.tmuxPresent !== null ? row.tmuxPresent === 1 : null,
		};
	}

	async resolve(target: string): Promise<ResolvedTerminalTarget> {
		const found = this.#rowFor(target);
		if (!found)
			throw new NeoError(
				"NOT_FOUND",
				`${target} has no terminal access set up (Machines > ${target} > Terminal access)`,
			);
		const { row, machine } = found;
		if (!machine)
			throw new NeoError("NOT_FOUND", `The machine ${target} does not exist`);
		const away = this.#awayFrom(machine);
		// what the list says of it is old; only an address it had is worth a try
		if (away && (machine.state !== "running" || !machine.ip))
			throw new NeoError(
				"CONFLICT",
				`${away} is away, so neod cannot reach ${machine.name}. Its terminal access and its sessions are kept`,
			);
		if (machine.state !== "running")
			throw new NeoError("CONFLICT", `${machine.name} is not running`);
		if (!machine.ip)
			throw new NeoError(
				"CONFLICT",
				`${machine.name} has no address yet; try again in a moment`,
			);
		return {
			host: machine.ip,
			port: row.port,
			user: row.user,
			hostKeyAlias: row.hostKeyAlias,
		};
	}

	async targets(): Promise<TerminalTarget[]> {
		const machines = this.#machines();
		return this.#db
			.select()
			.from(vmTerminalTarget)
			.all()
			.flatMap((row) => {
				const machine = machines.find((m) => m.id === row.machineUuid);
				// A row whose machine is gone is not a target (it is dropped when the name is used again).
				if (!machine) return [];
				const name = machine.name;
				const state =
					machine.state !== "running"
						? ("stopped" as const)
						: machine.ip
							? ("available" as const)
							: ("unreachable" as const);
				const away = this.#awayFrom(machine);
				return {
					id: name,
					label: name,
					kind: "vm" as const,
					state,
					...(away ? { away } : {}),
				};
			})
			.sort((a, b) => a.id.localeCompare(b.id));
	}
}
