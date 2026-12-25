// Passkeys (WebAuthn): docs/superpowers/specs/2026-12-13-passkeys-design.md. The passkey store, the in-memory challenge store, the
// relying party, the two account settings and the rules in force (3.3), around `@simplewebauthn/server`. This module checks who
// holds the key and writes no `login.*` / `confirm.*` audit row, checks no TOTP code and does not touch the failure limiter:
// that is `Auth`'s job (`sessions.ts`).
import {
	createHash,
	randomBytes,
	randomUUID,
	timingSafeEqual,
} from "node:crypto";
import {
	CODE_WITH_PASSKEY_NEEDS_2FA,
	MAX_PASSKEYS,
	NETWORKS,
	NeoError,
	type Network,
	NO_PASSKEY_HERE,
	PASSKEY_CHALLENGE_MS,
	PASSKEY_EXISTS,
	PASSKEY_FAILED,
	PASSKEY_LIMIT,
	PASSKEY_TIMEOUT_MS,
	PASSKEY_WRONG_ADDRESS,
	PASSKEYS_NEED_NAME,
	PASSWORDLESS_NEEDS_PASSKEY,
	type PasskeyAccount,
	type PasskeyAccountPatch,
	PasskeyName,
	type PasskeyStatus,
	type PasskeyView,
	PROJECT,
} from "@neo/shared";
import {
	type AuthenticationResponseJSON,
	generateAuthenticationOptions,
	generateRegistrationOptions,
	type PublicKeyCredentialCreationOptionsJSON,
	type PublicKeyCredentialRequestOptionsJSON,
	type RegistrationResponseJSON,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { COSEALG } from "@simplewebauthn/server/helpers";
import { and, count, desc, eq, lt, lte } from "drizzle-orm";
import { readPolicy, writePolicy } from "../access/policy.js";
import type { Db } from "../db/open.js";
import { owner, passkey, setting } from "../db/schema.js";
import { limitKeyOf } from "../drop/internal-protocol.js";
import { readGatewaySettings } from "../gateway/service.js";
import { writeAudit } from "./audit.js";

/**
 * The key types offered and accepted: ES256, EdDSA and RS256, which every authenticator has. The library's default also puts ML-DSA-44
 * first when the Node runtime has it (24.x does, as an experimental WebCrypto algorithm); a browser that took it would make a
 * signature of 2.4 kB, past the bound of `PasskeyAuthenticationResponse` (spec section 12), and no authenticator needs it today.
 */
const ALGORITHMS = [COSEALG.ES256, COSEALG.EdDSA, COSEALG.RS256];

const OWNER = "owner";
const USER_ID_KEY = "passkey.user_id";
// Open requests. The network's number is a ceiling for memory, far above what a household opens.
const MAX_CHALLENGES_PER_NETWORK = 5_000;
const MAX_CHALLENGES_PER_SENDER = 5;

export type CeremonyPurpose = "login" | "register" | "confirm";

export interface Binding {
	purpose: CeremonyPurpose;
	network: Network;
	ip: string;
	/** The request's Origin header. */
	origin: string | undefined;
	/** `ctx.policy.allowedOrigins()` of the request. */
	allowedOrigins: readonly string[];
	/** The session for register/confirm; null for login. */
	sessionId: string | null;
	/** The approved browser that asks, if it is one: its open requests are its own (`senderOf`). */
	deviceId?: string | null | undefined;
}

export type VerifyFailure =
	"challenge" | "unknown" | "user" | "signature" | "counter";

/**
 * The relying party ID: the gateway's base domain (`override` stands in on the mock host only), or null while the panel has no names.
 * Read from the database on every call, so a change of names applies at once and the server, the routers and the CLI agree.
 */
export function rpIdOf(db: Db, override?: string | null): string | null {
	return override ?? readGatewaySettings(db).names?.base ?? null;
}

/**
 * The origins a ceremony may run from: the `https://` ones of `allowed` whose host is the RP ID or under it. On the mock host with RP
 * ID `localhost` it is the `http://localhost:<port>` ones (a secure context, and `localhost` is a valid RP ID).
 */
export function rpOrigins(
	rpId: string,
	allowed: readonly string[],
	mock: boolean,
): string[] {
	return allowed.filter((origin) => {
		let url: URL;
		try {
			url = new URL(origin);
		} catch {
			return false;
		}
		if (mock && rpId === "localhost")
			return url.protocol === "http:" && url.hostname === "localhost";
		return (
			url.protocol === "https:" &&
			(url.hostname === rpId || url.hostname.endsWith(`.${rpId}`))
		);
	});
}

/** The mock host's RP ID (`NEO_MOCK_PASSKEY_RP_ID`, e2e only): honoured when `NEO_HOST` is `mock`, never on a real host. */
export function mockPasskeyRpId(
	host: string | undefined,
	value: string | undefined,
): "localhost" | undefined {
	return host === "mock" && value === "localhost" ? "localhost" : undefined;
}

/** How many passkeys were made for `rpId`: the ones that work. None without an RP ID. */
export function countWorkingPasskeys(db: Db, rpId: string | null): number {
	if (rpId === null) return 0;
	return (
		db.select({ n: count() }).from(passkey).where(eq(passkey.rpId, rpId)).get()
			?.n ?? 0
	);
}

/**
 * Turns "Ask for the code with a passkey" off when it was on, auditing `passkey.code-off`. Returns whether it was on. Every 2FA
 * clear calls it inside its own transaction, so the two never disagree.
 */
export function clearCodeWithPasskeyFlag(
	db: Db,
	now: number,
	by: "panel" | "cli",
): boolean {
	const row = db.select({ on: owner.codeWithPasskey }).from(owner).get();
	if (!row?.on) return false;
	db.update(owner).set({ codeWithPasskey: false }).run();
	writeAudit(db, now, {
		actor: OWNER,
		action: "passkey.code-off",
		detail: { by },
	});
	return true;
}

/**
 * Turns passwordless off when it was on, auditing `passkey.passwordless-off`. Returns whether it was on. `neo reset-password` calls it
 * inside its own transaction (D14).
 */
export function clearPasswordlessFlag(db: Db, now: number): boolean {
	const row = db.select({ on: owner.passwordless }).from(owner).get();
	if (!row?.on) return false;
	db.update(owner).set({ passwordless: false }).run();
	writeAudit(db, now, {
		actor: OWNER,
		action: "passkey.passwordless-off",
	});
	return true;
}

export interface Passkeys {
	rpId(): string | null;
	list(): PasskeyView[];
	countWorking(): number;
	/** Whether the password path is off on `network` (spec 3.3). */
	passwordOffIn(network: Network): boolean;
	/** Passwordless (and not a network's own "Passkey only") is in force: it names the reason for a refusal. */
	passwordlessInForce(): boolean;
	/** "Ask for the code with a passkey" is on and 2FA is set up. */
	codeWithPasskey(): boolean;
	status(network: Network): PasskeyStatus;
	/** The stored flags. */
	account(): PasskeyAccount;
	/**
	 * The checks of 3.2 (throws FORBIDDEN with the spec's texts), writes the owner row and audits `passkey.account`. Only the flags
	 * named in `patch` change; the others keep the stored value.
	 */
	setAccount(patch: PasskeyAccountPatch): void;
	/** The checks only, so a router can refuse before it spends the confirmation. */
	checkAccount(patch: PasskeyAccountPatch): void;
	/** Called inside every 2FA clear; returns whether it was on. Audits `passkey.code-off`. */
	clearCodeWithPasskey(by: "panel" | "cli"): boolean;
	/** `neo reset-password` (D14); returns whether it was on. Audits `passkey.passwordless-off`. */
	clearPasswordless(): boolean;
	/** NOT_FOUND for an unknown id. */
	rename(id: string, name: string): PasskeyView;
	/** NOT_FOUND for an unknown id. `passwordBack`: where password and code came back because of it. */
	remove(
		id: string,
		by: "panel" | "cli",
	): { name: string; passwordBack: Network[] | "all" | null };
	/** "Passkey only" off on every network and passwordless off; audit `passkey.only-off`. */
	onlyOff(): { networks: Network[]; passwordless: boolean };
	/**
	 * The refusals of `registrationOptions` without spending anything (no RP, 20 passkeys, a wrong address), so a router can refuse
	 * before it spends the critical confirmation. Returns the RP ID.
	 */
	checkRegistration(b: Binding): string;
	registrationOptions(
		b: Binding,
	): Promise<PublicKeyCredentialCreationOptionsJSON>;
	verifyRegistration(
		b: Binding,
		challenge: string,
		name: string,
		response: RegistrationResponseJSON,
	): Promise<PasskeyView>;
	/** Login: `allowCredentials` is empty (discoverable); confirm: every working passkey. */
	authenticationOptions(
		b: Binding,
	): Promise<PublicKeyCredentialRequestOptionsJSON>;
	verifyAuthentication(
		b: Binding,
		challenge: string,
		response: AuthenticationResponseJSON,
	): Promise<
		| { ok: true; passkeyId: string }
		| { ok: false; reason: VerifyFailure; passkeyId?: string }
	>;
}

/** A ceremony waiting for its response; only hashes of the challenge and the address are kept. */
interface Entry {
	hash: string;
	purpose: CeremonyPurpose;
	rpId: string;
	origin: string;
	network: Network;
	ipHash: string;
	sessionId: string | null;
	expiresAt: number;
	/** Hash of `senderOf`, and whether it is an approved browser. */
	sender: string;
	approved: boolean;
}

const sha256 = (value: string) =>
	createHash("sha256").update(value).digest("hex");
/** Who asks, for the limit of open requests: an approved browser itself, else the address (from the Internet, an IPv6 /64). */
const senderOf = (b: Binding): string => {
	if (b.deviceId) return `device:${b.deviceId}`;
	return b.network === "internet" ? limitKeyOf(b.ip) : b.ip;
};

/** The entry that goes when a network is full: the oldest of the sender with the most, an approved browser's only as the last. */
const crowded = (list: readonly Entry[]): Entry => {
	const others = list.filter((e) => !e.approved);
	const pool = others.length > 0 ? others : list;
	const held = new Map<string, number>();
	for (const e of pool) held.set(e.sender, (held.get(e.sender) ?? 0) + 1);
	const most = Math.max(...held.values());
	return pool.find((e) => held.get(e.sender) === most) as Entry;
};
const sameHex = (a: string, b: string) =>
	timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

type Row = typeof passkey.$inferSelect;

export function createPasskeys(
	db: Db,
	opts: {
		now(): number;
		totpEnabled(): boolean;
		rpIdOverride?: string | null;
		mock?: boolean;
	},
): Passkeys {
	const { now } = opts;
	const mock = opts.mock === true;
	// The seam is honoured on the mock host only.
	const override = mock ? (opts.rpIdOverride ?? null) : null;
	const rp = () => rpIdOf(db, override);
	const countWorking = () => countWorkingPasskeys(db, rp());
	const working = () => countWorking() > 0;
	const ownerRow = () => db.select().from(owner).get();

	const passwordlessInForce = () =>
		working() && ownerRow()?.passwordless === true;
	const passwordOffIn = (network: Network) =>
		working() &&
		(ownerRow()?.passwordless === true ||
			(network !== "lan" && readPolicy(db).signin[network].passkeyOnly));
	const codeWithPasskey = () =>
		ownerRow()?.codeWithPasskey === true && opts.totpEnabled();
	const offSet = () => ({
		passwordless: passwordlessInForce(),
		networks: NETWORKS.filter((n) => passwordOffIn(n)),
	});

	const viewOf = (row: Row, current: string | null): PasskeyView => ({
		id: row.id,
		name: row.name,
		createdAt: row.createdAt,
		lastUsedAt: row.lastUsedAt,
		lastUsedNetwork: row.lastUsedNetwork,
		deviceType: row.deviceType,
		backedUp: row.backedUp,
		rpId: row.rpId,
		works: current !== null && row.rpId === current,
		counterAlertAt: row.counterAlertAt,
	});

	// ---- the WebAuthn user: one id for every passkey (D13) ----
	const readUserId = (): string | undefined => {
		const row = db
			.select()
			.from(setting)
			.where(eq(setting.key, USER_ID_KEY))
			.get();
		return typeof row?.value === "string" ? row.value : undefined;
	};
	const userId = (): string => {
		const have = readUserId();
		if (have !== undefined) return have;
		db.insert(setting)
			.values({
				key: USER_ID_KEY,
				value: randomBytes(32).toString("base64url"),
				updatedAt: now(),
			})
			.onConflictDoNothing()
			.run();
		return readUserId() as string;
	};

	// ---- challenges: in memory like the login challenges (one process; a restart just asks again) ----
	const entries: Entry[] = [];
	const record = (
		b: Binding,
		purpose: CeremonyPurpose,
		rpId: string,
		challenge: string,
	) => {
		const t = now();
		for (let i = entries.length - 1; i >= 0; i--) {
			if ((entries[i] as Entry).expiresAt <= t) entries.splice(i, 1);
		}
		const sender = sha256(senderOf(b));
		// At most 5 per sender, and its own oldest goes. A full network (its own budget) drops from whoever holds the most.
		const mine = entries.filter((e) => e.sender === sender);
		if (mine.length >= MAX_CHALLENGES_PER_SENDER)
			entries.splice(entries.indexOf(mine[0] as Entry), 1);
		const sameNetwork = entries.filter((e) => e.network === b.network);
		if (sameNetwork.length >= MAX_CHALLENGES_PER_NETWORK)
			entries.splice(entries.indexOf(crowded(sameNetwork)), 1);
		entries.push({
			hash: sha256(challenge),
			purpose,
			rpId,
			origin: b.origin as string,
			network: b.network,
			ipHash: sha256(b.ip),
			sessionId: b.sessionId,
			sender,
			approved: Boolean(b.deviceId),
			expiresAt: t + PASSKEY_CHALLENGE_MS,
		});
	};
	/** Removes the entry first, then compares every binding: a second try with the same challenge finds nothing. */
	const take = (
		challenge: string,
		b: Binding,
		purpose: CeremonyPurpose,
	): Entry | undefined => {
		const hash = sha256(challenge);
		let at = -1;
		// Every live entry is compared, whatever matches, so the time does not tell how close a guess was.
		for (let i = 0; i < entries.length; i++) {
			if (sameHex((entries[i] as Entry).hash, hash)) at = i;
		}
		if (at < 0) return undefined;
		const [entry] = entries.splice(at, 1) as [Entry];
		const ok =
			entry.purpose === purpose &&
			b.purpose === purpose &&
			entry.rpId === rp() &&
			entry.origin === b.origin &&
			entry.network === b.network &&
			entry.ipHash === sha256(b.ip) &&
			entry.sessionId === b.sessionId &&
			now() < entry.expiresAt;
		return ok ? entry : undefined;
	};

	/** The RP and the origin of an options call (spec 2). */
	const rpFor = (whenNone: string): string => {
		const rpId = rp();
		if (rpId === null) throw new NeoError("FORBIDDEN", whenNone);
		return rpId;
	};
	const checkOrigin = (rpId: string, b: Binding) => {
		if (
			b.origin === undefined ||
			!rpOrigins(rpId, b.allowedOrigins, mock).includes(b.origin)
		)
			throw new NeoError("FORBIDDEN", PASSKEY_WRONG_ADDRESS);
	};
	const credentialsOf = (rpId: string) =>
		db
			.select()
			.from(passkey)
			.where(eq(passkey.rpId, rpId))
			.orderBy(passkey.createdAt, passkey.id)
			.all()
			.map((row) => ({
				id: row.credentialId,
				...(row.transports && { transports: row.transports }),
			}));

	const total = () => db.select({ n: count() }).from(passkey).get()?.n ?? 0;

	/** A patch without its `undefined` entries, so a spread never overwrites a stored flag with nothing. */
	const definedOnly = (patch: PasskeyAccountPatch): Partial<PasskeyAccount> =>
		Object.fromEntries(
			Object.entries(patch).filter(([, v]) => v !== undefined),
		) as Partial<PasskeyAccount>;
	const changesOf = (before: PasskeyAccount, next: PasskeyAccount) =>
		(["passwordless", "codeWithPasskey"] as const)
			.filter((k) => before[k] !== next[k])
			.map((k) => `${k}: ${before[k]} -> ${next[k]}`);
	const account = (): PasskeyAccount => {
		const row = ownerRow();
		return {
			passwordless: row?.passwordless === true,
			codeWithPasskey: row?.codeWithPasskey === true,
		};
	};
	const checkAccount = (patch: PasskeyAccountPatch) => {
		const before = account();
		const next: PasskeyAccount = { ...before, ...definedOnly(patch) };
		// Only turning a setting on needs its condition: one that is on already can always be left alone or turned off.
		if (next.passwordless && !before.passwordless && !working())
			throw new NeoError("FORBIDDEN", PASSWORDLESS_NEEDS_PASSKEY);
		if (next.codeWithPasskey && !before.codeWithPasskey && !opts.totpEnabled())
			throw new NeoError("FORBIDDEN", CODE_WITH_PASSKEY_NEEDS_2FA);
	};

	/** The refusals of a registration's options (an RP, the address, the limit); returns the RP ID. Spends nothing. */
	const checkRegistration = (b: Binding): string => {
		const rpId = rpFor(PASSKEYS_NEED_NAME);
		checkOrigin(rpId, b);
		if (total() >= MAX_PASSKEYS) throw new NeoError("FORBIDDEN", PASSKEY_LIMIT);
		return rpId;
	};

	const failed = () => new NeoError("FORBIDDEN", PASSKEY_FAILED);

	return {
		rpId: rp,
		countWorking,
		passwordOffIn,
		passwordlessInForce,
		codeWithPasskey,
		account,
		checkAccount,

		list() {
			const current = rp();
			return db
				.select()
				.from(passkey)
				.orderBy(desc(passkey.createdAt), desc(passkey.id))
				.all()
				.map((row) => viewOf(row, current));
		},

		status(network) {
			return {
				rpId: rp(),
				usable: working(),
				passwordOff: passwordOffIn(network),
				passwordless: passwordlessInForce(),
				withCode: codeWithPasskey(),
			};
		},

		setAccount(patch) {
			checkAccount(patch);
			db.$client.transaction(() => {
				const before = account();
				const next: PasskeyAccount = { ...before, ...definedOnly(patch) };
				const changes = changesOf(before, next);
				if (changes.length === 0) return;
				const changed = db
					.update(owner)
					.set({
						passwordless: next.passwordless,
						codeWithPasskey: next.codeWithPasskey,
					})
					.run().changes;
				if (changed === 0) throw new NeoError("NOT_FOUND", "No owner yet.");
				writeAudit(db, now(), {
					actor: OWNER,
					action: "passkey.account",
					detail: { changes },
				});
			})();
		},

		clearCodeWithPasskey(by) {
			return db.$client.transaction(() =>
				clearCodeWithPasskeyFlag(db, now(), by),
			)();
		},

		clearPasswordless() {
			return db.$client.transaction(() => clearPasswordlessFlag(db, now()))();
		},

		rename(id, name) {
			const parsed = PasskeyName.safeParse(name);
			if (!parsed.success)
				throw new NeoError("INVALID", "A name is 1 to 60 characters.");
			return db.$client.transaction(() => {
				const before = db
					.select()
					.from(passkey)
					.where(eq(passkey.id, id))
					.get();
				if (!before) throw new NeoError("NOT_FOUND", "No such passkey.");
				const row = db
					.update(passkey)
					.set({ name: parsed.data })
					.where(eq(passkey.id, id))
					.returning()
					.get();
				writeAudit(db, now(), {
					actor: OWNER,
					action: "passkey.renamed",
					target: id,
					detail: { from: before.name, to: parsed.data },
				});
				return viewOf(row as Row, rp());
			})();
		},

		remove(id, by) {
			return db.$client.transaction(() => {
				const row = db.select().from(passkey).where(eq(passkey.id, id)).get();
				if (!row) throw new NeoError("NOT_FOUND", "No such passkey.");
				const before = offSet();
				db.delete(passkey).where(eq(passkey.id, id)).run();
				const after = offSet();
				let passwordBack: Network[] | "all" | null = null;
				if (before.passwordless && !after.passwordless) passwordBack = "all";
				else {
					const back = before.networks.filter(
						(n) => !after.networks.includes(n),
					);
					if (back.length > 0) passwordBack = back;
				}
				writeAudit(db, now(), {
					actor: OWNER,
					action: "passkey.removed",
					target: id,
					detail: { name: row.name, by, passwordBack },
				});
				return { name: row.name, passwordBack };
			})();
		},

		onlyOff() {
			return db.$client.transaction(() => {
				const policy = readPolicy(db);
				const networks = NETWORKS.filter((n) => policy.signin[n].passkeyOnly);
				const passwordless = ownerRow()?.passwordless === true;
				for (const n of networks) policy.signin[n].passkeyOnly = false;
				writePolicy(db, policy, "cli", now(), {
					action: "passkey.only-off",
					detail: { networks, passwordless },
				});
				db.update(owner).set({ passwordless: false }).run();
				return { networks, passwordless };
			})();
		},

		checkRegistration: checkRegistration,

		async registrationOptions(b) {
			const rpId = checkRegistration(b);
			const options = await generateRegistrationOptions({
				rpName: PROJECT.name,
				rpID: rpId,
				userName: PROJECT.name,
				userDisplayName: PROJECT.name,
				userID: Buffer.from(userId(), "base64url"),
				attestationType: "none",
				excludeCredentials: credentialsOf(rpId),
				authenticatorSelection: {
					residentKey: "required",
					userVerification: "required",
				},
				supportedAlgorithmIDs: ALGORITHMS,
				timeout: PASSKEY_TIMEOUT_MS,
			});
			record(b, "register", rpId, options.challenge);
			return options;
		},

		async verifyRegistration(b, challenge, name, response) {
			const entry = take(challenge, b, "register");
			if (!entry) throw failed();
			const parsed = PasskeyName.safeParse(name);
			if (!parsed.success)
				throw new NeoError("INVALID", "A name is 1 to 60 characters.");
			let verified: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
			try {
				verified = await verifyRegistrationResponse({
					response,
					expectedChallenge: challenge,
					expectedOrigin: entry.origin,
					expectedRPID: entry.rpId,
					requireUserVerification: true,
					supportedAlgorithmIDs: ALGORITHMS,
				});
			} catch {
				throw failed();
			}
			if (!verified.verified) throw failed();
			const { credential, credentialDeviceType, credentialBackedUp } =
				verified.registrationInfo;
			const t = now();
			return db.$client.transaction(() => {
				if (total() >= MAX_PASSKEYS)
					throw new NeoError("FORBIDDEN", PASSKEY_LIMIT);
				const exists = db
					.select({ id: passkey.id })
					.from(passkey)
					.where(eq(passkey.credentialId, credential.id))
					.get();
				if (exists) throw new NeoError("CONFLICT", PASSKEY_EXISTS);
				const row = db
					.insert(passkey)
					.values({
						id: randomUUID(),
						credentialId: credential.id,
						publicKey: Buffer.from(credential.publicKey),
						counter: credential.counter,
						transports: credential.transports ?? null,
						deviceType: credentialDeviceType,
						backedUp: credentialBackedUp,
						rpId: entry.rpId,
						name: parsed.data,
						createdAt: t,
					})
					.returning()
					.get();
				writeAudit(db, t, {
					actor: OWNER,
					action: "passkey.added",
					target: row.id,
					ip: b.ip,
					detail: {
						name: row.name,
						rpId: row.rpId,
						deviceType: row.deviceType,
						backedUp: row.backedUp,
					},
				});
				return viewOf(row, rp());
			})();
		},

		async authenticationOptions(b) {
			if (b.purpose !== "login" && b.purpose !== "confirm")
				throw new NeoError("INTERNAL", "Not an authentication ceremony.");
			const rpId = rp();
			// No RP and no passkey of it read the same: nothing works here, so the password path stays.
			if (rpId === null || countWorkingPasskeys(db, rpId) === 0)
				throw new NeoError("FORBIDDEN", NO_PASSKEY_HERE);
			checkOrigin(rpId, b);
			const options = await generateAuthenticationOptions({
				rpID: rpId,
				allowCredentials: b.purpose === "confirm" ? credentialsOf(rpId) : [],
				userVerification: "required",
				timeout: PASSKEY_TIMEOUT_MS,
			});
			record(b, b.purpose, rpId, options.challenge);
			return options;
		},

		async verifyAuthentication(b, challenge, response) {
			if (b.purpose !== "login" && b.purpose !== "confirm")
				return { ok: false, reason: "challenge" };
			const entry = take(challenge, b, b.purpose);
			if (!entry) return { ok: false, reason: "challenge" };
			// The row must be of the current RP ID: one made for another domain is never found.
			const row = db
				.select()
				.from(passkey)
				.where(
					and(
						eq(passkey.credentialId, response.id),
						eq(passkey.rpId, entry.rpId),
					),
				)
				.get();
			if (!row) return { ok: false, reason: "unknown" };
			const handle = response.response.userHandle;
			if (handle !== undefined && handle !== "" && handle !== readUserId())
				return { ok: false, reason: "user", passkeyId: row.id };
			let verified: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
			try {
				// Counter 0 on purpose: neo checks the counter itself, so a copied authenticator can be told from a bad signature.
				verified = await verifyAuthenticationResponse({
					response,
					expectedChallenge: challenge,
					expectedOrigin: entry.origin,
					expectedRPID: entry.rpId,
					credential: {
						id: row.credentialId,
						publicKey: new Uint8Array(row.publicKey),
						counter: 0,
						...(row.transports && { transports: row.transports }),
					},
					requireUserVerification: true,
				});
			} catch {
				return { ok: false, reason: "signature", passkeyId: row.id };
			}
			if (!verified.verified)
				return { ok: false, reason: "signature", passkeyId: row.id };
			const received = verified.authenticationInfo.newCounter;
			const t = now();
			// The check and the write are one conditional UPDATE inside a transaction: `row.counter` was read before the
			// signature was verified (an await), so another assertion may have moved the counter since. Zero changed rows means the
			// counter did not advance past the stored one (0 to 0 is fine), so it is a regression against the value stored now.
			const accepted = db.$client.transaction(() => {
				const changed = db
					.update(passkey)
					.set({
						counter: received,
						backedUp: verified.authenticationInfo.credentialBackedUp,
						lastUsedAt: t,
						lastUsedNetwork: b.network,
					})
					.where(
						and(
							eq(passkey.id, row.id),
							received === 0
								? lte(passkey.counter, 0)
								: lt(passkey.counter, received),
						),
					)
					.run().changes;
				if (changed > 0) return true;
				const stored = db
					.select({ counter: passkey.counter })
					.from(passkey)
					.where(eq(passkey.id, row.id))
					.get()?.counter;
				// Removed while the signature was being verified: nothing to alert about.
				if (stored === undefined) return null;
				db.update(passkey)
					.set({ counterAlertAt: t })
					.where(eq(passkey.id, row.id))
					.run();
				writeAudit(db, t, {
					actor: OWNER,
					action: "passkey.counter-regression",
					target: row.id,
					ip: b.ip,
					detail: { network: b.network, stored, received },
				});
				return false;
			})();
			if (accepted === null) return { ok: false, reason: "unknown" };
			return accepted
				? { ok: true, passkeyId: row.id }
				: { ok: false, reason: "counter", passkeyId: row.id };
		},
	};
}
