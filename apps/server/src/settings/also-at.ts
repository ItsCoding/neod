import { NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

// Other addresses this panel answers to, set by command: the one another neod's gateway publishes it under
// (gateway/other-neod.ts). Each is an exact https origin, fed to the panel's policy (`registerOriginSource`).

const KEY = "gateway.also-at";
export const MAX_ALSO_AT = 8;

const HTTPS_ORIGIN =
	/^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/;

/** Whether this is an origin as a browser writes it: no path, no user, no default port. */
function isOrigin(value: string): boolean {
	if (!HTTPS_ORIGIN.test(value)) return false;
	try {
		return new URL(value).origin === value;
	} catch {
		return false;
	}
}

/** The origin a command was given, in lower case. */
export function parseAlsoAt(value: string): string {
	const origin = value.toLowerCase();
	if (!isOrigin(origin))
		throw new NeoError(
			"INVALID",
			"Give an address as https://name, without a path or a slash at the end, such as https://second.lab.example.com",
		);
	return origin;
}

export function readAlsoAt(db: Db): string[] {
	const stored = db
		.select()
		.from(setting)
		.where(eq(setting.key, KEY))
		.get()?.value;
	return Array.isArray(stored)
		? stored
				.filter((o): o is string => typeof o === "string" && isOrigin(o))
				.slice(0, MAX_ALSO_AT)
		: [];
}

function write(db: Db, value: string[], now: number): void {
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
}

/** True when it was added, false when it was there already. */
export function addAlsoAt(db: Db, url: string, now: number): boolean {
	const origin = parseAlsoAt(url);
	const all = readAlsoAt(db);
	if (all.includes(origin)) return false;
	if (all.length >= MAX_ALSO_AT)
		throw new NeoError(
			"INVALID",
			`A panel answers to ${MAX_ALSO_AT} other addresses at most: remove one first (sudo neo gateway status lists them)`,
		);
	write(db, [...all, origin], now);
	return true;
}

/** True when it was removed, false when it was not there. */
export function removeAlsoAt(db: Db, url: string, now: number): boolean {
	const origin = parseAlsoAt(url);
	const all = readAlsoAt(db);
	if (!all.includes(origin)) return false;
	write(
		db,
		all.filter((o) => o !== origin),
		now,
	);
	return true;
}
