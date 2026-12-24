import { readFile } from "node:fs/promises";
import type { SpawnTextPty } from "@neo/host";
import {
	type Machine,
	type MachineDetail,
	NeoError,
	type TerminalAccess,
	type TerminalEnrollInput,
	type TerminalInstallTmuxInput,
} from "@neo/shared";
import { writeAudit } from "../auth/audit.js";
import { RateLimiter } from "../auth/ratelimit.js";
import type { Db } from "../db/open.js";
import type { TerminalRegistry } from "../terminal/registry.js";
import type { TerminalTargets } from "../terminal/targets.js";
import { enrolVm } from "../vault/enrol.js";
import type { SshIdentity } from "../vault/identity.js";
import { installTmux } from "../vault/install-tmux.js";
import { listKeys, type VaultEnv } from "../vault/keys.js";
import { removeKnownHost } from "../vault/knownhosts.js";

/** Where the installer puts the tmux settings neo's own tmux server is started with. */
export const TMUX_CONF_PATH = "/usr/share/neo/tmux.conf";
/** Wrong passwords per client address and window: enrolment is not a way to guess a machine's password. */
const MAX_WRONG_PASSWORDS = 5;
const WRONG_PASSWORD_WINDOW_MS = 10 * 60_000;

export interface TerminalAccessOptions {
	db: Db;
	targets: TerminalTargets;
	machines: () => Machine[];
	/** Every machine of every box as the driver lists it: two of one name are both there (the list above keeps one). */
	machinesAll: () => Promise<Machine[]>;
	/** The machine as its box has it now: which one answers to the name, and its network cards. */
	detail: (name: string) => Promise<Pick<MachineDetail, "id" | "nics">>;
	/** Its address as its box answers it now, not as the list remembers it; null where that cannot be read. */
	address: (name: string) => Promise<string | null>;
	/** The vault; without a data key (no secret key file) enrolment is UNAVAILABLE. */
	vault?: VaultEnv;
	identity?: SshIdentity;
	registry: Pick<TerminalRegistry, "endTarget">;
	clock: () => number;
	/** The content of the tmux settings to install in the machine. */
	tmuxConf?: () => Promise<string>;
	spawnPty?: SpawnTextPty;
	/** The machines are pretend (the mock host) and no ssh is stood in for: none is started, their addresses may be real. */
	pretend?: boolean;
	timeoutMs?: number;
	/** The time limit of installing tmux (a package manager is slow); defaults to ten minutes. */
	installTimeoutMs?: number;
	/** Called (and not waited for) once a machine is enrolled: Maintenance collects its updates. A throw is ignored. */
	onEnrolled?: (machine: Pick<Machine, "id" | "name">) => void;
}

/**
 * Setting up and removing the terminal access of a machine (2b.6): the one-time enrolment with the VM user's password
 * (`vault/enrol.ts`), and the record of who is enrolled (`terminal/targets.ts`).
 */
