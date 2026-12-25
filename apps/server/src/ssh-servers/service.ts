import { randomUUID } from "node:crypto";
import {
	closedAfterTyped,
	type HostKeyProbe,
	type KeyForwardingOutcome,
	RemoteError,
	type ServerEndpoint,
	type ServerFacts,
	type ServerReportHandler,
	ServerSignInError,
	type ServerWords,
	type SshServerDriver,
	serverFailureText,
	silentAfterTyped,
	TypedPasswordError,
	withoutServerWords,
} from "@neo/host";
import {
	HOST_KEY_CHANGED_WORDS,
	NeoError,
	type SshServerAddInput,
	type SshServerInstallKeyInput,
	type SshServerKeyInput,
	type SshServerPasswordInput,
	type SshServerProbeInput,
	type SshServerProbeResult,
	type SshServerPublicKey,
	type SshServerRemoveInput,
	type SshServerRemoveResult,
	type SshServerSignInView,
	type SshServerTestResult,
	type SshServerTrustInput,
	type SshServerUpdateInput,
	type SshServerUpdateResult,
	type SshServerView,
} from "@neo/shared";
import { writeAudit } from "../auth/audit.js";
import { RateLimiter } from "../auth/ratelimit.js";
import type { Db } from "../db/open.js";
import { boundPassword, isMarked, type ServerConnections } from "./connect.js";
import { notSignedIn, type ServerKeys, type ServerPasswords } from "./keys.js";
import type { SshServerRow, SshServerStore } from "./store.js";
import { wayOf } from "./way.js";

// What the owner does with saved servers (Terminal > Servers). No method returns a password or a private key, and none puts one
// into an error or the audit. A saved password reaches a server only through the getter of a connection (`connect.ts`); one that
// is being typed is tried once, under a gate name of its own.

/** Wrong passwords per client address. */
const WRONG_MAX = 5;
const WRONG_WINDOW_MS = 10 * 60_000;
const WRONG_PASSWORD = "Wrong user or password.";
const TOO_MANY = "Too many wrong passwords. Wait a few minutes and try again.";

/** Who is acting, for the audit and the limit. */
export interface ServerActor {
	actor: string;
	ip: string;
}

/** The session list, as far as a change of a server touches it. */
export interface ServerSessions {
	list(): { target: string; state: "running" | "ended" }[];
	/** Ends the server's sessions in the list. */
	endTarget(target: string): void;
	/** Lets the tabs of a server go; its sessions stay. */
	closeTarget(target: string): void;
	/** Ends the sessions neod keeps itself for the server (no tmux there); those in tmux stay. */
	endKept(target: string): void;
	/** The owner repaired the server: one that did not answer is asked again at the next round, not after its wait. */
	askAgain(target: string): void;
	/**
	 * The server is reached another way now (`way.ts`): what is held open or was allowed for the old one ends. The terminals
	 * are not touched by this.
	 */
	anotherWay(target: string): void;
}

export interface SshServerServiceDeps {
	store: SshServerStore;
	keys: ServerKeys;
	passwords: ServerPasswords;
	connections: ServerConnections;
	driver: SshServerDriver;
	sessions: () => ServerSessions | undefined;
	db: Db;
	clock: () => number;
	/** Takes "VS Code" off a server that is being removed; what may still be there, or null. Runs in the account's key turn. */
	beforeRemove?: (
		row: SshServerRow,
		who: ServerActor,
	) => Promise<string | null>;
}

interface Endpoint {
	address: string;
	port: number;
	user: string;
}

const sameEndpoint = (a: Endpoint, b: Endpoint): boolean =>
	a.address === b.address && a.port === b.port && a.user === b.user;

type ChosenKey = Pick<SshServerRow, "keySource" | "vaultKeyId">;
const sameKey = (a: ChosenKey, b: ChosenKey): boolean =>
	a.keySource === b.keySource && a.vaultKeyId === b.vaultKeyId;

const changedMeanwhile = (name: string): NeoError =>
	new NeoError("CONFLICT", `The sign-in of ${name} was changed. Try again.`);

const otherHostKey = (name: string): NeoError =>
	new NeoError(
		"CONFLICT",
		`${name} now answers with another host key; check again.`,
	);

