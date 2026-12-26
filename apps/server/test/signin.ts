import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Network } from "@neo/shared";
import {
	type Auth,
	type LoginResult,
	OWNER_ID,
	type Session,
} from "../src/auth/sessions.js";
import { createCsrf } from "../src/csrf.js";
import type { Db } from "../src/db/open.js";
import {
	loginDevice,
	passkey as passkeyTable,
	session as sessionTable,
	setting,
} from "../src/db/schema.js";
import { readGatewaySettings } from "../src/gateway/service.js";

/** The gateway's names, as `Names and certificate` stores them: the base domain is the passkeys' RP ID. `null` removes the names. */
export function setGatewayNames(
	db: Db,
	base: string | null,
	sub = "lab",
): void {
	const value = {
		...readGatewaySettings(db),
		names: base === null ? null : { base, sub },
	};
	db.insert(setting)
		.values({ key: "gateway", value, updatedAt: 1 })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: 1 },
		})
		.run();
}

let passkeyRowSeq = 0;
/** A `passkey` row without a ceremony, for a rule test (the key is not a real one). */
export function addPasskeyRow(
	db: Db,
	over: Partial<typeof passkeyTable.$inferInsert> = {},
): string {
	passkeyRowSeq += 1;
	const id = over.id ?? `pk-${passkeyRowSeq}`;
	db.insert(passkeyTable)
		.values({
			id,
			credentialId: `cred-${passkeyRowSeq}`,
			publicKey: Buffer.from([1, 2, 3]),
			deviceType: "singleDevice",
			backedUp: false,
			rpId: "example.test",
			name: "Test passkey",
			createdAt: 1,
			...over,
		})
		.run();
	return id;
}

// Test helpers for the sign-in of the server: a browser session needs a known device and a network (docs/superpowers/specs/
// 2026-12-12-sign-in-per-network-design.md). Tests that only need "a signed-in owner" use these instead of walking the approval.

/** The network of every request in a test that does not care: the LAN, where a password alone signs in. */
export const lanOf = (): Network => "lan";

export interface TestLogin {
	/** The session's `Set-Cookie` value (its first pair is what a browser sends back). */
	cookie: string;
	session: Session;
	/** Every `Set-Cookie` value the sign-in sent (the device cookie first when there is one). */
	setCookies: string[];
	/** The known-device cookie as a request header pair, to send with the next sign-in of this browser. */
	deviceCookie: string;
}

/** A browser that is already a known device: its cookie as a request header pair (`neo_device=…`; `secure` picks the `__Host-` name). */
export function knownDevice(
	auth: Auth,
	name = "Test browser",
	secure = false,
): string {
	return (
		auth.devices.issue(name, "cli", secure).cookie.split(";")[0] as string
	).trim();
}

const isSessionCookie = (value: string) =>
	value.startsWith("__Host-neo_session=") || value.startsWith("neo_session=");

function sessionOf(result: LoginResult, deviceCookie: string): TestLogin {
	if (result.answer.kind !== "session" || !result.session)
		throw new Error(`expected a session, got ${result.answer.kind}`);
	const cookie = result.setCookies.find(isSessionCookie);
	if (!cookie) throw new Error("no session cookie");
	return {
		cookie,
		session: result.session,
		setCookies: result.setCookies,
		deviceCookie,
	};
}

/**
 * Step one as a known device (a new browser each call unless `deviceCookie` is given). A challenge when the owner has TOTP on,
 * else the session. `network` defaults to the LAN.
 */
export async function login(
	auth: Auth,
	password: string,
	ip: string,
	userAgent?: string,
	secure = true,
	network: Network = "lan",
	deviceCookie: string = knownDevice(auth, "Test browser", secure),
): Promise<{ challenge: string } | TestLogin> {
	const result = await auth.login({
		password,
		ip,
		network,
		cookie: deviceCookie,
		userAgent,
		secure,
		// a panel session for tests of other things; sign-ins over plain http are in `auth/plain-http.test.ts`
		plainHttp: false,
	});
	if (result.answer.kind === "code")
		return { challenge: result.answer.challenge };
	return sessionOf(result, deviceCookie);
}

/** Step two as a known device. */
export function loginTotp(
	auth: Auth,
	challenge: string,
	code: string,
	ip: string,
	userAgent?: string,
	secure = true,
	network: Network = "lan",
	deviceCookie: string = knownDevice(auth, "Test browser", secure),
): TestLogin {
	return sessionOf(
		auth.loginTotp({
			challenge,
			code,
			ip,
			network,
			cookie: deviceCookie,
			userAgent,
			secure,
			plainHttp: false,
		}),
		deviceCookie,
	);
}

/**
 * Signs the owner in with a fresh known device (a new browser each call, so two calls are two live sessions). The owner must have no
 * TOTP, or the call throws.
 */
export async function signIn(
	auth: Auth,
	password: string,
	ip: string,
	userAgent?: string,
	secure = true,
	network: Network = "lan",
	deviceCookie?: string,
): Promise<TestLogin> {
	const result = await login(
		auth,
		password,
		ip,
		userAgent,
		secure,
		network,
		deviceCookie,
	);
	if ("challenge" in result) throw new Error("expected a session");
	return result;
}

/** The session cookie pair (`neo_session=…`) of a response's `set-cookie` header (a string, or a list when the device cookie came too). */
export function sessionCookieOf(
	header: string | string[] | undefined,
): string | undefined {
	const values = Array.isArray(header) ? header : header ? [header] : [];
	return values.find(isSessionCookie)?.split(";")[0];
}

/**
 * A live session on `network`, made without the sign-in (the row only). For a test that moves one owner between networks to see
 * what each network allows: the sign-in rules of the network must allow a session there (`allowed`), or it ends at once. The cookie
 * is the request header pair; `csrf` is the page's token for it.
 */
export function sessionOn(
	db: Db,
	network: Network,
	now: number,
): { id: string; cookie: string; csrf: string } {
	const token = randomBytes(32).toString("hex");
	const id = randomUUID();
	// A session of a device that is not known (or was revoked) is not live: the row has its device.
	const deviceId = randomUUID();
	db.insert(loginDevice)
		.values({
			id: deviceId,
			tokenHash: createHash("sha256").update(randomUUID()).digest("hex"),
			name: "Test browser",
			createdAt: now,
			approvedAt: now,
			approvedVia: "cli",
		})
		.run();
	db.insert(sessionTable)
		.values({
			id,
			tokenHash: createHash("sha256").update(token).digest("hex"),
			ownerId: OWNER_ID,
			createdAt: now,
			lastSeenAt: now,
			expiresAt: now + 30 * 24 * 3_600_000,
			network,
			deviceId,
		})
		.run();
	return {
		id,
		cookie: `neo_session=${token}`,
		csrf: createCsrf(db, now).token(id),
	};
}

/** The code the page of the newest waiting device shows. */
export const approvalCode = (db: Db): string =>
	db.$client
		.prepare(
			"select code from login_request where state = 'waiting' order by created_at desc, rowid desc limit 1",
		)
		.pluck()
		.get() as string;