export class TerminalAccessService {
	readonly #o: TerminalAccessOptions;
	readonly #wrongPasswords = new RateLimiter(
		MAX_WRONG_PASSWORDS,
		WRONG_PASSWORD_WINDOW_MS,
	);

	constructor(options: TerminalAccessOptions) {
		this.#o = options;
	}

	/** Machines whose tmux is being installed right now (one install at a time per machine). */
	readonly #installing = new Set<string>();

	#requireRealMachines(): void {
		if (this.#o.pretend)
			throw new NeoError(
				"UNAVAILABLE",
				"Terminal access cannot be set up on the mock host: its machines are not real",
			);
	}

	#machine(name: string): Machine {
		const machine = this.#o.machines().find((m) => m.name === name);
		if (!machine)
			throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
		return machine;
	}

	/** Refuses unless the machine's box answers, right now, the address the login would go to. */
	async #assertStillAt(name: string, ip: string): Promise<void> {
		const now = await this.#o.address(name).catch(() => null);
		if (now === ip) return;
		throw new NeoError(
			"CONFLICT",
			now === null
				? `neod cannot read the address of ${name} on its box right now, and does not send the password to one it only remembers. Try again in a moment, or install the guest agent in it`
				: `${name} has the address ${now} now, not ${ip}. Try again in a moment`,
		);
	}

	status(name: string): TerminalAccess {
		return this.#o.targets.status(this.#machine(name));
	}

	async enroll(
		input: TerminalEnrollInput,
		who: { actor?: string; ip?: string },
	): Promise<TerminalAccess> {
		const { vault, identity } = this.#o;
		if (!vault || !identity)
			throw new NeoError(
				"UNAVAILABLE",
				'The ssh key vault is off (run "sudo neo secrets init")',
			);
		const machine = this.#machine(input.name);
		// The login goes by the name's address with the password: a name that two machines have (made by hand) says nothing sure.
		const named = (await this.#o.machinesAll()).filter(
			(m) => m.name === machine.name,
		);
		if (named.length > 1)
			throw new NeoError(
				"CONFLICT",
				`Two machines are named ${machine.name}, one on each box. neod does not send a password by a name that two machines have: rename one of them first`,
			);
		if (machine.state !== "running")
			throw new NeoError("CONFLICT", `Start ${machine.name} first`);
		if (!machine.ip)
			throw new NeoError(
				"CONFLICT",
				`${machine.name} has no address yet; try again in a moment`,
			);
		// The login goes from this box straight to the machine's address, with the password. A NAT address of another box is one of
		// that box's own network: from here it is nothing, or another machine.
		if (machine.box !== "local") {
			const { id, nics } = await this.#o.detail(machine.name);
			if (id !== machine.id)
				throw new NeoError(
					"CONFLICT",
					`Another machine answers to the name ${machine.name} now; try again in a moment`,
				);
			if (nics.some((n) => n.source.kind !== "bridge"))
				throw new NeoError(
					"CONFLICT",
					`${machine.name} has a network card that is not on the LAN bridge of its box, so neod may not reach it from here. Connect it to the LAN bridge in its hardware settings, restart it, and try again`,
				);
		}
		this.#requireRealMachines();
		const key = listKeys(vault).find((k) => k.isDefault);
		if (!key)
			throw new NeoError(
				"CONFLICT",
				"Make or import an ssh key first (Settings > Security & keys)",
			);
		const now = this.#o.clock();
		const limiterKey = who.ip ?? "unknown";
		if (this.#wrongPasswords.blocked(limiterKey, now))
			throw new NeoError(
				"FORBIDDEN",
				"Too many wrong passwords. Wait a few minutes and try again.",
			);
		const tmuxConf = await (
			this.#o.tmuxConf ?? (() => readFile(TMUX_CONF_PATH, "utf8"))
		)().catch(() => {
			throw new NeoError(
				"UNAVAILABLE",
				"The tmux settings of neod are missing",
			);
		});

		// Directly before the login: an address the list only remembers may be another machine's by now.
		if (machine.box !== "local")
			await this.#assertStillAt(machine.name, machine.ip);
		let result: Awaited<ReturnType<typeof enrolVm>>;
		try {
			result = await enrolVm({
				machine: { uuid: machine.id, name: machine.name, ip: machine.ip },
				user: input.user,
				password: input.password,
				identity,
				publicKey: key.publicKey,
				tmuxConf,
				spawnPty: this.#o.spawnPty,
				timeoutMs: this.#o.timeoutMs,
			});
		} catch (error) {
			if (
				error instanceof NeoError &&
				error.message === "Wrong user or password"
			)
				this.#wrongPasswords.fail(limiterKey, now);
			throw error;
		}
		this.#wrongPasswords.reset(limiterKey);
		// A row of a deleted machine with this name is replaced; forget what belonged to it.
		const dropped = this.#o.targets.save(
			machine,
			{
				user: input.user,
				hostKeyAlias: result.hostKeyAlias,
				tmux: result.tmux,
			},
			now,
		);
		for (const alias of dropped)
			this.#forgetHostKeys(alias, now, { actor: who.actor, ip: who.ip });
		if (dropped.length > 0) this.#o.registry.endTarget(machine.name);
		// The audit trail says who, which machine and the account; never the password.
		writeAudit(this.#o.db, now, {
			actor: who.actor,
			action: `machine.terminal.enroll ${input.user} ${result.hostKeyFingerprint}`,
			target: machine.name,
			ip: who.ip,
		});
		try {
			this.#o.onEnrolled?.({ id: machine.id, name: machine.name });
		} catch {
			// a listener that fails does not undo the enrolment
		}
		return this.#o.targets.status(machine);
	}

	/**
	 * Installs tmux in an enrolled machine over neo's key, answering the machine's sudo prompt once with the account's
	 * password (`vault/install-tmux.ts`). The flag is stored, so the page knows after a restart; the password is not.
	 */
	async installTmux(
		input: TerminalInstallTmuxInput,
		who: { actor?: string; ip?: string },
	): Promise<TerminalAccess> {
		const { vault, identity } = this.#o;
		if (!vault || !identity)
			throw new NeoError(
				"UNAVAILABLE",
				'The ssh key vault is off (run "sudo neo secrets init")',
			);
		const machine = this.#machine(input.name);
		const enrolment = this.#o.targets.enrolmentOf(machine);
		if (!enrolment)
			throw new NeoError(
				"CONFLICT",
				`Set up terminal access for ${machine.name} first`,
			);
		if (machine.state !== "running")
			throw new NeoError("CONFLICT", `Start ${machine.name} first`);
		if (!machine.ip)
			throw new NeoError(
				"CONFLICT",
				`${machine.name} has no address yet; try again in a moment`,
			);
		const now = this.#o.clock();
		const limiterKey = who.ip ?? "unknown";
		if (this.#wrongPasswords.blocked(limiterKey, now))
			throw new NeoError(
				"FORBIDDEN",
				"Too many wrong passwords. Wait a few minutes and try again.",
			);
		this.#requireRealMachines();
		if (this.#installing.has(machine.id))
			throw new NeoError(
				"CONFLICT",
				`tmux is already being installed in ${machine.name}`,
			);
		this.#installing.add(machine.id);
		const audited = (outcome: string) =>
			writeAudit(this.#o.db, this.#o.clock(), {
				actor: who.actor,
				action: `machine.terminal.install-tmux ${enrolment.user} ${outcome}`,
				target: machine.name,
				ip: who.ip,
			});
		try {
			const result = await installTmux({
				machine: {
					uuid: machine.id,
					name: machine.name,
					ip: machine.ip,
					port: enrolment.port,
				},
				user: enrolment.user,
				password: input.password,
				identity,
				spawnPty: this.#o.spawnPty,
				timeoutMs: this.#o.installTimeoutMs,
			});
			this.#wrongPasswords.reset(limiterKey);
			this.#o.targets.setTmux(machine, true, this.#o.clock());
			audited(result.installed ? "installed" : "was already there");
		} catch (error) {
			if (
				error instanceof NeoError &&
				error.message === "Wrong password or no sudo rights"
			)
				this.#wrongPasswords.fail(limiterKey, now);
			// The audit trail has the code and never what the machine printed or the password.
			audited(`failed (${error instanceof NeoError ? error.code : "error"})`);
			throw error;
		} finally {
			this.#installing.delete(machine.id);
		}
		return this.#o.targets.status(machine);
	}

	#forgetHostKeys(
		alias: string,
		now: number,
		who: { actor?: string; ip?: string },
	): void {
		try {
			removeKnownHost(
				this.#o.db,
				now,
				{ actor: who.actor ?? "owner", ip: who.ip },
				alias,
				22,
			);
		} catch (error) {
			if (!(error instanceof NeoError && error.code === "NOT_FOUND"))
				throw error;
		}
	}

	/** Drops the enrolment row, the pinned host keys and the sessions of a machine. False when it had no enrolment. */
	#forget(
		machine: Pick<Machine, "id" | "name">,
		who: { actor?: string; ip?: string },
	): boolean {
		const alias = this.#o.targets.remove(machine);
		if (alias === null) return false;
		this.#forgetHostKeys(alias, this.#o.clock(), who);
		this.#o.registry.endTarget(machine.name);
		return true;
	}

	/** The machine was deleted: its enrolment must not outlive it (a new machine of that name starts clean). */
	machineDeleted(
		machine: Pick<Machine, "id" | "name">,
		who: { actor?: string; ip?: string },
	): void {
		this.#forget(machine, who);
	}

	/**
	 * Forgets the enrolment and the machine's host keys, and drops its sessions from neo's list. What neo put into the
	 * machine stays there (the `neo-terminal` line of `~/.ssh/authorized_keys`): neo cannot reach it without the key.
	 */
	remove(name: string, who: { actor?: string; ip?: string }): TerminalAccess {
		const machine = this.#machine(name);
		if (!this.#forget(machine, who))
			throw new NeoError("NOT_FOUND", `${name} has no terminal access`);
		const now = this.#o.clock();
		writeAudit(this.#o.db, now, {
			actor: who.actor,
			action: "machine.terminal.remove",
			target: machine.name,
			ip: who.ip,
		});
		return this.#o.targets.status(machine);
	}
}
