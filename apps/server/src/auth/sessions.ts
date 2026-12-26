import {
	createHash,
	randomBytes,
	randomUUID,
	timingSafeEqual,
} from "node:crypto";
import {
	APPROVAL_BUSY,
	APPROVAL_TOO_SOON,
	type ApprovalState,
	type ApproveBrowserResult,
	atServer,
	CONFIRM_CODE_NEEDED,
	CONFIRM_MESSAGE,
	DEVICE_UNKNOWN,
	type LoginAnswer,
	NEED_2FA,
	NETWORKS,
	NEW_PASSWORDS_DIFFER,
	NeoError,
	type Network,
	offersDevices,
	PASSKEY_FAILED,
	PASSKEY_ONLY,
	PASSKEY_ONLY_CONFIRM,
	PASSWORD_CHANGE_PASSKEY,
	PASSWORD_UNCHANGED,
	PASSWORDLESS_CONFIRM,
	PASSWORDLESS_ON,
	SIGNIN_OFF,
	type SignInRule,
} from "@neo/shared";
import type {
	AuthenticationResponseJSON,
	PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import {
	and,
	eq,
	gte,
	inArray,
	isNotNull,
	isNull,
	lte,
	ne,
	type SQL,
} from "drizzle-orm";
import { readPolicy } from "../access/policy.js";
import { createRecords } from "../app-login/public/records.js";
import type { Db } from "../db/open.js";
import {
	appPasskey,
	appPerson,
	loginDevice,
	owner,
	type SessionEnd,
	session,
} from "../db/schema.js";
import { readGatewaySettings } from "../gateway/service.js";
import { writeAudit } from "./audit.js";
import {
	createDevices,
	type DeviceRow,
	type Devices,
	INSECURE_DEVICE_COOKIE,
} from "./devices.js";
import { createPasskeys, type Passkeys } from "./passkeys.js";
import {
	hashPassword,
	passwordProblem,
	verifyDummy,
	verifyPassword,
} from "./password.js";
import { RateLimiter } from "./ratelimit.js";
import type { Confirmation, Requests } from "./requests.js";
import {
	madeOverPlainHttp,
	markPlainHttp,
	PLAIN_HTTP_MAX_MS,
	plainByCookie,
} from "./session-transport.js";
import { checkSetupToken } from "./setup-token.js";
import {
	createSigninLimit,
	FREE_ATTEMPTS,
	PASSKEY_CODE_KEY,
	type SigninKey,
	signinKeyOf,
} from "./signin-limit.js";
import { createTotp, type Totp } from "./totp.js";

export const SESSION_COOKIE = "__Host-neo_session";
// Browsers drop a `__Host-` cookie that is not Secure, so plain HTTP (before the gateway is up) uses this name.
export const INSECURE_SESSION_COOKIE = "neo_session";

/**
 * The `Cookie` header without the plain-HTTP session and device cookies. On an https request both are the `__Host-` cookies only:
 * a sibling app of the zone can toss a `neo_session` cookie (`Domain=<zone>`) into the browser, which could otherwise be
 * the session a logged-out owner then acts in, or a `neo_device` cookie that decides which known device a sign-in binds to.
 * A `__Host-` cookie cannot be set from another host name.
 */
export function withoutPlainCookies(cookie: string): string {
	return cookie
		.split(";")
		.map((part) => part.trim())
		.filter(
			(part) =>
				part !== "" &&
				!part.startsWith(`${INSECURE_SESSION_COOKIE}=`) &&
				!part.startsWith(`${INSECURE_DEVICE_COOKIE}=`),
		)
		.join("; ");
}

/** Only the stand-in session of an API token call (`api-tokens/session.ts`) uses this; a browser session's length is its network's `maxHours`. */
export const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
export const OWNER_ID = "owner";
/** How long a confirmation with password and code (`Auth.confirm`) lets one critical call through. */
export const CRITICAL_MS = 2 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;
/** How far back the clock may be put without that alone ending a sign-in made over plain http. */
const CLOCK_SLACK_MS = 60_000;
const MINUTE_MS = 60 * 1000;

export interface Session {
	id: string;
	ownerId: string;
	createdAt: number;
	lastSeenAt: number;
	expiresAt: number;
	/** The network this session was made on; a request from another network has no session. */
	network: Network;
	/** The known device (`login_device.id`) it was made with. Empty on the stand-in session of an API token call. */
	deviceId: string;
	/**
	 * Set only on the in-process session of an API token call (`api-tokens/session.ts`); a session `Auth` makes never has it.
	 * Such a session is live while its token is (`sessionActive`), not while a row of the `session` table is.
	 */
	tokenId?: string;
}

/** What `login`, `loginTotp` answer: the answer for the page and the `Set-Cookie` values to send (the device and the session cookie). */
export interface LoginResult {
	answer: LoginAnswer;
	setCookies: string[];
	/** The new session, when the answer is `session` (the router derives the CSRF token from it). */
	session?: Session;
}

export interface LoginInput {
	password: string;
	ip: string;
	/** The network the request comes from (`contextFor`). */
	network: Network;
	/** The request's `Cookie` header: the known-device cookie is read from it. */
	cookie?: string | undefined;
	userAgent?: string | undefined;
	/** `__Host-neo_session; Secure` (true) or the plain-HTTP `neo_session` fallback (false). */
	secure: boolean;
	/** `overPlainHttp` of the request. Without it, a cookie without `Secure` from another machine counts as plain http. */
	plainHttp?: boolean | undefined;
}

export interface LoginTotpInput extends Omit<LoginInput, "password"> {
	challenge: string;
	code: string;
}

/** The request side of a passkey step: the page's Origin and the origins the panel answers to (`ctx.policy.allowedOrigins()`). */
interface PasskeyRequest {
	origin?: string | undefined;
	allowedOrigins: readonly string[];
}

export interface LoginPasskeyInput
	extends Omit<LoginInput, "password">,
		PasskeyRequest {
	challenge: string;
	response: AuthenticationResponseJSON;
}

export interface FinishApprovalInput {
	challenge: string;
	ip: string;
	network: Network;
	userAgent?: string | undefined;
	secure: boolean;
	plainHttp?: boolean | undefined;
}

export interface Auth {
	setupWithToken(token: string, password: string): Promise<void>;
	/**
	 * Step one. Three refusals come before the password and never touch the failure limiter: sign-in is off on this network, 2FA is
	 * not set up (off the LAN), the device is unknown and the network takes no new devices. Then the password (limiter as ever);
	 * with 2FA on the answer is a code challenge; a known device gets its session, an unknown one waits for its approval.
	 * The password is also counted for the account (`signin-limit.ts`): after ten, each further attempt waits.
	 */
	login(input: LoginInput): Promise<LoginResult>;
	/**
	 * Step two: the challenge from `login` (5 minutes, single use, same IP and network) and a 6-digit or recovery code. Behind a
	 * password, the first code belongs to the attempt the password was; each further one is counted for the account. Behind a
	 * passkey every code is counted.
	 */
	loginTotp(input: LoginTotpInput): LoginResult;
	/**
	 * The browser that waits for its approval asks: `approved` once the NUC's button or the CLI approved it (the device and the
	 * session are made now and their cookies returned), `waiting`, or `expired` (also for another address or an unknown challenge).
	 */
	finishApproval(input: FinishApprovalInput): {
		state: ApprovalState;
		setCookies: string[];
	};
	/**
	 * A passkey as the second way to prove who signs in (spec 6). Options: the same refusals as `login` that cost the limiter nothing
	 * (sign-in off, an unknown device on a network without new devices), then the passkey ones (`NO_PASSKEY_HERE`, a wrong address).
	 */
	passkeyLoginOptions(
		input: {
			ip: string;
			network: Network;
			cookie?: string | undefined;
		} & PasskeyRequest,
	): Promise<PublicKeyCredentialRequestOptionsJSON>;
	/**
	 * Verifies the passkey behind the limit per address, which counts passkeys apart from passwords (counted before the verify,
	 * reset only by a finished sign-in). Then, like a password:
	 * with "Ask for the code with a passkey" in force a code challenge, else a known device gets its session and a new one waits
	 * for its approval. UNAUTHENTICATED `PASSKEY_FAILED` on every miss.
	 */
	loginPasskey(input: LoginPasskeyInput): Promise<LoginResult>;
	/** The options of a confirm by passkey: every working passkey of the RP ID, bound to `session`. */
	passkeyConfirmOptions(
		session: Session,
		input: { ip: string } & PasskeyRequest,
	): Promise<PublicKeyCredentialRequestOptionsJSON>;
	/**
	 * Confirms a critical call with a passkey (and the 6-digit app code while "Ask for the code with a passkey" is in force), behind
	 * the limit per address for passkeys. The passkey is the first factor and the code is checked only after it verified, in one
	 * call. A call with a code is counted for the browser (`signin-limit.ts`) and may have to wait; the passkey alone is not
	 * counted there.
	 */
	confirmPasskey(
		session: Session,
		input: {
			challenge: string;
			response: AuthenticationResponseJSON;
			code?: string | undefined;
			ip: string;
		} & PasskeyRequest,
	): Promise<void>;
	/** The passkeys, the account settings and the rules in force. */
	passkeys: Passkeys;
	/** The known devices and the waiting approval, shared with the CLI and the settings. */
	devices: Devices;
	/**
	 * Approves a waiting browser from the session's device, with the session's fresh confirmation (`confirm` or
	 * `confirmPasskey`), which only the approval that succeeds spends. A wrong code sets the confirmation aside for this
	 * request alone: no other critical call gets it, and it still ends after 2 minutes.
	 */
	approveBrowser(
		session: Session,
		input: { id: string; code: string; ip: string },
	): ApproveBrowserResult;
	/**
	 * The password now (and, with 2FA on, a current code from the app), then the new one twice, under the rules of the setup and
	 * behind the limits of the sign-in. Ends what `neo reset-password --keep-devices` ends, but keeps `session`. Refused where
	 * the password signs nobody in from the session's network (passwordless, or Passkey only). The caller is the panel.
	 */
	changePassword(
		session: Session,
		input: {
			currentPassword: string;
			newPassword: string;
			newPasswordAgain: string;
			code?: string | undefined;
		},
		ip: string,
	): Promise<void>;
	/**
	 * The password and, with 2FA on, a current 6-digit code, behind the shared failure throttle; then one critical call (set up 2FA,
	 * save the access policy, create an API token) may run within 2 minutes (`consumeCritical`). Throws FORBIDDEN on a miss.
	 */
	confirm(
		session: Session,
		password: string,
		code: string | undefined,
		ip: string,
	): Promise<void>;
	/**
	 * Throws FORBIDDEN with `CONFIRM_MESSAGE` unless `confirm` ran within 2 minutes and no critical call used it yet; clears
	 * it. With `require`, the confirmation must have been made with a passkey; one made another way stays unspent.
	 */
	consumeCritical(session: Session, require?: "passkey"): void;
	/**
	 * Where the password path is allowed: needs the password and a current 6-digit code (INVALID without them). Where it is switched
	 * off (passwordless, or the session's network is Passkey only): needs one confirmation by passkey (`confirmPasskey`, spent here;
	 * FORBIDDEN with `CONFIRM_MESSAGE` without one, or when that confirmation was made another way) and ignores any password. Then
	 * TOTP and the recovery codes are gone. `panel` says the call comes from the owner's browser session, not from an API token or
	 * an Assistant run: where the password is off, anything else is FORBIDDEN before a confirmation is touched (the check is here, not
	 * only in the router).
	 */
	disableTotp(
		session: Session,
		password: string | undefined,
		code: string | undefined,
		ip: string,
		panel: boolean,
	): Promise<void>;
	/** Status, setup and `verify` of the second factor. */
	totp: Totp;
	/**
	 * Takes a `Cookie` request header or a `Set-Cookie` value from `login`; either cookie name is accepted. The session only counts on
	 * the network it was made on, within its idle limit and its length, and while sign-in is on there; else it is ended.
	 */
	validate(cookie: string, network: Network): Session | null;
	/** True when the cookie names a live session of another network (the page says "Sign in again: you are on X now"). */
	otherNetwork(cookie: string, network: Network): boolean;
	/**
	 * Read-only re-check of a session a connection already holds: not revoked, within its idle limit and length. It does not
	 * look at the network (a held socket was judged when it upgraded).
	 */
	isActive(id: string): boolean;
	/** Some live, non-idle session of the owner exists, on any network (the token calls and the Assistant's runs need one). */
	anyLive(): boolean;
	/**
	 * True when the session ended by running out (its idle limit, its length) or because its device signed in again, and so not on
	 * purpose. False for a logout, a revoked device, the sessions 2FA ends, sign-in switched off there, a row with no reason and an
	 * unknown id. It is also false once an end on purpose follows the time-out: the session's device is revoked or gone, sign-in is
	 * switched off on its network, or 2FA is turned on (`revokeOthers`). A run whose own session ended by time goes on under another
	 * live session; any other end stops it.
	 */
	endedByTime(id: string): boolean;
	/** The newest live session of the owner on any network, or null (a run whose own session timed out goes on under it). */
	newestLive(): Session | null;
	/** The id of the cookie's session when it ended by time (idle, length, replaced), else null: a logout may still end it on purpose. */
	timedOutOf(cookie: string): string | null;
	/** Ends a session on purpose (a logout), also one that had already timed out: its run stops. */
	revoke(id: string): void;
	/**
	 * Revokes every session but `keepId` (turning the second factor on); returns how many were live. The others that had already
	 * timed out count as ended on purpose from now on (`endedByTime` false).
	 */
	revokeOthers(keepId: string): number;
	/** A `Set-Cookie` value that removes the browser's cookie. */
	clearCookie(secure?: boolean): string;
}

/** A step-one result waiting for its code; only hashes of the token and the IP are kept. */
interface Challenge {
	hash: string;
	ipHash: string;
	network: Network;
	expiresAt: number;
	/** What made it: a password, or a passkey (then `passkeyId` says which). The code step follows the rules of that method. */
	method: "password" | "passkey";
	passkeyId?: string;
	/** A code was tried against it: the next one is an attempt of its own. */
	codeTried?: boolean;
	/** What the step that made it counted, until that is taken back. */
	counted?: Counted | undefined;
}

/** One attempt as it was counted: for the address, and for the account where the step counts there. */
interface Counted {
	address: string;
	account?: SigninKey | undefined;
}

/** How a sign-in was proven, for the audit row and the approval. */
interface Proof {
	method: "password" | "passkey";
	passkeyId?: string | undefined;
	/** A passkey that also took the 2FA code. */
	withCode: boolean;
}

const CHALLENGE_MS = 5 * 60 * 1000;
const MAX_CHALLENGES = 100;

export interface AuthOptions {
	now(): number;
	/** Seals and opens the TOTP secret. Without it, setup answers UNAVAILABLE and a TOTP code cannot be checked. */
	dataKey?: Buffer;
	maxFailures?: number;
	windowMs?: number;
	/** The mock host's RP ID (`NEO_MOCK_PASSKEY_RP_ID`, e2e only): passed only when `NEO_HOST=mock`. */
	passkeyRpId?: string | null;
}

const sha256 = (value: string) =>
	createHash("sha256").update(value).digest("hex");

const BAD_CREDENTIALS = "Invalid credentials";

type SessionRow = typeof session.$inferSelect;
/** A row `Auth` made: it knows its network and its device. A row of before migration 0059 has neither and is never live. */
type OwnedRow = SessionRow & { network: Network; deviceId: string };
const isOwned = (row: SessionRow): row is OwnedRow =>
	row.network !== null && row.deviceId !== null;

/** The ends that are not on purpose: a run whose session ended this way may go on under another live session. */
const TIME_ENDS: SessionEnd[] = ["idle", "expired", "replaced"];

/**
 * An end on purpose (a logout, turning 2FA on, `neo reset-password`, `neo sessions revoke`) also reaches the sessions in `where` that
 * had already ended by time: their reason becomes `revoked`, so a run that went on under another session stops. `revoked_at` stays,
 * and the audit log keeps the first reason. Returns how many rows changed.
 */
export function endTimedOutOnPurpose(db: Db, where?: SQL): number {
	return db
		.update(session)
		.set({ endedBy: "revoked" })
		.where(
			and(
				isNotNull(session.revokedAt),
				inArray(session.endedBy, TIME_ENDS),
				where,
			),
		)
		.run().changes;
}

/**
 * What a new password ends, by `neo reset-password` and by the change in the panel: every session but `keep` (those that had
 * timed out count as ended on purpose), the sign-in waits, the browsers that wait, and what signs the owner in from outside.
 * Known browsers, API tokens and passkeys of the panel stay. Call it inside the transaction that sets the hash.
 */
export function endSignInsForNewPassword(
	db: Db,
	now: number,
	opts: { requests: Pick<Requests, "endOpen">; keep?: string },
): void {
	const others =
		opts.keep === undefined ? undefined : ne(session.id, opts.keep);
	db.update(session)
		.set({ revokedAt: now, endedBy: "revoked" })
		.where(and(isNull(session.revokedAt), others))
		.run();
	// A session that had already timed out is ended on purpose now too: its run stops.
	endTimedOutOnPurpose(db, others);
	createSigninLimit(db).clearAll();
	// a browser that was waiting asks again, with the new password
	opts.requests.endOpen();
	const person = db
		.select({ id: appPerson.id })
		.from(appPerson)
		.where(eq(appPerson.kind, "owner"))
		.get();
	if (!person) return;
	db.delete(appPasskey).where(eq(appPasskey.personId, person.id)).run();
	createRecords(db, () => now).endFor(person.id);
}

/**
 * The key of the limit per address. Passwords and passkeys are counted apart, and an approved browser apart from everybody
 * else at its address.
 */
function addressKey(
	method: "password" | "passkey",
	ip: string,
	deviceId: string | null | undefined,
): string {
	const key = method === "passkey" ? `passkey:${ip}` : ip;
	return deviceId ? `${key} device:${deviceId}` : key;
}

/**
 * TypeScript lets a function with fewer parameters stand for one with more: a wrapper `(s) => inner(s)` for
 * `consumeCritical(session, require?)` compiles, and the argument is gone. These are the methods of `Impl` that take fewer
 * parameters than `Declared` gives them.
 */
type ShortOfArguments<Impl, Declared> = {
	[K in keyof Declared & keyof Impl]: Declared[K] extends (
		...args: infer Wanted
	) => unknown
		? Impl[K] extends (...args: infer Taken) => unknown
			? Required<Wanted>["length"] extends Required<Taken>["length"]
				? never
				: K
			: never
		: never;
}[keyof Declared & keyof Impl];

export function createAuth(db: Db, opts: AuthOptions): Auth {
	const { now } = opts;
	const limiter = new RateLimiter(opts.maxFailures, opts.windowMs);
	const accountLimit = createSigninLimit(db);
	// `neo signin unlock` runs in another process: it changes the mark, and this process drops its counts per address.
	let unlockMark = accountLimit.unlockMark();
	const addressBlocked = (key: string, t: number): boolean => {
		const mark = accountLimit.unlockMark();
		if (mark !== unlockMark) {
			unlockMark = mark;
			limiter.clear();
		}
		return limiter.blocked(key, t);
	};
	/** A finished sign-in: the counts of this browser at this address start again, for passwords and passkeys. */
	const resetAddress = (ip: string, deviceId: string | null | undefined) => {
		limiter.reset(addressKey("password", ip, deviceId));
		limiter.reset(addressKey("passkey", ip, deviceId));
	};
	/** A refusal that says nothing against the proof: neod takes no new waiting browser just now. */
	const notYet = (error: unknown): boolean =>
		error instanceof NeoError &&
		(error.message === APPROVAL_BUSY || error.message === APPROVAL_TOO_SOON);
	const takeBack = ({ address, account }: Counted): void => {
		limiter.refund(address);
		if (account) accountLimit.refund(account);
	};
	/**
	 * What follows a right proof. Once through, the counts start again (`reset`). Refused only because nothing new may wait,
	 * the sign-in is taken back and nothing more (`undo`): it counts against nobody, and what was counted before it stays.
	 * Any other refusal here comes after a right proof as well, and starts the counts again.
	 */
	const afterProof = <T>(
		work: () => T,
		reset: () => void,
		undo: () => void,
	): T => {
		let result: T;
		try {
			result = work();
		} catch (error) {
			if (notYet(error)) undo();
			else reset();
			throw error;
		}
		reset();
		return result;
	};
	const devices = createDevices(db, now);

	// `maxAgeSeconds` null: a cookie without `Max-Age` ends with the browser's window.
	const cookieOf = (
		value: string,
		maxAgeSeconds: number | null,
		secure: boolean,
	) =>
		`${secure ? SESSION_COOKIE : INSECURE_SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax${maxAgeSeconds === null ? "" : `; Max-Age=${maxAgeSeconds}`}${secure ? "; Secure" : ""}`;

	/**
	 * The sign-in rule of a network, read from the stored policy each time: a stricter save (or `neo access reset`) applies to the
	 * next request. Null for anything that is not one of the three networks (fail closed).
	 */
	const ruleOf = (network: unknown): SignInRule | null =>
		typeof network === "string" &&
		(NETWORKS as readonly string[]).includes(network)
			? readPolicy(db).signin[network as Network]
			: null;

	/**
	 * Whether a live row is still live at `now`, and the time it has seen (never backwards: the clock may jump). A row that ended
	 * (sign-in switched off on its network, past its length, idle for longer than its network's limit) is revoked for good, so
	 * turning the clock back cannot bring it to life again.
	 */
	const liveTime = (row: OwnedRow, rule: SignInRule | null): number | null => {
		const t = Math.max(now(), row.lastSeenAt);
		let ended: SessionEnd | undefined;
		// A session made over plain http ends with the move to https. When that cannot be told, the request is refused.
		let plain: boolean;
		let gone: boolean;
		try {
			plain = madeOverPlainHttp(db, row.id);
			gone = plain && readGatewaySettings(db).locked;
		} catch {
			return null;
		}
		// The device is read again here: one that was revoked while its sign-in ran (or by another process) has no live session.
		const device = db
			.select({ revokedAt: loginDevice.revokedAt })
			.from(loginDevice)
			.where(eq(loginDevice.id, row.deviceId))
			.get();
		if (device === undefined || device.revokedAt !== null) ended = "revoked";
		else if (rule === null || !rule.allowed) ended = "signin-off";
		else if (gone) ended = "signin-off";
		else if (
			t >= Math.min(row.expiresAt, row.createdAt + rule.maxHours * HOUR_MS) ||
			// its few hours would not be few if it was made while the clock was ahead; a small correction is let pass
			(plain && row.createdAt - now() > CLOCK_SLACK_MS)
		)
			ended = "expired";
		else if (
			rule.idleMinutes !== null &&
			t - row.lastSeenAt > rule.idleMinutes * MINUTE_MS
		)
			ended = "idle";
		if (ended === undefined) return t;
		db.update(session)
			.set({ revokedAt: t, endedBy: ended })
			.where(and(eq(session.id, row.id), isNull(session.revokedAt)))
			.run();
		writeAudit(db, t, {
			actor: row.ownerId,
			action: `session.ended ${ended}`,
			target: row.id,
			detail: { network: row.network },
		});
		return null;
	};

	const totp = createTotp(db, opts.dataKey, now);
	const passkeys = createPasskeys(db, {
		now,
		totpEnabled: totp.enabled,
		rpIdOverride: opts.passkeyRpId ?? null,
		// The seam is passed on the mock host only (`main.ts`), so its presence says so.
		mock: opts.passkeyRpId != null,
	});

	// Step-one challenges live in memory like the rate limiter (one process): a restart just asks for the password again.
	const challenges: Challenge[] = [];
	const issueChallenge = (
		ip: string,
		network: Network,
		t: number,
		method: "password" | "passkey",
		counted: Counted,
		passkeyId?: string,
	): string => {
		const token = randomBytes(32).toString("base64url");
		for (let i = challenges.length - 1; i >= 0; i--) {
			if ((challenges[i] as Challenge).expiresAt <= t) challenges.splice(i, 1);
		}
		if (challenges.length >= MAX_CHALLENGES) challenges.shift();
		challenges.push({
			hash: sha256(token),
			ipHash: sha256(ip),
			network,
			expiresAt: t + CHALLENGE_MS,
			method,
			counted,
			...(passkeyId !== undefined && { passkeyId }),
		});
		return token;
	};
	const sameHex = (a: string, b: string) =>
		timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
	// Compares against every live challenge, whatever matches, so the time does not tell how close a guess was.
	const findChallenge = (
		token: string,
		ip: string,
		network: Network,
		t: number,
	) => {
		const hash = sha256(token);
		const ipHash = sha256(ip);
		let found: Challenge | undefined;
		for (const c of challenges) {
			const same = sameHex(c.hash, hash);
			if (
				same &&
				sameHex(c.ipHash, ipHash) &&
				c.network === network &&
				t < c.expiresAt
			)
				found = c;
		}
		return found;
	};
	const dropChallenge = (c: Challenge) => {
		const i = challenges.indexOf(c);
		if (i >= 0) challenges.splice(i, 1);
	};

	const toSession = (row: OwnedRow): Session => ({
		id: row.id,
		ownerId: row.ownerId,
		createdAt: row.createdAt,
		lastSeenAt: row.lastSeenAt,
		expiresAt: row.expiresAt,
		network: row.network,
		deviceId: row.deviceId,
	});

	/** A new session of `device` on `network`; the device's other live sessions end (one session per device). */
	const startSession = (input: {
		ownerId: string;
		ip: string;
		userAgent: string | undefined;
		secure: boolean;
		t: number;
		network: Network;
		device: DeviceRow;
		rule: SignInRule;
		proof: Pick<Proof, "method"> & Partial<Proof>;
		plainHttp: boolean | undefined;
	}): { cookie: string; session: Session } => {
		const { ownerId, ip, userAgent, secure, t, network, device, rule, proof } =
			input;
		const plain = input.plainHttp ?? plainByCookie(secure, ip);
		const lasts = plain
			? Math.min(rule.maxHours * HOUR_MS, PLAIN_HTTP_MAX_MS)
			: rule.maxHours * HOUR_MS;
		const token = randomBytes(32).toString("hex");
		const created = db.$client.transaction(() => {
			// The device may have been revoked while the password was checked (the panel, `neo device revoke`): no session for it then.
			const stillKnown = db
				.select({ id: loginDevice.id })
				.from(loginDevice)
				.where(
					and(eq(loginDevice.id, device.id), isNull(loginDevice.revokedAt)),
				)
				.get();
			if (!stillKnown) throw new NeoError("FORBIDDEN", DEVICE_UNKNOWN);
			const replaced = db
				.update(session)
				.set({ revokedAt: t, endedBy: "replaced" })
				.where(and(eq(session.deviceId, device.id), isNull(session.revokedAt)))
				.run().changes;
			const row = db
				.insert(session)
				.values({
					id: randomUUID(),
					tokenHash: sha256(token),
					ownerId,
					createdAt: t,
					lastSeenAt: t,
					expiresAt: t + lasts,
					ip,
					userAgent: userAgent ?? null,
					lastLoginAt: t,
					network,
					deviceId: device.id,
					passkeyAt: proof.method === "passkey" ? t : null,
				})
				.returning()
				.get() as OwnedRow;
			if (plain) markPlainHttp(db, row.id);
			writeAudit(db, t, {
				actor: ownerId,
				action: "login.success",
				target: row.id,
				ip,
				detail: {
					network,
					deviceId: device.id,
					replaced,
					method: proof.method,
					...(proof.passkeyId !== undefined && { passkeyId: proof.passkeyId }),
					...(proof.withCode !== undefined && { withCode: proof.withCode }),
				},
			});
			return row;
		})();
		devices.touch(device.id, network);
		return {
			// A browser-session cookie when the session has an idle limit; else it lives as long as the session may.
			cookie: cookieOf(
				token,
				rule.idleMinutes === null ? lasts / 1000 : null,
				secure,
			),
			session: toSession(created),
		};
	};

	/** Counts an attempt for the account before anything of it is looked at; FORBIDDEN while it has to wait. */
	const countAttempt = (key: SigninKey, network: Network, t: number) => {
		const failures = accountLimit.take(key, t);
		if (failures === 0)
			throw new NeoError("FORBIDDEN", "Too many attempts, try again later");
		if (failures === FREE_ATTEMPTS)
			writeAudit(db, t, { action: "login.slowed", detail: { network } });
	};

	/** Whether the password that was just checked is still the stored one: the check is slow and it may be changed meanwhile. */
	const stillStored = (passwordHash: string): boolean =>
		db.select({ hash: owner.passwordHash }).from(owner).get()?.hash ===
		passwordHash;

	/**
	 * Password, and the code when TOTP is on, behind the same limits as `login`. Throws FORBIDDEN on a miss; answers the hash
	 * the password was checked against.
	 */
	const checkCredentials = async (
		action: string,
		s: Session,
		password: string,
		code: string | undefined,
		ip: string,
		t: number,
	): Promise<string> => {
		const address = addressKey("password", ip, s.deviceId);
		if (addressBlocked(address, t)) {
			throw new NeoError("FORBIDDEN", "Too many attempts, try again later");
		}
		// Counted before the slow verify, as in `login`.
		const key = signinKeyOf(s.network, s.deviceId);
		countAttempt(key, s.network, t);
		limiter.fail(address, t);
		const row = db.select().from(owner).get();
		let ok = row
			? await verifyPassword(row.passwordHash, password)
			: await verifyDummy(password);
		// The code only after the password, so a wrong password spends no code.
		if (ok && totp.enabled()) {
			ok = code !== undefined && totp.verify(code);
		}
		if (!row || !ok || !stillStored(row.passwordHash)) {
			writeAudit(db, t, { action: `${action}.failure`, target: s.id, ip });
			// FORBIDDEN, not UNAUTHENTICATED: the caller is signed in, and the page treats 401 as signed out.
			throw new NeoError("FORBIDDEN", BAD_CREDENTIALS);
		}
		limiter.reset(address);
		accountLimit.clear(key);
		return row.passwordHash;
	};

	/**
	 * What is settled before the proof and without the limiter: sign-in on this network, the password path not switched off (a
	 * password only), 2FA set up off the LAN (a password only: a verified passkey is two factors, D3) and a device the network lets
	 * in. Returns the network's rule and the known device, if any. Anything unclear refuses.
	 */
	const beforeProof = (
		network: Network,
		cookie: string | undefined,
		method: "password" | "passkey",
	): { rule: SignInRule; device: DeviceRow | null } => {
		const rule = ruleOf(network);
		if (rule === null || !rule.allowed)
			throw new NeoError("FORBIDDEN", SIGNIN_OFF(network));
		if (method === "password") {
			if (passkeys.passwordOffIn(network))
				throw new NeoError(
					"FORBIDDEN",
					passkeys.passwordlessInForce()
						? PASSWORDLESS_ON
						: PASSKEY_ONLY(network),
				);
			if (network !== "lan" && !totp.enabled())
				throw new NeoError("FORBIDDEN", NEED_2FA);
		}
		const device = devices.fromCookie(cookie ?? "");
		if (device === null && rule.newDevices === "none")
			throw new NeoError("FORBIDDEN", DEVICE_UNKNOWN);
		return { rule, device };
	};

	/** The sign-in is proven (password or passkey, and the code): a known device gets its session, an unknown one starts to wait. */
	const proven = (
		input: Omit<LoginInput, "password">,
		rule: SignInRule,
		device: DeviceRow | null,
		t: number,
		proof: Proof,
	): LoginResult => {
		const { ip, network, userAgent, secure, cookie, plainHttp } = input;
		if (device) {
			const started = startSession({
				ownerId: OWNER_ID,
				ip,
				userAgent,
				secure,
				t,
				network,
				device,
				rule,
				proof,
				plainHttp,
			});
			// The device cookie is renewed with every sign-in.
			const renewed = devices.renew(cookie ?? "", secure);
			return {
				answer: { kind: "session" },
				setCookies: renewed ? [renewed, started.cookie] : [started.cookie],
				session: started.session,
			};
		}
		// `beforeProof` refused "none" already; checked again so this can never open a session without a device.
		if (rule.newDevices === "none")
			throw new NeoError("FORBIDDEN", DEVICE_UNKNOWN);
		const via = atServer(rule.newDevices);
		const offered = offersDevices(rule.newDevices);
		const waiting = devices.startApproval({
			deviceName: devices.deviceNameOf(userAgent),
			network,
			ip,
			via,
			devices: offered,
			method: proof.method,
			passkeyId: proof.passkeyId,
			withCode: proof.withCode,
		});
		return {
			answer: {
				kind: "approval",
				challenge: waiting.challenge,
				via,
				code: waiting.code,
				expiresAt: waiting.expiresAt,
				devices: offered,
			},
			setCookies: [],
		};
	};

	/** A confirmation (password, or passkey) is complete: the session's `critical_at` is now and `confirm.success` says how. */
	const markCritical = (
		s: Session,
		t: number,
		ip: string,
		how: {
			method: "password" | "passkey";
			passkeyId?: string;
			withCode?: boolean;
		},
	) => {
		const changed = db
			.update(session)
			.set({ criticalAt: t })
			.where(and(eq(session.id, s.id), isNull(session.revokedAt)))
			.run().changes;
		if (changed === 0) throw new NeoError("UNAUTHENTICATED", "Sign in first");
		// a new confirmation replaces one a wrong code set aside
		setAside.delete(s.id);
		for (const [id, how] of criticalHow)
			if (t - how.at > CRITICAL_MS) criticalHow.delete(id);
		criticalHow.set(s.id, { method: how.method, at: t });
		writeAudit(db, t, {
			actor: s.ownerId,
			action: "confirm.success",
			target: s.id,
			ip,
			detail: how,
		});
	};

	/**
	 * How each live confirmation was made (the session id -> `markCritical`'s method and time). Kept in memory beside the
	 * `critical_at` column, only for a call that must have been confirmed by passkey (`consumeCritical(s, "passkey")`): a server
	 * restart inside the 2 minutes loses it, which fails closed (the owner taps the passkey again).
	 */
	const criticalHow = new Map<
		string,
		{ method: "password" | "passkey"; at: number }
	>();

	/**
	 * One critical call per confirmation: see `Auth.consumeCritical`. With `require`, the confirmation must also have been made that
	 * way (FORBIDDEN with `CONFIRM_MESSAGE`, and the confirmation stays unspent: a later passkey tap replaces it).
	 */
	const consumeCritical = (s: Session, require?: "passkey"): void => {
		const t = now();
		if (require !== undefined && criticalHow.get(s.id)?.method !== require)
			throw new NeoError("FORBIDDEN", CONFIRM_MESSAGE);
		// One statement: two calls at once cannot both pass. A confirmation from the future (the clock went back) does not count.
		const changed = db
			.update(session)
			.set({ criticalAt: null })
			.where(
				and(
					eq(session.id, s.id),
					isNull(session.revokedAt),
					isNotNull(session.criticalAt),
					lte(session.criticalAt, t),
					gte(session.criticalAt, t - CRITICAL_MS),
				),
			)
			.run().changes;
		if (changed === 0) throw new NeoError("FORBIDDEN", CONFIRM_MESSAGE);
		criticalHow.delete(s.id);
	};

	/**
	 * Confirmations a wrong code of a waiting browser set aside (session id -> the request and when it was made). Out of
	 * `critical_at`, so no other critical call finds them; in memory, so a restart asks again.
	 */
	const setAside = new Map<string, { request: string; at: number }>();

	/** The confirmation of `s` as approving the browser of `request` takes it. */
	const confirmationFor = (s: Session, request: string): Confirmation => {
		const t = now();
		const fresh = (at: number | null | undefined): at is number =>
			at != null && at <= t && at >= t - CRITICAL_MS;
		const stored = () =>
			db
				.select({ at: session.criticalAt })
				.from(session)
				.where(and(eq(session.id, s.id), isNull(session.revokedAt)))
				.get()?.at;
		const aside = () => {
			const held = setAside.get(s.id);
			return held?.request === request && fresh(held.at);
		};
		return {
			held: () => fresh(stored()) || aside(),
			keep() {
				const at = stored();
				if (!fresh(at)) return;
				setAside.set(s.id, { request, at });
				db.update(session)
					.set({ criticalAt: null })
					.where(eq(session.id, s.id))
					.run();
				criticalHow.delete(s.id);
			},
			spend() {
				if (fresh(stored())) consumeCritical(s);
				else if (!aside()) throw new NeoError("FORBIDDEN", CONFIRM_MESSAGE);
				setAside.delete(s.id);
			},
		};
	};

	/** The session token of a `Cookie` header or a `Set-Cookie` value (either cookie name). */
	const tokenOf = (cookie: string): string | undefined => {
		const pairs = cookie.split(";").map((part) => part.trim());
		return [SESSION_COOKIE, INSECURE_SESSION_COOKIE]
			.map((name) =>
				pairs
					.find((part) => part.startsWith(`${name}=`))
					?.slice(name.length + 1),
			)
			.find(Boolean);
	};

	const newestLive = (): Session | null => {
		const rows = db
			.select()
			.from(session)
			.where(isNull(session.revokedAt))
			.all();
		let best: OwnedRow | undefined;
		// Every row is judged (an ended one is revoked on the way), not only until the first live one.
		for (const row of rows) {
			if (!isOwned(row) || liveTime(row, ruleOf(row.network)) === null)
				continue;
			if (!best || row.createdAt > best.createdAt) best = row;
		}
		return best ? toSession(best) : null;
	};

	const made = {
		devices,
		passkeys,

		async setupWithToken(token, password) {
			const t = now();
			if (!checkSetupToken(db, token, t, false)) {
				throw new NeoError("UNAUTHENTICATED", "Invalid or expired setup token");
			}
			const problem = passwordProblem(password);
			if (problem) throw new NeoError("INVALID", problem);
			if (db.select().from(owner).get()) {
				throw new NeoError("CONFLICT", "Owner already exists");
			}
			const passwordHash = await hashPassword(password);
			db.$client.transaction(() => {
				if (!checkSetupToken(db, token, t, true)) {
					throw new NeoError(
						"UNAUTHENTICATED",
						"Invalid or expired setup token",
					);
				}
				if (db.select().from(owner).get()) {
					throw new NeoError("CONFLICT", "Owner already exists");
				}
				db.insert(owner)
					.values({ id: OWNER_ID, passwordHash, createdAt: t })
					.run();
				writeAudit(db, t, { actor: OWNER_ID, action: "setup" });
			})();
		},

		async login(input) {
			const t = now();
			const { password, ip, network } = input;
			// Refusals that cost the limiter nothing: they say nothing about the password.
			const { rule, device } = beforeProof(network, input.cookie, "password");
			const address = addressKey("password", ip, device?.id);
			if (addressBlocked(address, t)) {
				throw new NeoError("FORBIDDEN", "Too many attempts, try again later");
			}
			const key = signinKeyOf(network, device?.id);
			countAttempt(key, network, t);
			// Counted before the slow verify: a request that arrives while it runs must see this attempt,
			// or a burst of parallel guesses all pass the check above. Success resets the count.
			limiter.fail(address, t);
			const row = db.select().from(owner).get();
			const ok = row
				? await verifyPassword(row.passwordHash, password)
				: await verifyDummy(password);
			if (!row || !ok || !stillStored(row.passwordHash)) {
				writeAudit(db, t, { action: "login.failure", ip });
				throw new NeoError("UNAUTHENTICATED", BAD_CREDENTIALS);
			}
			if (totp.enabled()) {
				// The count of this attempt stays: only a finished sign-in resets it. Otherwise the password step would
				// wipe the code guesses before it, and a guesser who knows the password could try codes without end.
				writeAudit(db, t, {
					actor: row.id,
					action: "login.totp-required",
					ip,
					detail: { method: "password" },
				});
				return {
					answer: {
						kind: "code",
						challenge: issueChallenge(ip, network, t, "password", {
							address,
							account: key,
						}),
					},
					setCookies: [],
				};
			}
			return afterProof(
				() =>
					proven(input, rule, device, t, {
						method: "password",
						withCode: false,
					}),
				() => {
					resetAddress(ip, device?.id);
					accountLimit.clear(key);
				},
				() => takeBack({ address, account: key }),
			);
		},

		async passkeyLoginOptions(input) {
			const t = now();
			const { device } = beforeProof(input.network, input.cookie, "passkey");
			if (addressBlocked(addressKey("passkey", input.ip, device?.id), t)) {
				throw new NeoError("FORBIDDEN", "Too many attempts, try again later");
			}
			return passkeys.authenticationOptions({
				purpose: "login",
				network: input.network,
				ip: input.ip,
				origin: input.origin,
				allowedOrigins: input.allowedOrigins,
				sessionId: null,
				deviceId: device?.id,
			});
		},

		async loginPasskey(input) {
			const t = now();
			const { ip, network } = input;
			// The same refusals again (sign-in may have been switched off meanwhile), then the limiter.
			const { rule, device } = beforeProof(network, input.cookie, "passkey");
			const address = addressKey("passkey", ip, device?.id);
			if (addressBlocked(address, t)) {
				throw new NeoError("FORBIDDEN", "Too many attempts, try again later");
			}
			// Counted before the verify, as the password is; only a finished sign-in resets it.
			limiter.fail(address, t);
			const result = await passkeys.verifyAuthentication(
				{
					purpose: "login",
					network,
					ip,
					origin: input.origin,
					allowedOrigins: input.allowedOrigins,
					sessionId: null,
				},
				input.challenge,
				input.response,
			);
			if (!result.ok) {
				writeAudit(db, t, {
					action: "login.passkey-failure",
					ip,
					detail: { network, reason: result.reason },
				});
				throw new NeoError("UNAUTHENTICATED", PASSKEY_FAILED);
			}
			if (passkeys.codeWithPasskey()) {
				// As after a password with 2FA on: the count stays, the code step finishes it (`loginTotp`, D17).
				writeAudit(db, t, {
					actor: OWNER_ID,
					action: "login.totp-required",
					ip,
					detail: { method: "passkey", passkeyId: result.passkeyId },
				});
				return {
					answer: {
						kind: "code",
						challenge: issueChallenge(
							ip,
							network,
							t,
							"passkey",
							{ address },
							result.passkeyId,
						),
					},
					setCookies: [],
				};
			}
			return afterProof(
				() =>
					proven(input, rule, device, t, {
						method: "passkey",
						passkeyId: result.passkeyId,
						withCode: false,
					}),
				() => {
					resetAddress(ip, device?.id);
					accountLimit.clear(signinKeyOf(network, device?.id));
				},
				() => takeBack({ address }),
			);
		},

		loginTotp(input) {
			const t = now();
			const { challenge, code, ip, network } = input;
			const entry = findChallenge(challenge, ip, network, t);
			// The rules of the method that made the challenge; one that is not found is judged as a password (it fails below).
			const { rule, device } = beforeProof(
				network,
				input.cookie,
				entry?.method ?? "password",
			);
			// The count of the method that made the challenge.
			const address = addressKey(entry?.method ?? "password", ip, device?.id);
			if (addressBlocked(address, t)) {
				throw new NeoError("FORBIDDEN", "Too many attempts, try again later");
			}
			const own = signinKeyOf(network, device?.id);
			// A passkey's codes from a browser neod does not know have a count of their own, apart from its passwords.
			const key =
				entry?.method === "passkey" && !device ? PASSKEY_CODE_KEY : own;
			// Behind a password, that step counted an attempt and the first code belongs to it. Behind a passkey nothing was
			// counted for the account, so every code is.
			let ownAttempt: SigninKey | undefined;
			if (entry) {
				if (entry.method === "passkey" || entry.codeTried) {
					countAttempt(key, network, t);
					ownAttempt = key;
				}
				entry.codeTried = true;
			}
			limiter.fail(address, t);
			// UNAUTHENTICATED sends the page back to the password step: the challenge is unknown, expired, used or another IP's.
			if (!entry) {
				writeAudit(db, t, { action: "login.totp-failure", ip });
				throw new NeoError("UNAUTHENTICATED", BAD_CREDENTIALS);
			}
			// The code is only looked at behind a valid challenge, so nobody can spend codes without having passed step one.
			// A wrong code leaves the challenge alive (the limit per address bounds the guesses) and answers with another code.
			// An unknown browser would only start to wait: while another one does, it is refused before a recovery code is used up.
			const choice = rule.newDevices;
			const wait =
				device || choice === "none"
					? undefined
					: () =>
							devices.refuseWhenBusy({
								ip,
								network,
								via: atServer(choice),
								method: entry.method,
								deviceName: devices.deviceNameOf(input.userAgent),
							});
			// A right code, refused because nothing new may wait: takes back this code's attempt and, once per challenge, the
			// one of the step before. For the account that step's attempt is the first code's, so it stays where the first was wrong.
			const undo = () => {
				takeBack({ address, account: ownAttempt });
				const before = entry.counted;
				if (!before) return;
				entry.counted = undefined;
				takeBack({
					address: before.address,
					account: ownAttempt === undefined ? before.account : undefined,
				});
			};
			let right: boolean;
			try {
				right = totp.verify(code, wait);
			} catch (error) {
				if (notYet(error)) undo();
				throw error;
			}
			if (!right) {
				writeAudit(db, t, { action: "login.totp-failure", ip });
				throw new NeoError("FORBIDDEN", BAD_CREDENTIALS);
			}
			dropChallenge(entry);
			return afterProof(
				() =>
					proven(input, rule, device, t, {
						method: entry.method,
						...(entry.passkeyId !== undefined && {
							passkeyId: entry.passkeyId,
						}),
						withCode: entry.method === "passkey",
					}),
				() => {
					resetAddress(ip, device?.id);
					accountLimit.clear(own);
					accountLimit.clear(key);
				},
				undo,
			);
		},

		finishApproval(input) {
			const { challenge, ip, network, userAgent, secure } = input;
			const t = now();
			// The same refusals as the sign-in itself: sign-in may have been switched off, or 2FA removed, while the device waited.
			const rule = ruleOf(network);
			if (rule === null || !rule.allowed)
				throw new NeoError("FORBIDDEN", SIGNIN_OFF(network));
			const seen = devices.approvalState(challenge, ip, network);
			// A passkey is two factors by itself (D3): the refusal of 2FA off the LAN is for the password only.
			if (network !== "lan" && !totp.enabled() && seen.method !== "passkey")
				throw new NeoError("FORBIDDEN", NEED_2FA);
			// The password path may have been switched off while the device waited: its row is not taken (it reads as expired).
			if (seen.method === "password" && passkeys.passwordOffIn(network))
				return { state: "expired", setCookies: [] };
			if (
				seen.state !== "approved" ||
				!devices.takeApproved(challenge, ip, network)
			) {
				// Asked again: a row that was approved but could not be taken (it ended in between) reads as it is now.
				return {
					state: devices.approvalState(challenge, ip, network).state,
					setCookies: [],
				};
			}
			const issued = devices.issue(
				seen.deviceName ?? devices.deviceNameOf(userAgent),
				seen.via ?? "button",
				secure,
				seen.approvedBy,
			);
			const started = startSession({
				ownerId: OWNER_ID,
				ip,
				userAgent,
				secure,
				t,
				network,
				device: issued.device,
				rule,
				plainHttp: input.plainHttp,
				// The passkey and the code step were recorded with the approval, so the audit row says which key let this device in.
				proof: {
					method: seen.method ?? "password",
					...(seen.passkeyId !== undefined && { passkeyId: seen.passkeyId }),
					...(seen.withCode !== undefined && { withCode: seen.withCode }),
				},
			});
			return {
				state: "approved",
				setCookies: [issued.cookie, started.cookie],
			};
		},

		async confirm(s, password, code, ip) {
			const t = now();
			// Where the password path is off (passwordless, or the network's Passkey only) a password cannot confirm either (D4).
			// Before the limiter, like the other refusals that say nothing about the password.
			if (passkeys.passwordOffIn(s.network))
				throw new NeoError(
					"FORBIDDEN",
					passkeys.passwordlessInForce()
						? PASSWORDLESS_CONFIRM
						: PASSKEY_ONLY_CONFIRM(s.network),
				);
			// A current 6-digit app code only (spec 5): a recovery code cannot confirm a critical call, as it cannot turn 2FA off.
			await checkCredentials(
				"confirm",
				s,
				password,
				code !== undefined && /^\d{6}$/.test(code) ? code : undefined,
				ip,
				t,
			);
			markCritical(s, t, ip, { method: "password" });
		},

		async passkeyConfirmOptions(s, input) {
			const t = now();
			if (addressBlocked(addressKey("passkey", input.ip, s.deviceId), t)) {
				throw new NeoError("FORBIDDEN", "Too many attempts, try again later");
			}
			return passkeys.authenticationOptions({
				purpose: "confirm",
				network: s.network,
				ip: input.ip,
				origin: input.origin,
				allowedOrigins: input.allowedOrigins,
				sessionId: s.id,
				deviceId: s.deviceId,
			});
		},

		async confirmPasskey(s, input) {
			const t = now();
			const { ip } = input;
			const address = addressKey("passkey", ip, s.deviceId);
			if (addressBlocked(address, t)) {
				throw new NeoError("FORBIDDEN", "Too many attempts, try again later");
			}
			// A call that brings a code is an attempt at the code: counted for this browser before anything is looked at. The
			// passkey alone is not counted for the account.
			const key = signinKeyOf(s.network, s.deviceId);
			if (passkeys.codeWithPasskey() && input.code !== undefined)
				countAttempt(key, s.network, t);
			// Counted before the verify, as the password is; only a finished confirm resets it.
			limiter.fail(address, t);
			const result = await passkeys.verifyAuthentication(
				{
					purpose: "confirm",
					network: s.network,
					ip,
					origin: input.origin,
					allowedOrigins: input.allowedOrigins,
					sessionId: s.id,
				},
				input.challenge,
				input.response,
			);
			const refuse = (message: string): never => {
				writeAudit(db, t, {
					actor: s.ownerId,
					action: "confirm.passkey-failure",
					target: s.id,
					ip,
				});
				// FORBIDDEN, not UNAUTHENTICATED: the caller is signed in, and the page treats 401 as signed out.
				throw new NeoError("FORBIDDEN", message);
			};
			if (!result.ok) return refuse(PASSKEY_FAILED);
			// With "Ask for the code with a passkey" the code comes in the same call and is looked at only after the passkey
			// verified (D15). A missing or wrong code is a failure and the challenge is spent anyway. The app code only, as `confirm`.
			const withCode = passkeys.codeWithPasskey();
			if (withCode) {
				if (input.code === undefined) return refuse(CONFIRM_CODE_NEEDED);
				if (!/^\d{6}$/.test(input.code) || !totp.verify(input.code))
					return refuse(BAD_CREDENTIALS);
			}
			limiter.reset(address);
			accountLimit.clear(key);
			db.update(session)
				.set({ passkeyAt: t })
				.where(eq(session.id, s.id))
				.run();
			markCritical(s, t, ip, {
				method: "passkey",
				passkeyId: result.passkeyId,
				withCode,
			});
		},

		consumeCritical,

		async changePassword(s, input, ip) {
			const t = now();
			// Where the password signs nobody in, the one who uses passkeys may not know it any more: set at the server instead.
			if (passkeys.passwordOffIn(s.network))
				throw new NeoError("FORBIDDEN", PASSWORD_CHANGE_PASSKEY);
			if (input.newPassword !== input.newPasswordAgain)
				throw new NeoError("INVALID", NEW_PASSWORDS_DIFFER);
			// A change to the same password would end the sessions and leave the password that was to go.
			if (
				input.newPassword.normalize("NFC") ===
				input.currentPassword.normalize("NFC")
			)
				throw new NeoError("INVALID", PASSWORD_UNCHANGED);
			const problem = passwordProblem(input.newPassword);
			if (problem) throw new NeoError("INVALID", problem);
			const before = await checkCredentials(
				"password.change",
				s,
				input.currentPassword,
				input.code !== undefined && /^\d{6}$/.test(input.code)
					? input.code
					: undefined,
				ip,
				t,
			);
			const passwordHash = await hashPassword(input.newPassword);
			db.$client
				.transaction(() => {
					// the session may have been ended, or the password changed, while the two hashes were worked out
					const live = db
						.select({ id: session.id })
						.from(session)
						.where(and(eq(session.id, s.id), isNull(session.revokedAt)))
						.get();
					if (!live) throw new NeoError("UNAUTHENTICATED", "Sign in first");
					const changed = db
						.update(owner)
						.set({ passwordHash })
						.where(eq(owner.passwordHash, before))
						.run().changes;
					if (changed === 0)
						throw new NeoError("CONFLICT", "The password was just changed.");
					// a confirmation made with the old password goes with it
					db.update(session)
						.set({ criticalAt: null })
						.where(eq(session.id, s.id))
						.run();
					endSignInsForNewPassword(db, t, { requests: devices, keep: s.id });
					writeAudit(db, t, {
						actor: s.ownerId,
						action: "password.changed",
						target: s.id,
						ip,
					});
				})
				.immediate();
			// a sign-in that gave the old password and waits for its code starts again
			challenges.length = 0;
			criticalHow.delete(s.id);
			setAside.delete(s.id);
		},

		approveBrowser(s, input) {
			return devices.approveFromDevice({
				id: input.id,
				code: input.code,
				deviceId: s.deviceId,
				ip: input.ip,
				confirmation: confirmationFor(s, input.id),
			});
		},

		async disableTotp(s, password, code, ip, panel) {
			if (!totp.enabled()) {
				throw new NeoError("CONFLICT", "Two-factor authentication is off");
			}
			const t = now();
			// Where the password path is off (passwordless, or this network's Passkey only) password and code cannot turn 2FA off
			// either, or this would be a way round the passkey: it takes the passkey confirmation that stands in for the password at
			// every critical call there (`confirm` refuses a password in these places, D4). Decided here, once, and enforced here: an
			// API token's stand-in session and a caller that is not the owner's browser (an Assistant run) get FORBIDDEN before a
			// confirmation is looked at, so they cannot spend the owner's. The confirmation must have been made with a passkey.
			if (passkeys.passwordOffIn(s.network)) {
				if (!panel || s.tokenId !== undefined)
					throw new NeoError("FORBIDDEN", CONFIRM_MESSAGE);
				consumeCritical(s, "passkey");
				totp.clear();
				writeAudit(db, t, {
					actor: s.ownerId,
					action: "totp.disabled",
					target: s.id,
					ip,
					detail: { method: "passkey" },
				});
				return;
			}
			if (password === undefined || code === undefined)
				throw new NeoError(
					"INVALID",
					"Enter your password and a 6-digit code from the app.",
				);
			// Only a current app code: a recovery code cannot turn the factor off.
			await checkCredentials(
				"totp.disable",
				s,
				password,
				/^\d{6}$/.test(code) ? code : undefined,
				ip,
				t,
			);
			totp.clear();
			writeAudit(db, t, {
				actor: s.ownerId,
				action: "totp.disabled",
				target: s.id,
				ip,
			});
		},

		totp,

		validate(cookie, network) {
			const token = tokenOf(cookie);
			if (!token) return null;
			const row = db
				.select()
				.from(session)
				.where(
					and(eq(session.tokenHash, sha256(token)), isNull(session.revokedAt)),
				)
				.get();
			// A row of before 0059 has no network, and a row of another network is no session here.
			if (!row || !isOwned(row) || row.network !== network) return null;
			const t = liveTime(row, ruleOf(row.network));
			if (t === null) return null;
			if (t > row.lastSeenAt) {
				db.update(session)
					.set({ lastSeenAt: t })
					.where(eq(session.id, row.id))
					.run();
			}
			devices.touch(row.deviceId, network);
			return toSession({ ...row, lastSeenAt: t });
		},

		otherNetwork(cookie, network) {
			const token = tokenOf(cookie);
			if (!token) return false;
			const row = db
				.select()
				.from(session)
				.where(
					and(eq(session.tokenHash, sha256(token)), isNull(session.revokedAt)),
				)
				.get();
			if (!row || !isOwned(row) || row.network === network) return false;
			return liveTime(row, ruleOf(row.network)) !== null;
		},

		isActive(id) {
			const row = db
				.select()
				.from(session)
				.where(and(eq(session.id, id), isNull(session.revokedAt)))
				.get();
			return (
				row !== undefined &&
				isOwned(row) &&
				liveTime(row, ruleOf(row.network)) !== null
			);
		},

		endedByTime(id) {
			const row = db
				.select({
					endedBy: session.endedBy,
					deviceId: session.deviceId,
					network: session.network,
				})
				.from(session)
				.where(and(eq(session.id, id), isNotNull(session.revokedAt)))
				.get();
			if (
				row === undefined ||
				row.endedBy === null ||
				!TIME_ENDS.includes(row.endedBy)
			) {
				return false;
			}
			// The owner revoking the device later is an end on purpose, though the session had already timed out: it ends the run too.
			if (row.deviceId === null) return false;
			const device = db
				.select({ revokedAt: loginDevice.revokedAt })
				.from(loginDevice)
				.where(eq(loginDevice.id, row.deviceId))
				.get();
			if (device === undefined || device.revokedAt !== null) return false;
			// So is switching sign-in off for the session's network later (the run stops at its next look, and stays stopped).
			return ruleOf(row.network)?.allowed === true;
		},

		newestLive,

		anyLive: () => newestLive() !== null,

		timedOutOf(cookie) {
			const token = tokenOf(cookie);
			if (!token) return null;
			const row = db
				.select({ id: session.id })
				.from(session)
				.where(
					and(
						eq(session.tokenHash, sha256(token)),
						isNotNull(session.revokedAt),
						inArray(session.endedBy, TIME_ENDS),
					),
				)
				.get();
			return row?.id ?? null;
		},

		revoke(id) {
			const t = now();
			const changed =
				db
					.update(session)
					.set({ revokedAt: t, endedBy: "revoked" })
					.where(and(eq(session.id, id), isNull(session.revokedAt)))
					.run().changes + endTimedOutOnPurpose(db, eq(session.id, id));
			if (changed > 0) {
				writeAudit(db, t, { actor: OWNER_ID, action: "logout", target: id });
			}
		},

		revokeOthers(keepId) {
			const t = now();
			// One transaction: the sessions that had already timed out count as ended on purpose too (not in the count).
			const [changed, timedOut] = db.$client.transaction(
				(): [number, number] => [
					db
						.update(session)
						.set({ revokedAt: t, endedBy: "revoked" })
						.where(and(ne(session.id, keepId), isNull(session.revokedAt)))
						.run().changes,
					endTimedOutOnPurpose(db, ne(session.id, keepId)),
				],
			)();
			if (changed + timedOut > 0) {
				writeAudit(db, t, {
					actor: OWNER_ID,
					action: "session.revoke-others",
					target: keepId,
				});
			}
			return changed;
		},

		clearCookie: (secure = true) => cookieOf("", 0, secure),
	} satisfies Auth;
	// does not compile when a method above takes fewer parameters than `Auth` declares; the error names it
	const whole: [ShortOfArguments<typeof made, Auth>] extends [never]
		? Auth
		: ShortOfArguments<typeof made, Auth> = made;
	return whole;
}
