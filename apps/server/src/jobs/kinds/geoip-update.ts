import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { Reader } from "mmdb-lib";
import { z } from "zod";
import { GEOIP_FILES } from "../../netflows/geoip.js";
import { defineJob } from "../service.js";

// The monthly download of the two DB-IP Lite databases (Country and ASN, CC BY 4.0) that place a destination on the globe
// (docs/superpowers/specs/2026-11-23-network-flows-design.md, 3.6). It is the only thing of the Network tab that reaches the
// network. A file is trusted only after it passed the checks: https from download.db-ip.com (a redirect must stay on db-ip.com),
// at most 50 MB compressed and 200 MB unpacked, it opens as a MaxMind database, and its metadata names the type that was asked
// for. It is written next to its place and renamed over it, so a reader never sees half a file, and a failed download leaves the
// database of last month in place.

export const GeoipUpdateParams = z.strictObject({});

export const GEOIP_HOST = "download.db-ip.com";
export const MAX_COMPRESSED_BYTES = 50 * 2 ** 20;
export const MAX_UNPACKED_BYTES = 200 * 2 ** 20;
const MAX_REDIRECTS = 3;

export type GeoipFetch = (
	url: string,
	init: { signal: AbortSignal; redirect: "manual" },
) => Promise<Response>;

export interface GeoipUpdateDeps {
	/** `/var/lib/neo/geoip`. */
	dir: string;
	fetch?: GeoipFetch;
	now?: () => number;
	/** Called after a database was put in place (the reader opens the new file). */
	onUpdated?: () => void;
}

interface Wanted {
	label: string;
	prefix: "country" | "asn";
	file: string;
	/** Matched against metadata.databaseType, case-insensitively. */
	type: RegExp;
}

const WANTED: Wanted[] = [
	{
		label: "country",
		prefix: "country",
		file: GEOIP_FILES.country,
		type: /country/i,
	},
	{ label: "ASN", prefix: "asn", file: GEOIP_FILES.asn, type: /asn/i },
];

/** `YYYY-MM` of the month `back` months before the one of `now` (UTC). */
export function monthStamp(now: number, back = 0): string {
	const d = new Date(now);
	const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1));
	return `${m.getUTCFullYear()}-${String(m.getUTCMonth() + 1).padStart(2, "0")}`;
}

export const geoipUrl = (prefix: "country" | "asn", stamp: string): string =>
	`https://${GEOIP_HOST}/free/dbip-${prefix}-lite-${stamp}.mmdb.gz`;

function allowedUrl(url: string): boolean {
	try {
		const u = new URL(url);
		return (
			u.protocol === "https:" &&
			(u.hostname === GEOIP_HOST || u.hostname.endsWith(".db-ip.com"))
		);
	} catch {
		return false;
	}
}

/** Follows at most three redirects, each of which has to stay on https and db-ip.com. A 404 says "not published yet". */
async function get(
	url: string,
	fetchFn: GeoipFetch,
	signal: AbortSignal,
): Promise<Response | "not-found"> {
	let at = url;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		if (!allowedUrl(at))
			throw new Error(`The download address is not on ${GEOIP_HOST}: ${at}`);
		const res = await fetchFn(at, { signal, redirect: "manual" });
		if (res.status >= 300 && res.status < 400) {
			const next = res.headers.get("location");
			await res.body?.cancel().catch(() => {});
			if (!next) throw new Error("A redirect without a place to go");
			at = new URL(next, at).toString();
			continue;
		}
		if (res.status === 404) {
			await res.body?.cancel().catch(() => {});
			return "not-found";
		}
		if (!res.ok) {
			await res.body?.cancel().catch(() => {});
			throw new Error(`The download answered ${res.status}`);
		}
		return res;
	}
	throw new Error("Too many redirects");
}

/** Counts the bytes that pass and fails the stream when there are more than `limit`. */
export function limited(limit: number, what: string): Transform {
	let seen = 0;
	return new Transform({
		transform(chunk: Buffer, _enc, cb) {
			seen += chunk.length;
			if (seen > limit)
				cb(
					new Error(
						`The ${what} is larger than ${Math.round(limit / 2 ** 20)} MB`,
					),
				);
			else cb(null, chunk);
		},
	});
}