/** `a`, `a and b`, `a, b and c`. */
const listed = (names: string[]): string =>
	names.length < 2
		? names.join("")
		: `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

const inUse = (name: string, behind: SshServerRow[]): NeoError =>
	new NeoError(
		"CONFLICT",
		`${name} is the jump host of ${listed(behind.map((r) => r.name))}. Change those first.`,
	);

/** A failure of the driver as the owner reads it. */
const textOf = (error: unknown, words: ServerWords): unknown =>
	error instanceof RemoteError ? serverFailureText(error, words) : error;

/** The same for a server that has just had, or has, a password: nothing it wrote is repeated. */
const quietTextOf = (error: unknown, words: ServerWords): unknown =>
	textOf(
		error instanceof RemoteError ? withoutServerWords(error) : error,
		words,
	);

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : "That did not work";

export class SshServerService {
	readonly #o: SshServerServiceDeps;
	readonly #wrong = new RateLimiter(WRONG_MAX, WRONG_WINDOW_MS);
	/** The key operations of one account on one server, one after the other. */
	readonly #queues = new Map<string, Promise<unknown>>();

	constructor(deps: SshServerServiceDeps) {
		this.#o = deps;
	}

	list(): SshServerView[] {
		return this.#o.store.list().map((row) => this.#view(row));
	}

	get(id: string): SshServerView {
		return this.#view(this.#o.store.require(id));
	}

	publicKey(id: string): SshServerPublicKey {
		const row = this.#o.store.require(id);
		if (row.signIn !== "key")
			throw new NeoError(
				"CONFLICT",
				`${row.name} signs in with a saved password.`,
			);
		const { publicLine, fingerprint } = this.#o.keys.publicOf(row);
		return { publicLine, fingerprint };
	}

	/** First contact: the host key and the login methods. Nothing secret is sent to the server. */
	async probe(input: SshServerProbeInput): Promise<SshServerProbeResult> {
		const jumpRow = input.jumpId
			? this.#o.connections.jumpRow(input.jumpId)
			: undefined;
		const words: ServerWords = {
			name: input.address,
			address: input.address,
			port: input.port,
			user: input.user,
			...(jumpRow ? { jumpName: jumpRow.name, jumpUser: jumpRow.user } : {}),
		};
		let probe: HostKeyProbe;
		try {
			probe = await this.#probe(input, jumpRow);
		} catch (error) {
			// the jump host cannot be used: said, not thrown, like every other reason
			if (!(error instanceof NeoError)) throw error;
			return {
				reachable: false,
				hostKey: null,
				authMethods: [],
				error: error.message,
			};
		}
		const { hostKey } = probe;
		return {
			reachable: hostKey !== null,
			hostKey: hostKey
				? { type: hostKey.type, fingerprint: hostKey.fingerprint }
				: null,
			authMethods: hostKey ? probe.authMethods : [],
			error: probe.error ? serverFailureText(probe.error, words).message : null,
		};
	}

	#probe(
		at: Endpoint,
		jumpRow: SshServerRow | undefined,
	): Promise<HostKeyProbe> {
		const jump = jumpRow ? this.#o.connections.hop(jumpRow) : undefined;
		return this.#o.driver.probe(
			{
				address: at.address,
				port: at.port,
				user: at.user,
				...(jump ? { jump } : {}),
			},
			this.#o.connections.report({
				server: null,
				dest: null,
				jump: boundPassword(jumpRow),
			}),
		);
	}

	/** The host key the server presents now, or why there is none (a sentence, thrown). */
	async #offeredKey(
		at: Endpoint,
		jumpRow: SshServerRow | undefined,
		words: ServerWords,
		/** The server signs in with a password: nothing it wrote is repeated. */
		quiet = false,
	) {
		const probe = await this.#probe(at, jumpRow);
		if (!probe.hostKey)
			throw probe.error
				? (quiet ? quietTextOf : textOf)(probe.error, words)
				: new NeoError("UNAVAILABLE", `${words.name} sent no host key`);
		return probe.hostKey;
	}

	async add(
		input: SshServerAddInput,
		who: ServerActor,
	): Promise<SshServerView> {
		const { store, keys, passwords, connections } = this.#o;
		const jumpRow = input.jumpId
			? connections.jumpRow(input.jumpId)
			: undefined;
		store.assertCanInsert(input.name);
		const { signIn } = input;
		const vaultKeyId =
			signIn.kind === "key" && signIn.key.source === "vault"
				? keys.vaultKeyId(signIn.key.id)
				: null;
		const words: ServerWords = {
			name: input.name,
			address: input.address,
			port: input.port,
			user: input.user,
			...(jumpRow ? { jumpName: jumpRow.name, jumpUser: jumpRow.user } : {}),
		};
		// asked again: what is saved is the key whose fingerprint the owner compared
		const hostKey = await this.#offeredKey(input, jumpRow, words);
		if (hostKey.fingerprint !== input.trustedFingerprint)
			throw otherHostKey(input.name);
		const facts =
			signIn.kind === "password"
				? await this.#tryPassword(
						{ ...input, hostKey: hostKey.key },
						signIn.password,
						jumpRow,
						words,
						who,
					)
				: undefined;
		const now = this.#o.clock();
		const row = store.transaction(() => {
			// again: it may have gone, or got a jump host of its own, while the server was asked
			if (input.jumpId) connections.jumpRow(input.jumpId);
			const made = store.insert({
				name: input.name,
				address: input.address,
				port: input.port,
				user: input.user,
				jumpId: input.jumpId ?? null,
				hostKeyType: hostKey.type,
				hostKeyFingerprint: hostKey.fingerprint,
				hostKey: hostKey.key,
				hostKeyTrustedAt: now,
				signIn: signIn.kind,
				keySource: vaultKeyId === null ? "own" : "vault",
				vaultKeyId,
				...(input.colour ? { colour: input.colour } : {}),
				groupName: input.group ?? null,
				keep: input.keep ?? "auto",
				...(facts ? this.#seen(facts) : {}),
			});
			if (signIn.kind === "password") passwords.save(made.id, signIn.password);
			else if (vaultKeyId === null) keys.ensure(made.id);
			return store.require(made.id);
		});
		this.#audit(
			who,
			"ssh-server.add",
			`${row.name} ${row.user}@${row.address}:${row.port}`,
			row,
		);
		if (signIn.kind === "password")
			this.#audit(who, "ssh-server.password-set", row.name, row);
		return this.#view(row);
	}

	/** What a login that worked says about a server. */
	#seen(facts: ServerFacts) {
		const now = this.#o.clock();
		return {
			tmuxPresent: facts.tmux,
			tmuxCheckedAt: now,
			lastAt: now,
			lastOk: true,
			lastText: null,
		};
	}

	/** Takes one of the client's tries, or refuses; `back` gives it back (the password was not the wrong one). */
	#take(who: ServerActor): { back: () => void } {
		if (this.#wrong.take(who.ip, this.#o.clock()) === 0)
			throw new NeoError("FORBIDDEN", TOO_MANY);
		return { back: () => this.#wrong.refund(who.ip) };
	}

	/**
	 * One login with a password that is being typed, before it is saved. Its gate name is new for every try, so a wrong one
	 * blocks nothing; its refusal marks nothing (the jump host's saved password can be refused by it, and is then marked).
	 */
	async #tryPassword(
		at: Endpoint & { hostKey: string },
		password: string,
		jumpRow: SshServerRow | undefined,
		words: ServerWords,
		who: ServerActor,
	): Promise<ServerFacts> {
		const jump = jumpRow ? this.#o.connections.hop(jumpRow) : undefined;
		const endpoint: ServerEndpoint = {
			address: at.address,
			port: at.port,
			user: at.user,
			hostKey: at.hostKey,
			signIn: {
				kind: "password",
				password: () => password,
				gate: `try/${randomUUID()}`,
			},
			...(jump ? { jump } : {}),
		};
		const taken = this.#take(who);
		try {
			const facts = await this.#o.driver.test(
				endpoint,
				this.#o.connections.report({
					server: null,
					dest: null,
					jump: boundPassword(jumpRow),
				}),
			);
			taken.back();
			return facts;
		} catch (error) {
			if (
				error instanceof ServerSignInError &&
				error.hop !== "jump" &&
				error.refusal !== "changed"
			) {
				// these two stay counted: the password may have been the wrong one
				if (error.refusal.reason === "password")
					throw new TypedPasswordError("INVALID", WRONG_PASSWORD);
				if (error.refusal.reason === "closed")
					throw closedAfterTyped(words.name);
				if (error.refusal.reason === "silent")
					throw silentAfterTyped(words.name);
			}
			taken.back();
			throw textOf(error, words);
		}
	}

	async update(
		input: SshServerUpdateInput,
		who: ServerActor,
	): Promise<SshServerUpdateResult> {
		const { store, passwords, connections } = this.#o;
		const { id } = input;
		const ways = this.#watchWays(id);
		const done = store.transaction(() => {
			const row = store.require(id);
			if (input.jumpId != null) {
				if (input.jumpId === id)
					throw new NeoError(
						"CONFLICT",
						"A server cannot be its own jump host.",
					);
				connections.jumpRow(input.jumpId);
				const behind = store.usedAsJumpBy(id);
				if (behind.length > 0) throw inUse(row.name, behind);
			}
			const to = {
				address: input.address ?? row.address,
				port: input.port ?? row.port,
				user: input.user ?? row.user,
			};
			const moved = to.address !== row.address || to.port !== row.port;
			const renamedUser = to.user !== row.user;
			const cleared = {
				hostKey: moved && row.hostKey !== null,
				password: (moved || renamedUser) && passwords.has(id),
			};
			store.update(id, {
				...to,
				...(input.name === undefined ? {} : { name: input.name }),
				...(input.jumpId === undefined ? {} : { jumpId: input.jumpId }),
				...(input.colour === undefined ? {} : { colour: input.colour }),
				...(input.group === undefined ? {} : { groupName: input.group }),
				...(input.keep === undefined ? {} : { keep: input.keep }),
				...(moved
					? {
							hostKey: null,
							hostKeyType: null,
							hostKeyFingerprint: null,
							hostKeyTrustedAt: null,
						}
					: {}),
				...(renamedUser ? { keyInstalledAt: null } : {}),
				...(moved || renamedUser
					? {
							tmuxPresent: null,
							tmuxCheckedAt: null,
							lastAt: null,
							lastOk: null,
							lastText: null,
						}
					: {}),
			});
			// in the same transaction: no connection can pair the new address or user with the old password
			if (moved || renamedUser) passwords.forget(id);
			return {
				row: store.require(id),
				cleared,
				// another way there: what is connected now is to the old one
				reconnect:
					moved ||
					renamedUser ||
					(input.jumpId !== undefined && input.jumpId !== row.jumpId),
			};
		});
		if (done.reconnect) {
			this.#o.sessions()?.endKept(id);
			this.#o.sessions()?.closeTarget(id);
		}
		ways();
		this.#audit(who, "ssh-server.edit", done.row.name, done.row);
		const what = [
			...(done.cleared.password ? ["saved password"] : []),
			...(done.cleared.hostKey ? ["trusted host key"] : []),
		];
		return {
			server: this.#view(done.row),
			cleared: done.cleared,
			message:
				what.length === 0
					? null
					: `The ${what.join(" and the ")} of ${done.row.name} ${what.length > 1 ? "are" : "is"} cleared; check the server again.`,
		};
	}

	/** Trusts the host key the server offers now, when it is the one the owner saw. The saved password stays (design Q6). */
	async trustHostKey(
		input: SshServerTrustInput,
		who: ServerActor,
	): Promise<SshServerView> {
		const { store, connections } = this.#o;
		const row = store.require(input.id);
		const jumpRow = row.jumpId ? connections.jumpRow(row.jumpId) : undefined;
		const hostKey = await this.#offeredKey(
			row,
			jumpRow,
			connections.words(row, jumpRow),
			row.signIn === "password",
		);
		if (hostKey.fingerprint !== input.fingerprint) throw otherHostKey(row.name);
		const ways = this.#watchWays(row.id);
		const saved = store.transaction(() => {
			if (!sameEndpoint(store.require(row.id), row))
				throw changedMeanwhile(row.name);
			const nothingSeen = { lastAt: null, lastOk: null, lastText: null };
			// What a server behind this one says of its old key is settled too; anything else it says stays.
			const said = `${row.name} ${HOST_KEY_CHANGED_WORDS}`;
			const behind = store
				.usedAsJumpBy(row.id)
				.filter((other) => other.lastText?.startsWith(said));
			for (const other of behind) store.update(other.id, nothingSeen);
			return {
				row: store.update(row.id, {
					hostKey: hostKey.key,
					hostKeyType: hostKey.type,
					hostKeyFingerprint: hostKey.fingerprint,
					hostKeyTrustedAt: this.#o.clock(),
					...nothingSeen,
				}),
				behind,
			};
		});
		ways();
		this.#audit(
			who,
			"ssh-server.trust-host-key",
			hostKey.fingerprint,
			saved.row,
		);
		for (const { id } of [saved.row, ...saved.behind])
			this.#o.sessions()?.askAgain(id);
		return this.#view(saved.row);
	}

	/** The changed host key of a server is written down with the fingerprint that was refused. */
	async #noteHostKeyRefused(
		row: SshServerRow,
		who: ServerActor | undefined,
	): Promise<void> {
		const jumpRow = row.jumpId ? this.#o.store.get(row.jumpId) : undefined;
		const probe = await this.#probe(row, jumpRow).catch(() => undefined);
		const offered = probe?.hostKey?.fingerprint;
		if (offered && offered !== row.hostKeyFingerprint)
			this.#audit(who, "ssh-server.host-key-refused", offered, row);
	}

	/**
	 * Runs `fn` after every earlier key operation on the same address, port and user. What was asked for `asked` is not done at
	 * another address, port or user: a password typed for one would go to the other.
	 */
	async #inTurn<T>(asked: SshServerRow, fn: () => Promise<T>): Promise<T> {
		const key = `${asked.address.toLowerCase()}\n${asked.port}\n${asked.user}`;
		const run = (this.#queues.get(key) ?? Promise.resolve()).then(() => {
			const now = this.#o.store.get(asked.id);
			if (now && !sameEndpoint(now, asked))
				throw new NeoError(
					"CONFLICT",
					`${asked.name}'s address, port or user was changed while this waited. Nothing was sent; try again.`,
				);
			return fn();
		});
		const settled = run.then(
			() => {},
			() => {},
		);
		this.#queues.set(key, settled);
		try {
			return await run;
		} finally {
			if (this.#queues.get(key) === settled) this.#queues.delete(key);
		}
	}

	#keyAudit(
		who: ServerActor,
		row: SshServerRow,
		fingerprint: string,
		failed?: unknown,
	): void {
		const code = failed instanceof NeoError ? failed.code : "INTERNAL";
		this.#audit(
			who,
			"ssh-server.key-install",
			`${fingerprint} ${failed === undefined ? "ok" : `failed (${code})`}`,
			row,
		);
	}

	/** Puts neod's key on the server with the account's password, which is used once and not kept. */
	async installKey(
		input: SshServerInstallKeyInput,
		who: ServerActor,
		signal?: AbortSignal,
	): Promise<SshServerView> {
		const { store, keys, connections, driver } = this.#o;
		const asked = store.require(input.id);
		return this.#inTurn(asked, async () => {
			const row = store.require(input.id);
			if (row.signIn !== "key")
				throw new NeoError(
					"CONFLICT",
					`${row.name} signs in with a saved password. Choose "Use a key instead".`,
				);
			if (!row.hostKey)
				throw new NeoError(
					"CONFLICT",
					`Trust ${row.name}'s host key first (Servers › ${row.name}).`,
				);
			const jumpRow = row.jumpId ? connections.jumpRow(row.jumpId) : undefined;
			const jump = jumpRow ? connections.hop(jumpRow) : undefined;
			const key =
				row.keySource === "own" ? keys.ensure(row.id) : keys.publicOf(row);
			const target = {
				address: row.address,
				port: row.port,
				user: row.user,
				hostKey: row.hostKey,
				...(jump ? { jump } : {}),
			};
			const report = connections.report({
				server: row.id,
				dest: null,
				jump: boundPassword(jumpRow),
			});
			const taken = this.#take(who);
			try {
				await driver.installKey({
					target,
					name: row.name,
					jumpName: jumpRow?.name,
					password: input.password,
					publicKeyLine: key.publicKey,
					comment: `neod-${row.id}`,
					report,
					signal,
					...(keys.forwards(row.id) ? { forwarding: true as const } : {}),
				});
			} catch (error) {
				if (!(error instanceof TypedPasswordError)) taken.back();
				this.#keyAudit(who, row, key.fingerprint, error);
				if (/answered with a different host key/.test(messageOf(error))) {
					connections.noteLast(row.id, false, messageOf(error));
					await this.#noteHostKeyRefused(row, who);
				}
				throw error;
			}
			taken.back();
			// the key is looked for by signing in with it: two names of one account are two queues, and their lines can cross
			try {
				await this.#signsInWithKey(row, target, report);
			} catch (error) {
				const why = quietTextOf(error, connections.words(row, jumpRow));
				// shown with the server: a changed host key, say, is met here first
				connections.noteLast(row.id, false, messageOf(why));
				const failed = new NeoError(
					"UNAVAILABLE",
					`neod put its key on ${row.name}, but the key did not sign in. ${messageOf(why)}`,
				);
				this.#keyAudit(who, row, key.fingerprint, failed);
				throw failed;
			}
			const now = this.#o.clock();
			const saved = store.transaction(() => {
				const current = store.require(row.id);
				// another key chosen meanwhile is not on the server
				if (!sameEndpoint(current, row) || !sameKey(current, row))
					throw changedMeanwhile(row.name);
				return store.update(row.id, {
					keyInstalledAt: now,
					lastAt: now,
					lastOk: true,
					lastText: null,
				});
			});
			this.#keyAudit(who, saved, key.fingerprint);
			this.#o.sessions()?.askAgain(saved.id);
			return this.#view(saved);
		});
	}

	/** One login with the server's key, as the session that comes next will make it. */
	async #signsInWithKey(
		row: SshServerRow,
		at: Omit<ServerEndpoint, "signIn">,
		report: ServerReportHandler,
	): Promise<void> {
		const privateKey = this.#o.keys.privateOf(row);
		await this.#o.driver.test(
			{ ...at, signIn: { kind: "key", privateKey } },
			report,
		);
	}

	/**
	 * From a saved password to a key: neod installs its key with the password, signs in with the key, and only then forgets the
	 * password. When any of it fails, nothing is changed (a refused password is marked, as at every login).
	 */
	async useKeyInstead(id: string, who: ServerActor): Promise<SshServerView> {
		const { store, keys, passwords, connections, driver } = this.#o;
		const asked = store.require(id);
		return this.#inTurn(asked, async () => {
			const row = store.require(id);
			if (row.signIn !== "password")
				throw new NeoError(
					"CONFLICT",
					`${row.name} already signs in with a key.`,
				);
			// refuses a marked password, a marked jump host and a missing password before anything is made
			const before = connections.endpoint(row);
			const { jump } = before.endpoint;
			const signIn = before.endpoint.signIn;
			if (signIn.kind !== "password") throw notSignedIn(row.name);
			const key = keys.ensure(row.id);
			try {
				await driver.installKey({
					target: {
						address: row.address,
						port: row.port,
						user: row.user,
						hostKey: before.endpoint.hostKey,
						...(jump ? { jump } : {}),
					},
					name: row.name,
					jumpName: before.words.jumpName,
					password: { saved: signIn.password, gate: signIn.gate },
					publicKeyLine: key.publicKey,
					comment: `neod-${row.id}`,
					report: before.report,
					...(keys.forwards(row.id) ? { forwarding: true as const } : {}),
				});
			} catch (error) {
				this.#keyAudit(who, row, key.fingerprint, error);
				throw error;
			}
			this.#keyAudit(who, row, key.fingerprint);
			const withKey: ServerEndpoint = {
				...before.endpoint,
				signIn: {
					kind: "key",
					privateKey: keys.privateOf({ ...row, keySource: "own" }),
				},
			};
			try {
				await driver.test(withKey, before.report);
			} catch (error) {
				const why = quietTextOf(error, before.words);
				throw new NeoError(
					"UNAVAILABLE",
					`neod put its key on ${row.name}, but the key did not sign in, so the saved password stays. ${messageOf(why)}`,
				);
			}
			const now = this.#o.clock();
			const ways = this.#watchWays(row.id);
			const saved = store.transaction(() => {
				const current = store.require(row.id);
				if (
					!sameEndpoint(current, row) ||
					current.passwordEpoch !== row.passwordEpoch
				)
					throw changedMeanwhile(row.name);
				store.update(row.id, {
					signIn: "key",
					keySource: "own",
					vaultKeyId: null,
					keyInstalledAt: now,
					lastAt: now,
					lastOk: true,
					lastText: null,
				});
				passwords.forget(row.id);
				return store.require(row.id);
			});
			ways();
			this.#audit(who, "ssh-server.password-removed", saved.name, saved);
			this.#o.sessions()?.askAgain(saved.id);
			return this.#view(saved);
		});
	}

	/**
	 * Another key for a server whose chosen key of Security & keys was deleted. The new one is not on the server yet: install it
	 * with the password, or add its line there.
	 */
	chooseKey(input: SshServerKeyInput, who: ServerActor): SshServerView {
		const { store, keys } = this.#o;
		const ways = this.#watchWays(input.id);
		const saved = store.transaction(() => {
			const row = store.require(input.id);
			if (row.signIn !== "key")
				throw new NeoError(
					"CONFLICT",
					`${row.name} signs in with a saved password.`,
				);
			if (!keys.gone(row))
				throw new NeoError("CONFLICT", `${row.name} has its key.`);
			const vaultKeyId =
				input.key.source === "vault" ? keys.vaultKeyId(input.key.id) : null;
			if (vaultKeyId === null) keys.ensure(row.id);
			return store.update(row.id, {
				keySource: input.key.source,
				vaultKeyId,
				keyInstalledAt: null,
				lastAt: null,
				lastOk: null,
				lastText: null,
			});
		});
		ways();
		this.#audit(
			who,
			"ssh-server.key-choose",
			keys.publicOf(saved).fingerprint,
			saved,
		);
		this.#o.sessions()?.askAgain(saved.id);
		return this.#view(saved);
	}

	/** Signs in and looks. A refusal is a result, not an error, and starts nothing. */
	async test(
		id: string,
		who?: ServerActor,
		signal?: AbortSignal,
	): Promise<SshServerTestResult> {
		const { store, connections, driver } = this.#o;
		const row = store.require(id);
		const failed = (
			stage: SshServerTestResult["stage"],
			error: string,
		): SshServerTestResult => {
			connections.noteLast(id, false, error);
			return {
				ok: false,
				stage,
				tmux: null,
				sftp: null,
				system: null,
				error,
			};
		};
		let connection: ReturnType<ServerConnections["endpoint"]>;
		try {
			connection = connections.endpoint(row);
		} catch (error) {
			if (!(error instanceof NeoError)) throw error;
			return failed(row.hostKey ? "auth" : "host-key", error.message);
		}
		let facts: ServerFacts;
		try {
			facts = await driver.test(connection.endpoint, connection.report, signal);
		} catch (error) {
			if (error instanceof NeoError) return failed("auth", error.message);
			if (!(error instanceof RemoteError)) throw error;
			if (error.kind === "host-key-changed")
				await this.#noteHostKeyRefused(row, who);
			const stage =
				error.kind === "unreachable"
					? "reach"
					: error.kind === "auth"
						? "auth"
						: error.kind === "failed"
							? "shell"
							: "host-key";
			return failed(stage, serverFailureText(error, connection.words).message);
		}
		// the address or the sign-in may have been changed while the test ran: then this says nothing about it
		const current = store.get(id);
		if (current && sameEndpoint(current, row))
			store.update(id, {
				...this.#seen(facts),
				...(current.signIn === "key" &&
				current.keyInstalledAt === null &&
				sameKey(current, row)
					? { keyInstalledAt: this.#o.clock() }
					: {}),
			});
		this.#o.sessions()?.askAgain(id);
		return {
			ok: true,
			stage: "done",
			tmux: facts.tmux,
			sftp: facts.sftp,
			system: facts.system,
			error: null,
		};
	}

	/** Saves or changes the password, after it signed in; a server with a key switches to it. */
	async setPassword(
		input: SshServerPasswordInput,
		who: ServerActor,
	): Promise<SshServerView> {
		const { store, passwords, connections } = this.#o;
		const row = store.require(input.id);
		if (!row.hostKey)
			throw new NeoError(
				"CONFLICT",
				`Trust ${row.name}'s host key first (Servers › ${row.name}).`,
			);
		// the server's own mark is not looked at: this is the act that clears it
		const jumpRow = row.jumpId ? connections.jumpRow(row.jumpId) : undefined;
		const facts = await this.#tryPassword(
			{ ...row, hostKey: row.hostKey },
			input.password,
			jumpRow,
			connections.words(row, jumpRow),
			who,
		);
		const ways = this.#watchWays(row.id);
		const saved = store.transaction(() => {
			const current = store.require(row.id);
			if (!sameEndpoint(current, row) || current.hostKey !== row.hostKey)
				throw changedMeanwhile(row.name);
			store.update(row.id, { signIn: "password", ...this.#seen(facts) });
			passwords.save(row.id, input.password);
			return store.require(row.id);
		});
		ways();
		this.#audit(who, "ssh-server.password-set", saved.name, saved);
		this.#o.sessions()?.askAgain(saved.id);
		return this.#view(saved);
	}

	#passwordServer(id: string): SshServerRow {
		const row = this.#o.store.require(id);
		if (row.signIn !== "password")
			throw new NeoError("CONFLICT", `${row.name} signs in with a key.`);
		return row;
	}

	removePassword(id: string, who: ServerActor): SshServerView {
		const row = this.#passwordServer(id);
		const ways = this.#watchWays(id);
		this.#o.passwords.forget(id);
		this.#o.sessions()?.closeTarget(id);
		ways();
		this.#audit(who, "ssh-server.password-removed", row.name, row);
		return this.get(id);
	}

	/**
	 * "Try the saved password again": the mark goes, and the next login asks for it once. Behind a jump host with a marked
	 * password it is that one, as it is what the server's view shows.
	 */
	retryPassword(id: string, who: ServerActor): SshServerView {
		const own = this.#o.store.require(id);
		const jump = own.jumpId ? this.#o.store.get(own.jumpId) : undefined;
		const row = jump && isMarked(jump) ? jump : this.#passwordServer(id);
		this.#o.passwords.retry(row.id);
		this.#o.sessions()?.askAgain(row.id);
		this.#audit(who, "ssh-server.password-retry", row.name, row);
		return this.get(id);
	}

	/** Takes neod's line off the server when asked (best effort: the result says what is known). */
	async #takeKeyOff(row: SshServerRow): Promise<SshServerRemoveResult> {
		const { connections, driver } = this.#o;
		const comment = `neod-${row.id}`;
		let words = connections.words(row);
		try {
			const connection = connections.endpoint(row);
			words = connection.words;
			const found = await driver.removeKey(
				connection.endpoint,
				comment,
				connection.report,
			);
			if (found === "removed") return { keyRemoved: true, message: null };
			return {
				keyRemoved: false,
				message:
					row.signIn === "key"
						? `neod signed in to ${row.name} with its key, but authorized_keys of ${row.user} holds no line that ends in ${comment}. The server takes the key from another place: remove it there.`
						: `authorized_keys of ${row.user} on ${row.name} holds no line that ends in ${comment}.`,
			};
		} catch (error) {
			const why = messageOf(textOf(error, words));
			return {
				keyRemoved: false,
				message: `neod's key was not removed from ${row.name}. ${why} Remove the line that ends in ${comment} from authorized_keys there.`,
			};
		}
	}

	/** Runs `fn` while no other key operation runs on the server's account. */
	keyTurn<T>(id: string, fn: () => Promise<T>): Promise<T> {
		return this.#inTurn(this.#o.store.require(id), fn);
	}

	/**
	 * Sets whether neod's line on the server allows port forwarding, over the server's own sign-in; only that line's options
	 * change. The caller is in the account's key turn.
	 */
	async keyForwarding(
		row: SshServerRow,
		forwarding: boolean,
	): Promise<KeyForwardingOutcome> {
		const { endpoint, words, report } = this.#o.connections.endpoint(row);
		try {
			return await this.#o.driver.keyForwarding(
				endpoint,
				`neod-${row.id}`,
				forwarding,
				report,
			);
		} catch (error) {
			throw (row.signIn === "password" ? quietTextOf : textOf)(error, words);
		}
	}

	/**
	 * Called before a change that may change how `id` is reached; the returned call, after it, tells the session list of every
	 * server that is reached another way now: `id` and the servers behind it.
	 */
	#watchWays(id: string): () => void {
		const { store } = this.#o;
		const way = (each: string): string => {
			const row = store.get(each);
			return row ? wayOf(row, (jump) => store.get(jump)) : "";
		};
		const before = [id, ...store.usedAsJumpBy(id).map((r) => r.id)].map(
			(each) => [each, way(each)] as const,
		);
		return () => {
			for (const [each, was] of before)
				if (way(each) !== was) this.#o.sessions()?.anotherWay(each);
		};
	}

	async remove(
		input: SshServerRemoveInput,
		who: ServerActor,
	): Promise<SshServerRemoveResult> {
		const { store, keys, passwords } = this.#o;
		const unused = (): SshServerRow => {
			const row = store.require(input.id);
			const behind = store.usedAsJumpBy(row.id);
			if (behind.length > 0) throw inUse(row.name, behind);
			return row;
		};
		return this.#inTurn(unused(), async () => {
			const row = unused();
			// first: it needs the server's key, which may be taken off next
			const left = (await this.#o.beforeRemove?.(row, who)) ?? null;
			const result = input.removeKeyFromServer
				? await this.#takeKeyOff(row)
				: { keyRemoved: false, message: null };
			// looked at again: a server may have named this one while the key was taken off
			unused();
			this.#o.sessions()?.endTarget(row.id);
			store.transaction(() => {
				passwords.forget(row.id);
				keys.forget(row.id);
				store.delete(row.id);
			});
			this.#audit(
				who,
				result.keyRemoved
					? "ssh-server.remove key removed"
					: "ssh-server.remove",
				row.name,
				row,
			);
			if (left === null) return result;
			return {
				...result,
				message: [result.message, left].filter(Boolean).join(" "),
			};
		});
	}

	#audit(
		who: ServerActor | undefined,
		action: string,
		target: string,
		row: SshServerRow,
	): void {
		writeAudit(this.#o.db, this.#o.clock(), {
			actor: who?.actor ?? "system",
			...(who ? { ip: who.ip } : {}),
			action,
			target,
			detail: { server: row.id, name: row.name },
		});
	}

	#signInView(row: SshServerRow): SshServerSignInView {
		if (row.signIn === "password")
			return {
				kind: "password",
				savedAt: this.#o.passwords.has(row.id) ? row.passwordSavedAt : null,
			};
		let key: ReturnType<ServerKeys["publicOf"]> | undefined;
		try {
			key = this.#o.keys.publicOf(row);
		} catch (error) {
			// a key that is gone, or the vault being off, must not take the list with it
			if (!(error instanceof NeoError)) throw error;
		}
		return {
			kind: "key",
			source: row.keySource,
			...(key?.vaultKeyName ? { vaultKeyName: key.vaultKeyName } : {}),
			fingerprint: key?.fingerprint ?? null,
			publicLine: key?.publicLine ?? null,
			installedAt: row.keyInstalledAt,
		};
	}

	#refusedView(row: SshServerRow): SshServerView["refused"] {
		const jump = row.jumpId ? this.#o.store.get(row.jumpId) : undefined;
		const marked =
			jump && isMarked(jump) ? jump : isMarked(row) ? row : undefined;
		if (!marked || marked.passwordRefusedAt === null) return null;
		return {
			at: marked.passwordRefusedAt,
			reason: marked.passwordRefusedReason ?? "password",
			by: marked === row ? "dest" : "jump",
		};
	}

	#view(row: SshServerRow): SshServerView {
		return {
			id: row.id,
			name: row.name,
			address: row.address,
			port: row.port,
			user: row.user,
			jumpId: row.jumpId,
			colour: row.colour as SshServerView["colour"],
			group: row.groupName,
			hostKey:
				row.hostKey && row.hostKeyFingerprint && row.hostKeyType
					? {
							type: row.hostKeyType,
							fingerprint: row.hostKeyFingerprint,
							trustedAt: row.hostKeyTrustedAt ?? row.createdAt,
						}
					: null,
			signIn: this.#signInView(row),
			refused: this.#refusedView(row),
			keep: row.keep,
			tmux: row.tmuxPresent,
			last:
				row.lastAt === null
					? null
					: {
							at: row.lastAt,
							ok: row.lastOk ?? false,
							...(row.lastText === null ? {} : { text: row.lastText }),
						},
			usedAsJumpBy: this.#o.store.usedAsJumpBy(row.id).map((r) => r.id),
			sessions: (this.#o.sessions()?.list() ?? []).filter(
				(s) => s.target === row.id && s.state === "running",
			).length,
		};
	}
}
