// Known devices and the one waiting approval (docs/superpowers/specs/2026-12-12-sign-in-per-network-design.md, section 3).
// A device is a browser the owner approved once; its cookie lets it sign in on every network that allows sign-in without another
// approval. A new device waits (2 minutes, one at a time) for a press of the NUC's power button or
// `sudo neo device approve <code>` with the code its page shows. While it waits, another device cannot take its place.
// The waiting approval is a database row, so the server, the CLI and `neo-power` share it.
import {
	createHash,
	randomBytes,
	randomInt,
	randomUUID,
	timingSafeEqual,
} from "node:crypto";
import {
	APPROVAL_BUSY,
	type ApprovalState,
	type DeviceView,
	NeoError,
	type Network,
	stillRuns,
} from "@neo/shared";
import { and, desc, eq, isNull, lte, or } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	loginApproval,
	loginApprovalMark,
	loginDevice,
	session,
	signinFailure,
} from "../db/schema.js";
import { writeAudit } from "./audit.js";

export const DEVICE_COOKIE = "__Host-neo_device";
// Browsers drop a `__Host-` cookie that is not Secure, so plain HTTP (before the gateway is up) uses this name.
export const INSECURE_DEVICE_COOKIE = "neo_device";

/** 400 days, the longest a browser keeps a cookie. Renewed by every sign-in. */
const DEVICE_COOKIE_SECONDS = 400 * 24 * 60 * 60;
/** How long a device waits to be approved. */
export const APPROVAL_MS = 2 * 60 * 1000;
/** The code of a waiting approval: six of the characters that are not mistaken for one another. */
const CODE_ALPHABET = "23456789abcdefghjkmnpqrstvwxyz";
const CODE_LENGTH = 6;
/** How long an approved row waits for its browser's next poll (the poll runs every 2 s). */
const APPROVED_GRACE_MS = 30_000;
/** `last_seen_at` and `last_network` are written at most this often. */
const TOUCH_MS = 60_000;
const NAME_MAX = 60;

export type DeviceRow = typeof loginDevice.$inferSelect;
type By = "button" | "cli";

export interface Devices {
	/** The approved, not revoked device a `Cookie` header names (either cookie name), or null. */
	fromCookie(cookie: string): DeviceRow | null;
	/** The `Set-Cookie` value that renews the cookie of the device a `Cookie` header names (every sign-in does); null when it names none. */
	renew(cookie: string, secure: boolean): string | null;
	/** Writes `last_seen_at` and `last_network`, at most once a minute per device. */
	touch(id: string, network: Network): void;
	/** A new known device and the `Set-Cookie` value that names it. `secure` picks `__Host-neo_device; Secure` or the plain-HTTP name. */
	issue(
		name: string,
		via: By,
		secure: boolean,
	): { device: DeviceRow; cookie: string };
	/** Every device, newest first, revoked ones included. */
	list(): DeviceView[];
	/** Null for an unknown id; throws INVALID for an empty or too long name. */
	rename(id: string, name: string): DeviceView | null;
	/** Ends the device and its live sessions in one transaction; null for an unknown id. Revoking twice keeps the first time. */
	revoke(id: string, by?: { actor?: string; ip?: string }): DeviceView | null;
	/**
	 * Starts the one waiting approval and answers the code its page shows. While another one is live it keeps its place, is
	 * marked as contested, and this throws.
	 */
	startApproval(input: {
		deviceName: string;
		network: Network;
		ip: string;
		via: By;
		/** How the waiting browser proved who it is: `finishApproval` checks it against the rules in force. */
		method: "password" | "passkey";
		/** The passkey that proved it, and whether a code followed: carried to the `login.success` row once the device is approved. */
		passkeyId?: string | undefined;
		withCode?: boolean;
	}): { challenge: string; expiresAt: number; code: string };
	/**
	 * What the browser that holds `challenge` sees; another challenge, address or network (the row was started on another one: the
	 * extra LAN ranges changed while it waited, or a loopback address stands for two networks), an ended or a taken row all read `expired`.
	 */
	approvalState(
		challenge: string,
		ip: string,
		network: Network,
	): {
		state: ApprovalState;
		via?: By;
		method?: "password" | "passkey";
		passkeyId?: string;
		withCode?: boolean;
	};
	/**
	 * Approves the waiting device (live, not approved). The CLI approves it by its code. `by: "button"` only when the row's
	 * `via` is `button` and no other device asked while it waited. Null when nothing matched; a press (`button`) that matched
	 * nothing is audited as `power.press`.
	 */
	approve(
		by: By,
		code?: string,
	): { deviceName: string; network: Network } | "wrong-code" | null;
	/** True once for an approved row of this browser: the row is deleted. */
	takeApproved(challenge: string, ip: string, network: Network): boolean;
	/** Refuses as `startApproval` would while another device waits, and marks that one the same way. */
	refuseWhenBusy(input: {
		ip: string;
		network: Network;
		via: By;
		method: "password" | "passkey";
		deviceName: string;
	}): void;
	/** "Safari on macOS" from a user agent; "Browser" when it says nothing. */
	deviceNameOf(userAgent?: string): string;
}

