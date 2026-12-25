import { randomBytes } from "node:crypto";
import {
	closedAfterTyped,
	type HostKeyProbe,
	type KeyForwardingOutcome,
	RemoteError,
	type ServerAuthReport,
	type ServerEndpoint,
	type ServerFacts,
	type ServerHop,
	type ServerReportHandler,
	ServerSignInError,
	type SshServerDriver,
	type SshServerKeyInstall,
	serverFailureText,
	TypedPasswordError,
} from "@neo/host";
import type { PasswordRefusal, SshServerAddInput } from "@neo/shared";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { generateKey } from "../vault/keys.js";
import { ServerConnections } from "./connect.js";
import { ServerKeys, ServerPasswords } from "./keys.js";
import { SshServerService, type SshServerServiceDeps } from "./service.js";
import { SshServerStore } from "./store.js";
import { VsCodeSwitches } from "./vscode-switch.js";

// What the tests of the saved servers share: the real store, keys and service over a database in memory, and a driver that
// stands for the servers. It asks for a password the way ssh's askpass does (through the getter), and reports like the real one.

export const PASSWORD = "pw-PLANTED-7f3a9c";
export const JUMP_PASSWORD = "pw-JUMP-PLANTED-41b2";

export const hostKey = (letter: string) => ({
	type: "ssh-ed25519",
	key: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${letter.repeat(43)}`,
	fingerprint: `SHA256:${letter.repeat(43)}`,
});

/** One server the fake driver knows, by address. */
export interface FakeHost {
	letter?: string;
	password?: string;
	methods?: string[];
	/** The password login ends in this instead. */
	refuse?: PasswordRefusal;
	unreachable?: boolean;
	tmux?: boolean;
	/** The key login fails. */
	keyRefused?: boolean;
	/** What removing neod's line finds. */
	remove?: "removed" | "absent" | "fails";
	/** What changing the options of neod's line finds. */
	forwarding?: KeyForwardingOutcome | "fails";
}

export interface FakeCall {
	op: "probe" | "installKey" | "test" | "removeKey" | "keyForwarding";
	address: string;
	/** Whether the key line was to allow forwarding (installKey, keyForwarding). */
	forwarding?: boolean;
	signIn?: "key" | "password";
	gate?: string;
	/** What the getters gave when ssh asked, by hop. */
	sent: { hop: "dest" | "jump"; password: string | null }[];
}

export class FakeDriver implements SshServerDriver {
	readonly hosts: Record<string, FakeHost> = {
		"192.168.1.50": { password: PASSWORD },
		"192.168.1.51": { password: PASSWORD, letter: "b" },
		"bastion.example.com": { password: JUMP_PASSWORD, letter: "j" },
	};
	readonly calls: FakeCall[] = [];
	/** The servers whose waiting sign-ins were told that the password changed. */
	readonly changed: string[] = [];
	/** What each test was given to leave by. */
	readonly signals: (AbortSignal | undefined)[] = [];
	/** Runs while an install is on its way. */
	onInstall?: () => Promise<void>;

	#host(address: string): FakeHost {
		const host = this.hosts[address];
		if (!host || host.unreachable)
			throw new RemoteError(
				"unreachable",
				"connect to host x port 22: Connection timed out",
				"dest",
			);
		return host;
	}

	#call(op: FakeCall["op"], address: string): FakeCall {
		const call: FakeCall = { op, address, sent: [] };
		this.calls.push(call);
		return call;
	}

	/** One password hop signing in, as ssh with its askpass does. */
	#passwordLogin(
		call: FakeCall,
		hop: "dest" | "jump",
		at: { address: string },
		get: () => string | null,
		report?: ServerReportHandler,
	): void {
		const host = this.hosts[at.address];
		const password = get();
		if (password === null) throw new ServerSignInError(hop, "changed");
		call.sent.push({ hop, password });
		const reason: PasswordRefusal | undefined =
			host?.refuse ?? (password === host?.password ? undefined : "password");
		if (!reason) return;
		const refused: ServerAuthReport = {
			hop,
			result: "refused",
			reason,
		};
		report?.(refused);
		throw new ServerSignInError(hop, {
			reason,
		});
	}

	#jump(
		call: FakeCall,
		jump: ServerHop | undefined,
		report?: ServerReportHandler,
	): void {
		if (jump?.signIn.kind === "password")
			this.#passwordLogin(call, "jump", jump, jump.signIn.password, report);
	}

	#pinned(at: { address: string; hostKey: string }): void {
		const host = this.#host(at.address);
		if (at.hostKey !== hostKey(host.letter ?? "a").key)
			throw new RemoteError("host-key-changed", "host key changed", "dest");
	}

	async probe(
		target: { address: string; jump?: ServerHop },
		report?: ServerReportHandler,
	): Promise<HostKeyProbe> {
		const call = this.#call("probe", target.address);
		try {
			this.#jump(call, target.jump, report);
			const host = this.#host(target.address);
			return {
				hostKey: hostKey(host.letter ?? "a"),
				authMethods: host.methods ?? ["publickey", "password"],
				error: null,
			};
		} catch (error) {
			if (!(error instanceof RemoteError)) throw error;
			return { hostKey: null, authMethods: [], error };
		}
	}

	/** Like the real one, a refused or failed login is thrown as the sentence the owner reads. */
	async installKey(o: SshServerKeyInstall): Promise<void> {
		try {
			await this.#install(o);
		} catch (error) {
			if (!(error instanceof RemoteError)) throw error;
			const { address, port, user, jump } = o.target;
			throw serverFailureText(error, {
				name: o.name ?? address,
				address,
				port,
				user,
				jumpName: o.jumpName,
				jumpUser: jump?.user,
			});
		}
	}

	async #install(o: SshServerKeyInstall): Promise<void> {
		const call = this.#call("installKey", o.target.address);
		call.forwarding = o.forwarding === true;
		await this.onInstall?.();
		this.#jump(call, o.target.jump, o.report);
		this.#pinned(o.target);
		if (typeof o.password === "string") {
			call.sent.push({ hop: "dest", password: o.password });
			const host = this.hosts[o.target.address];
			if (host?.refuse === "closed")
				throw closedAfterTyped(o.name ?? o.target.address);
			if (o.password !== host?.password)
				throw new TypedPasswordError("INVALID", "Wrong user or password.");
			return;
		}
		call.signIn = "password";
		call.gate = o.password.gate;
		this.#passwordLogin(call, "dest", o.target, o.password.saved, o.report);
		o.report?.({ hop: "dest", result: "ok" });
	}

	async test(
		ep: ServerEndpoint,
		report?: ServerReportHandler,
		signal?: AbortSignal,
	): Promise<ServerFacts> {
		this.signals.push(signal);
		const call = this.#call("test", ep.address);
		call.signIn = ep.signIn.kind;
		if (ep.signIn.kind === "password") call.gate = ep.signIn.gate;
		this.#jump(call, ep.jump, report);
		this.#pinned(ep);
		const host = this.#host(ep.address);
		if (ep.signIn.kind === "password") {
			this.#passwordLogin(call, "dest", ep, ep.signIn.password, report);
			report?.({ hop: "dest", result: "ok" });
		} else if (host.keyRefused)
			throw new RemoteError("auth", "Permission denied (publickey).", "dest");
		return { system: "Linux 6.12.0", tmux: host.tmux ?? true, sftp: true };
	}

	signInChanged(server: string): void {
		this.changed.push(server);
	}

	async removeKey(
		ep: ServerEndpoint,
		_comment: string,
		report?: ServerReportHandler,
	): Promise<"removed" | "absent"> {
		const call = this.#call("removeKey", ep.address);
		call.signIn = ep.signIn.kind;
		this.#jump(call, ep.jump, report);
		this.#pinned(ep);
		if (ep.signIn.kind === "password")
			this.#passwordLogin(call, "dest", ep, ep.signIn.password, report);
		const found = this.#host(ep.address).remove ?? "removed";
		if (found === "fails")
			throw new RemoteError("failed", "the key could not be removed", "dest");
		return found;
	}

	async keyForwarding(
		ep: ServerEndpoint,
		_comment: string,
		forwarding: boolean,
		report?: ServerReportHandler,
	): Promise<KeyForwardingOutcome> {
		const call = this.#call("keyForwarding", ep.address);
		call.signIn = ep.signIn.kind;
		call.forwarding = forwarding;
		this.#jump(call, ep.jump, report);
		this.#pinned(ep);
		if (ep.signIn.kind === "password")
			this.#passwordLogin(call, "dest", ep, ep.signIn.password, report);
		const found = this.#host(ep.address).forwarding ?? "changed";
		if (found === "fails")
			throw new RemoteError("failed", "the key could not be changed", "dest");
		return found;
	}
}

export const WHO = { actor: "owner1", ip: "192.168.1.10" };

export function servers() {
	const db: Db = openDb(":memory:");
	runMigrations(db);
	const clock = { now: 1_800_000_000_000 };
	const now = () => clock.now;
	const dataKey = randomBytes(32);
	const secrets = new SecretStore(db, dataKey, now);
	const vault = { db, dataKey, now };
	generateKey(vault, WHO, { name: "work" });
	const store = new SshServerStore(db, now);
	const switches = new VsCodeSwitches(db, now);
	const keys = new ServerKeys(secrets, vault, (id) => switches.on(id));
	/** What a removal takes off first; set by the tests that need it. */
	const hooks: { beforeRemove?: SshServerServiceDeps["beforeRemove"] } = {};
	const driver = new FakeDriver();
	const passwords = new ServerPasswords(secrets, store, now, (id) =>
		driver.signInChanged(id),
	);
	const connections = new ServerConnections({
		store,
		keys,
		passwords,
		db,
		clock: now,
	});
	/** What the service told the session list to do, in order, with what was still stored then. */
	const events: string[] = [];
	const running: { target: string; state: "running" | "ended" }[] = [];
	const service = new SshServerService({
		store,
		keys,
		passwords,
		connections,
		driver,
		beforeRemove: async (row, who) =>
			(await hooks.beforeRemove?.(row, who)) ?? null,
		sessions: () => ({
			list: () => running,
			endTarget: (target) =>
				events.push(
					`end ${target} keys=${secrets.list("ssh-servers/").length} row=${store.get(target) ? "yes" : "no"}`,
				),
			closeTarget: (target) => events.push(`close ${target}`),
			endKept: (target) => events.push(`kept ${target}`),
			askAgain: (target) => events.push(`again ${target}`),
			anotherWay: (target) => events.push(`way ${target}`),
		}),
		db,
		clock: now,
	});

	const addInput = (
		over: Partial<SshServerAddInput> & { address?: string } = {},
	): SshServerAddInput => {
		const address = over.address ?? "192.168.1.50";
		return {
			name: "web-02",
			address,
			port: 22,
			user: "user",
			trustedFingerprint: hostKey(driver.hosts[address]?.letter ?? "a")
				.fingerprint,
			signIn: { kind: "key", key: { source: "own" } },
			...over,
		};
	};
	const withPassword = (
		over: Parameters<typeof addInput>[0] = {},
		password = PASSWORD,
	) =>
		service.add(
			addInput({ signIn: { kind: "password", password }, ...over }),
			WHO,
		);
	const bastion = (password = JUMP_PASSWORD) =>
		withPassword(
			{ name: "bastion", address: "bastion.example.com", user: "jumper" },
			password,
		);

	const rows = () => db.select().from(audit).all();
	const auditLines = () =>
		rows()
			.filter((r) => r.action.startsWith("ssh-server."))
			.map((r) => `${r.action} ${r.target}`);

	return {
		db,
		clock,
		secrets,
		vault,
		store,
		keys,
		passwords,
		connections,
		driver,
		service,
		switches,
		hooks,
		events,
		running,
		addInput,
		withPassword,
		bastion,
		rows,
		auditLines,
		close: (): void => {
			db.$client.close();
		},
	};
}

/** Every value of every table, as text (the sealed secrets as bytes). */
export function everything(db: Db): string {
	const tables = db.$client
		.prepare("select name from sqlite_master where type = 'table'")
		.pluck()
		.all() as string[];
	return tables
		.map((table) =>
			db.$client
				.prepare(`select * from "${table}"`)
				.raw()
				.all()
				.map((row) =>
					(row as unknown[])
						.map((v) => (Buffer.isBuffer(v) ? v.toString("latin1") : String(v)))
						.join("|"),
				)
				.join("\n"),
		)
		.join("\n");
}

/** The forms a secret could hide in. */
export const formsOf = (secret: string): string[] => [
	secret,
	Buffer.from(secret).toString("base64"),
	JSON.stringify(secret).slice(1, -1),
];