/** Downloads, unpacks, checks and puts in place one database; "not-found" when that month's file is not published yet. */
async function fetchOne(
	w: Wanted,
	stamp: string,
	deps: Required<Pick<GeoipUpdateDeps, "dir">> & { fetch: GeoipFetch },
	signal: AbortSignal,
): Promise<"ok" | "not-found"> {
	const res = await get(geoipUrl(w.prefix, stamp), deps.fetch, signal);
	if (res === "not-found") return "not-found";
	if (!res.body) throw new Error("The download had no content");
	const length = Number(res.headers.get("content-length") ?? 0);
	if (length > MAX_COMPRESSED_BYTES)
		throw new Error(
			`The download is ${Math.round(length / 2 ** 20)} MB; the limit is ${MAX_COMPRESSED_BYTES / 2 ** 20} MB`,
		);
	const tmp = join(
		deps.dir,
		`.${w.file}.${randomBytes(6).toString("hex")}.part`,
	);
	const final = join(deps.dir, w.file);
	try {
		await pipeline(
			Readable.fromWeb(res.body as never),
			limited(MAX_COMPRESSED_BYTES, "download"),
			createGunzip(),
			limited(MAX_UNPACKED_BYTES, "unpacked file"),
			createWriteStream(tmp, { mode: 0o600 }),
			{ signal },
		);
		let type: string;
		try {
			const reader = new Reader(await readFile(tmp));
			type = String(reader.metadata.databaseType ?? "");
			// one lookup proves the tree and the data section can be read
			reader.get("8.8.8.8");
		} catch {
			throw new Error(`The ${w.label} file is not a readable database`);
		}
		if (!w.type.test(type))
			throw new Error(
				`The ${w.label} file is a "${type}" database, not the one that was asked for`,
			);
		await chmod(tmp, 0o644);
		await rename(tmp, final);
		return "ok";
	} finally {
		await rm(tmp, { force: true });
	}
}

export function createGeoipUpdateJob(getDeps: () => GeoipUpdateDeps) {
	return defineJob({
		kind: "geoip.update",
		params: GeoipUpdateParams,
		inProcess: true,
		steps: () => [
			"Download the country database",
			"Download the network (ASN) database",
		],
		target: () => null,
		run: async (ctx) => {
			const deps = getDeps();
			const fetchFn = deps.fetch ?? ((url, init) => fetch(url, init));
			const now = (deps.now ?? Date.now)();
			await mkdir(deps.dir, { recursive: true, mode: 0o755 });
			const done: string[] = [];
			for (const [i, w] of WANTED.entries()) {
				ctx.step(i, "running");
				ctx.progress(null, `Downloading the ${w.label} database`);
				let result: "ok" | "not-found" = "not-found";
				let used = "";
				// this month's file is published a few days into the month: until then last month's is the newest
				for (const back of [0, 1]) {
					used = monthStamp(now, back);
					ctx.log(`Fetching ${geoipUrl(w.prefix, used)}`);
					result = await fetchOne(
						w,
						used,
						{ dir: deps.dir, fetch: fetchFn },
						ctx.signal,
					);
					if (result === "ok") break;
					ctx.log(`${used} is not published yet`);
				}
				if (result !== "ok")
					throw new Error(
						`No ${w.label} database is published for this or last month`,
					);
				ctx.step(i, "done");
				ctx.log(`The ${w.label} database of ${used} is in place`);
				done.push(`${w.label} ${used}`);
				deps.onUpdated?.();
			}
			return { updated: done };
		},
	});
}

/** The kind as `JOB_KINDS` lists it: the server registers it again with its dependencies (`netflows/service.ts`). */
export const geoipUpdateJob = createGeoipUpdateJob(() => {
	throw new Error(
		"the GeoIP update runs inside neo-server, with the Network tab wired in",
	);
});
