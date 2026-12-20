import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

// Cloudflare's list of its edge locations (IATA code → city and coordinates), for "Server: Frankfurt (FRA)" and the distance on
// the location card. `/locations` answers 403 without a Referer from its own site, so neo sends that header. The list is cached
// in the settings store for 7 days; a refused or broken answer keeps the old list, and a failed try is not repeated for an hour.

const KEY = "speedtest.locations";
export const LOCATIONS_TTL_MS = 7 * 24 * 3_600_000;
export const LOCATIONS_RETRY_MS = 3_600_000;
const LOCATIONS_TIMEOUT_MS = 10_000;
/** The list is about 30 kB; anything much bigger is not it. */
const MAX_BODY_BYTES = 1_000_000;

export interface Colo {
	iata: string;
	city: string;
	lat: number;
	lon: number;
}

const Entry = z.object({
	iata: z.string().regex(/^[A-Za-z0-9]{2,5}$/),
	city: z.string().min(1).max(100),
	lat: z.number().min(-90).max(90),
	lon: z.number().min(-180).max(180),
});

const Cache = z.object({ fetchedAt: z.number(), list: z.array(Entry) });
type Cache = z.infer<typeof Cache>;

export interface LocationsDeps {
	db: Db;
	clock: () => number;
	fetch: typeof fetch;
	baseUrl: string;
}

function readCache(db: Db): Cache | null {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const parsed = Cache.safeParse(row?.value);
	return parsed.success ? parsed.data : null;
}

function writeCache(db: Db, now: number, cache: Cache): void {
	db.insert(setting)
		.values({ key: KEY, value: cache, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: cache, updatedAt: now },
		})
		.run();
}

/** The body as text; null when it is longer than `max` bytes, which is found out before the rest is read into memory. */
async function readCapped(
	response: Response,
	max: number,
): Promise<string | null> {
	if (Number(response.headers.get("content-length")) > max) {
		await response.body?.cancel().catch(() => {});
		return null;
	}
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > max) {
			await reader.cancel().catch(() => {});
			return null;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** The list from Cloudflare, keeping only the four fields of the entries that have them; null when the answer is not usable. */
async function download(d: LocationsDeps): Promise<Colo[] | null> {
	try {
		const response = await d.fetch(`${d.baseUrl}/locations`, {
			headers: { Referer: "https://speed.cloudflare.com/" },
			signal: AbortSignal.timeout(LOCATIONS_TIMEOUT_MS),
			redirect: "error",
		});
		if (!response.ok) return null;
		const text = await readCapped(response, MAX_BODY_BYTES);
		if (text === null) return null;
		const body: unknown = JSON.parse(text);
		if (!Array.isArray(body)) return null;
		const list: Colo[] = [];
		for (const item of body) {
			const entry = Entry.safeParse(item);
			if (entry.success) list.push(entry.data);
		}
		return list.length > 0 ? list : null;
	} catch {
		return null;
	}
}

/** The edge location of an IATA code from `colo`; null when the list has no such code or was never obtained. */
export async function coloOf(
	iata: string,
	d: LocationsDeps,
): Promise<Colo | null> {
	const now = d.clock();
	let cache = readCache(d.db);
	if (!cache || now - cache.fetchedAt >= LOCATIONS_TTL_MS) {
		const list = await download(d);
		cache = list
			? { fetchedAt: now, list }
			: // Keep what there is and try again in an hour, not on every run.
				{
					fetchedAt: now - LOCATIONS_TTL_MS + LOCATIONS_RETRY_MS,
					list: cache?.list ?? [],
				};
		writeCache(d.db, now, cache);
	}
	const wanted = iata.trim().toUpperCase();
	if (!wanted) return null;
	return cache.list.find((c) => c.iata.toUpperCase() === wanted) ?? null;
}
