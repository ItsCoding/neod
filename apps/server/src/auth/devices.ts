// Known devices (docs/superpowers/specs/2026-12-12-sign-in-per-network-design.md, section 3). A device is a browser the owner
// approved once; its cookie lets it sign in on every network that allows sign-in without another approval. A new one waits for
// an approval (`requests.ts`, offered here too).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { type DeviceView, NeoError, type Network } from "@neo/shared";
import { and, desc, eq, isNull, lte, or } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	loginDevice,
	loginRequest,
	pushSubscription,
	session,
	signinFailure,
} from "../db/schema.js";
import { writeAudit } from "./audit.js";
import { createRequests, type Requests } from "./requests.js";

export { APPROVAL_DEVICES_MS, APPROVAL_MS } from "./requests.js";

export const DEVICE_COOKIE = "__Host-neo_device";
// Browsers drop a `__Host-` cookie that is not Secure, so plain HTTP (before the gateway is up) uses this name.
export const INSECURE_DEVICE_COOKIE = "neo_device";

/** 400 days, the longest a browser keeps a cookie. Renewed by every sign-in. */
const DEVICE_COOKIE_SECONDS = 400 * 24 * 60 * 60;
/** `last_seen_at` and `last_network` are written at most this often. */
const TOUCH_MS = 60_000;
const NAME_MAX = 60;

export type DeviceRow = typeof loginDevice.$inferSelect;

export interface Devices extends Requests {
	/** The approved, not revoked device a `Cookie` header names (either cookie name), or null. */
	fromCookie(cookie: string): DeviceRow | null;
	/** The `Set-Cookie` value that renews the cookie of the device a `Cookie` header names (every sign-in does); null when it names none. */
	renew(cookie: string, secure: boolean): string | null;
	/** Writes `last_seen_at` and `last_network`, at most once a minute per device. */
	touch(id: string, network: Network): void;
	/**
	 * A new known device and the `Set-Cookie` value that names it. `secure` picks `__Host-neo_device; Secure` or the plain-HTTP
	 * name. `approvedBy` is the device that approved it, when one did.
	 */
	issue(
		name: string,
		via: DeviceRow["approvedVia"],
		secure: boolean,
		approvedBy?: string,
	): { device: DeviceRow; cookie: string };
	/** Whether this is an approved device that is not revoked. */
	isApproved(id: string): boolean;
	/** Every device, newest first, revoked ones included. */
	list(): DeviceView[];
	/** Null for an unknown id; throws INVALID for an empty or too long name. */
	rename(id: string, name: string): DeviceView | null;
	/**
	 * Ends the device, its live sessions, its push subscriptions and what it approved that no browser has picked up, in one
	 * transaction; null for an unknown id. Revoking twice keeps the first time.
	 */
	revoke(id: string, by?: { actor?: string; ip?: string }): DeviceView | null;
	/** "Safari on macOS" from a user agent; "Browser" when it says nothing. */
	deviceNameOf(userAgent?: string): string;
}

const sha256 = (value: string) =>
	createHash("sha256").update(value).digest("hex");

const view = (row: DeviceRow, names: Map<string, string>): DeviceView => {
	const approver =
		row.approvedBy === null ? undefined : names.get(row.approvedBy);
	return {
		id: row.id,
		name: row.name,
		createdAt: row.createdAt,
		approvedAt: row.approvedAt,
		approvedVia: row.approvedVia,
		...(approver !== undefined && { approvedBy: approver }),
		lastSeenAt: row.lastSeenAt,
		lastNetwork: row.lastNetwork,
		revokedAt: row.revokedAt,
	};
};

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

	const names = () =>
		new Map(
			db
				.select({ id: loginDevice.id, name: loginDevice.name })
				.from(loginDevice)
				.all()
				.map((d) => [d.id, d.name]),
		);
	const byId = (id: string) =>
		db.select().from(loginDevice).where(eq(loginDevice.id, id)).get();

	return {
		...createRequests(db, now),
		deviceNameOf,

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

		issue(name, via, secure, approvedBy) {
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
					approvedBy: approvedBy ?? null,
				})
				.returning()
				.get();
			return { device, cookie: cookieHeaderOf(token, secure) };
		},

		isApproved(id) {
			const row = byId(id);
			return row !== undefined && row.revokedAt === null;
		},

		list() {
			const known = names();
			return db
				.select()
				.from(loginDevice)
				.orderBy(desc(loginDevice.createdAt), desc(loginDevice.id))
				.all()
				.map((row) => view(row, known));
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
			return row ? view(row, names()) : null;
		},

		revoke(id, by = {}) {
			return db.$client.transaction(() => {
				const t = now();
				const row = byId(id);
				if (!row) return null;
				if (row.revokedAt !== null) return view(row, names());
				db.update(loginDevice)
					.set({ revokedAt: t })
					.where(eq(loginDevice.id, id))
					.run();
				db.update(session)
					.set({ revokedAt: t, endedBy: "revoked" })
					.where(and(eq(session.deviceId, id), isNull(session.revokedAt)))
					.run();
				db.delete(pushSubscription)
					.where(eq(pushSubscription.deviceId, id))
					.run();
				// an approval it gave that no browser has picked up lets nothing in
				db.update(loginRequest)
					.set({ state: "expired" })
					.where(
						and(
							eq(loginRequest.answeredDeviceId, id),
							eq(loginRequest.state, "approved"),
							isNull(loginRequest.takenAt),
						),
					)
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
				return view({ ...row, revokedAt: t }, names());
			})();
		},
	};
}