const sha256 = (value: string) =>
	createHash("sha256").update(value).digest("hex");
const sameHash = (a: string, b: string) =>
	a.length === b.length &&
	timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

const view = (row: DeviceRow): DeviceView => ({
	id: row.id,
	name: row.name,
	createdAt: row.createdAt,
	approvedAt: row.approvedAt,
	approvedVia: row.approvedVia,
	lastSeenAt: row.lastSeenAt,
	lastNetwork: row.lastNetwork,
	revokedAt: row.revokedAt,
});

// ponytail: an ordered list of user-agent patterns instead of a parser library; the names only help the owner recognise a row.
const BROWSERS: Array<[RegExp, string]> = [
	[/Edg(?:e|A|iOS)?\//, "Edge"],
	[/OPR\/|Opera/, "Opera"],
	[/Firefox\/|FxiOS\//, "Firefox"],
	[/Chrome\/|CriOS\//, "Chrome"],
	[/Safari\//, "Safari"],
];
const SYSTEMS: Array<[RegExp, string]> = [
	[/iPhone|iPad|iPod/, "iOS"],
	[/Android/, "Android"],
	[/Windows/, "Windows"],
	[/Macintosh|Mac OS X/, "macOS"],
	[/CrOS/, "ChromeOS"],
	[/Linux|X11/, "Linux"],
];

function deviceNameOf(userAgent?: string): string {
	const ua = (userAgent ?? "").slice(0, 300);
	const browser = BROWSERS.find(([re]) => re.test(ua))?.[1];
	const system = SYSTEMS.find(([re]) => re.test(ua))?.[1];
	if (browser && system) return `${browser} on ${system}`;
	if (browser) return browser;
	if (system) return `Browser on ${system}`;
	return "Browser";
}

export function createDevices(db: Db, now: () => number): Devices {
	const cookieHeaderOf = (token: string, secure: boolean) =>
		`${secure ? DEVICE_COOKIE : INSECURE_DEVICE_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DEVICE_COOKIE_SECONDS}${secure ? "; Secure" : ""}`;

	/** The known, not revoked device a `Cookie` header names, with the token the browser sent. */
	const deviceOf = (
		cookie: string,
	): { row: DeviceRow; token: string } | undefined => {
		const pairs = cookie.split(";").map((part) => part.trim());
		const token = [DEVICE_COOKIE, INSECURE_DEVICE_COOKIE]
			.map((name) =>
				pairs
					.find((part) => part.startsWith(`${name}=`))
					?.slice(name.length + 1),
			)
			.find(Boolean);
		if (!token) return undefined;
		const row = db
			.select()
			.from(loginDevice)
			.where(
				and(
					eq(loginDevice.tokenHash, sha256(token)),
					isNull(loginDevice.revokedAt),
				),
			)
			.get();
		return row ? { row, token } : undefined;
	};

	/**
	 * The waiting row when it is this browser's, on the network it started on, else undefined. Both hashes are compared whatever the
	 * first says. The device is let in under the rule of the network its poll comes from: a row from another network never is.
	 */
	const rowOf = (challenge: string, ip: string, network: Network) => {
		const row = db
			.select()
			.from(loginApproval)
			.where(eq(loginApproval.id, 1))
			.get();
		if (!row) return undefined;
		const sameChallenge = sameHash(row.challengeHash, sha256(challenge));
		const sameIp = sameHash(row.ipHash, sha256(ip));
		return sameChallenge && sameIp && row.network === network ? row : undefined;
	};
	/**
	 * A waiting row lives until its end, an approved one a short grace past its approval. One that would live longer than
	 * that was written while the clock was ahead: it has run out, or it would keep the one slot until the clock got there.
	 */
	const live = (row: typeof loginApproval.$inferSelect, t: number) => {
		const [until, span] =
			row.approvedAt === null
				? [row.expiresAt, APPROVAL_MS]
				: [row.approvedAt + APPROVED_GRACE_MS, APPROVED_GRACE_MS];
		return stillRuns(until, t, span);
	};

	/** A second device while one waits: a button press could not tell the two apart, so it approves neither. */
	const contest = (t: number, ip: string, detail: Record<string, unknown>) => {
		db.update(loginApprovalMark).set({ contested: true }).run();
		writeAudit(db, t, { action: "device.approval.contested", ip, detail });
	};

	return {
		deviceNameOf,

		refuseWhenBusy({ ip, ...detail }) {
			const t = now();
			const waiting = db
				.select()
				.from(loginApproval)
				.where(eq(loginApproval.id, 1))
				.get();
			if (!waiting || !live(waiting, t)) return;
			contest(t, ip, detail);
			throw new NeoError("CONFLICT", APPROVAL_BUSY);
		},

		fromCookie(cookie) {
			return deviceOf(cookie)?.row ?? null;
		},

		renew(cookie, secure) {
			const found = deviceOf(cookie);
			return found ? cookieHeaderOf(found.token, secure) : null;
		},

		touch(id, network) {
			const t = now();
			db.update(loginDevice)
				.set({ lastSeenAt: t, lastNetwork: network })
				.where(
					and(
						eq(loginDevice.id, id),
						or(
							isNull(loginDevice.lastSeenAt),
							lte(loginDevice.lastSeenAt, t - TOUCH_MS),
						),
					),
				)
				.run();
		},

		issue(name, via, secure) {
			const t = now();
			const token = randomBytes(32).toString("hex");
			const device = db
				.insert(loginDevice)
				.values({
					id: randomUUID(),
					tokenHash: sha256(token),
					name: name.trim().slice(0, NAME_MAX) || "Browser",
					createdAt: t,
					approvedAt: t,
					approvedVia: via,
				})
				.returning()
				.get();
			return { device, cookie: cookieHeaderOf(token, secure) };
		},

		list() {
			return db
				.select()
				.from(loginDevice)
				.orderBy(desc(loginDevice.createdAt), desc(loginDevice.id))
				.all()
				.map(view);
		},

		rename(id, name) {
			const trimmed = name.trim();
			if (trimmed === "" || trimmed.length > NAME_MAX)
				throw new NeoError("INVALID", `A name is 1 to ${NAME_MAX} characters.`);
			const row = db
				.update(loginDevice)
				.set({ name: trimmed })
				.where(eq(loginDevice.id, id))
				.returning()
				.get();
			return row ? view(row) : null;
		},

		revoke(id, by = {}) {
			return db.$client.transaction(() => {
				const t = now();
				const row = db
					.select()
					.from(loginDevice)
					.where(eq(loginDevice.id, id))
					.get();
				if (!row) return null;
				if (row.revokedAt !== null) return view(row);
				db.update(loginDevice)
					.set({ revokedAt: t })
					.where(eq(loginDevice.id, id))
					.run();
				db.update(session)
					.set({ revokedAt: t, endedBy: "revoked" })
					.where(and(eq(session.deviceId, id), isNull(session.revokedAt)))
					.run();
				// its count of sign-in attempts goes with it
				db.delete(signinFailure)
					.where(eq(signinFailure.key, `device:${id}`))
					.run();
				writeAudit(db, t, {
					...(by.actor !== undefined && { actor: by.actor }),
					...(by.ip !== undefined && { ip: by.ip }),
					action: "device.revoked",
					target: id,
					detail: { name: row.name },
				});
				return view({ ...row, revokedAt: t });
			})();
		},

		startApproval({
			deviceName,
			network,
			ip,
			via,
			method,
			passkeyId,
			withCode,
		}) {
			const t = now();
			const challenge = randomBytes(32).toString("base64url");
			const expiresAt = t + APPROVAL_MS;
			const values = {
				id: 1,
				challengeHash: sha256(challenge),
				ipHash: sha256(ip),
				deviceName: deviceName.trim().slice(0, NAME_MAX) || "Browser",
				network,
				via,
				method,
				passkeyId: passkeyId ?? null,
				withCode: withCode === true,
				createdAt: t,
				expiresAt,
				approvedAt: null,
				approvedVia: null,
			};
			const code = Array.from(
				{ length: CODE_LENGTH },
				() => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)],
			).join("");
			const started = db.$client.transaction(() => {
				const waiting = db
					.select()
					.from(loginApproval)
					.where(eq(loginApproval.id, 1))
					.get();
				const detail = {
					network,
					via,
					method,
					deviceName: values.deviceName,
				};
				if (waiting && live(waiting, t)) {
					contest(t, ip, detail);
					return false;
				}
				db.insert(loginApproval)
					.values(values)
					.onConflictDoUpdate({ target: loginApproval.id, set: values })
					.run();
				const mark = { id: 1, code, contested: false };
				db.insert(loginApprovalMark)
					.values(mark)
					.onConflictDoUpdate({ target: loginApprovalMark.id, set: mark })
					.run();
				writeAudit(db, t, { action: "device.approval.started", ip, detail });
				return true;
			})();
			// thrown outside the transaction: the mark stays
			if (!started) throw new NeoError("CONFLICT", APPROVAL_BUSY);
			return { challenge, expiresAt, code };
		},

		approvalState(challenge, ip, network) {
			const row = rowOf(challenge, ip, network);
			if (!row || !live(row, now())) return { state: "expired" };
			const proof = {
				method: row.method,
				...(row.passkeyId !== null && { passkeyId: row.passkeyId }),
				withCode: row.withCode,
			};
			if (row.approvedAt !== null)
				return { state: "approved", via: row.approvedVia ?? row.via, ...proof };
			return { state: "waiting", via: row.via, ...proof };
		},

		approve(by, code) {
			return db.$client.transaction(() => {
				const t = now();
				const row = db
					.select()
					.from(loginApproval)
					.where(eq(loginApproval.id, 1))
					.get();
				const mark = db.select().from(loginApprovalMark).get();
				const waiting =
					row !== undefined && row.approvedAt === null && live(row, t);
				if (
					!waiting ||
					!row ||
					(by === "button" &&
						(row.via !== "button" || mark?.contested !== false))
				) {
					if (by === "button") writeAudit(db, t, { action: "power.press" });
					return null;
				}
				const typed = code?.trim().toLowerCase() ?? "";
				if (
					by === "cli" &&
					(mark === undefined || !sameHash(sha256(typed), sha256(mark.code)))
				)
					return "wrong-code";
				db.update(loginApproval)
					.set({ approvedAt: t, approvedVia: by })
					.where(eq(loginApproval.id, 1))
					.run();
				writeAudit(db, t, {
					action: `device.approved ${by}`,
					detail: { network: row.network, deviceName: row.deviceName },
				});
				return { deviceName: row.deviceName, network: row.network };
			})();
		},

		takeApproved(challenge, ip, network) {
			return db.$client.transaction(() => {
				const row = rowOf(challenge, ip, network);
				if (!row || row.approvedAt === null || !live(row, now())) return false;
				db.delete(loginApproval).where(eq(loginApproval.id, 1)).run();
				db.delete(loginApprovalMark).run();
				return true;
			})();
		},
	};
}
