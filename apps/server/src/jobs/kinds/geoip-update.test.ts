import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { GEOIP_FILES, GeoIp } from "../../netflows/geoip.js";
import { buildMmdb } from "../../netflows/test-mmdb.js";
import {
	createGeoipUpdateJob,
	type GeoipFetch,
	geoipUrl,
	limited,
	monthStamp,
} from "./geoip-update.js";

const NOW = Date.parse("2026-11-23T12:00:00Z");

const countryGz = (code = "US") =>
	gzipSync(
		buildMmdb("DBIP-Country-Lite", [
			{ cidr: "8.8.8.0/24", data: { country: { iso_code: code } } },
		]),
	);
const asnGz = () =>
	gzipSync(
		buildMmdb("DBIP-ASN-Lite", [
			{
				cidr: "8.8.8.0/24",
				data: {
					autonomous_system_number: 15169,
					autonomous_system_organization: "Google LLC",
				},
			},
		]),
	);

let dir: string;
let geoDir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-geoip-job-"));
	geoDir = join(dir, "geoip");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Reply =
	| Buffer
	| number
	| { redirect: string }
	| { body: Buffer; headers: Record<string, string> };
function fakeFetch(
	routes: Record<string, Reply>,
	seen: string[] = [],
): GeoipFetch {
	return async (url) => {
		seen.push(url);
		const r = routes[url];
		if (r === undefined) return new Response(null, { status: 404 });
		if (typeof r === "number") return new Response(null, { status: r });
		if (Buffer.isBuffer(r))
			return new Response(new Uint8Array(r), { status: 200 });
		if ("redirect" in r)
			return new Response(null, {
				status: 302,
				headers: { location: r.redirect },
			});
		return new Response(new Uint8Array(r.body), {
			status: 200,
			headers: r.headers,
		});
	};
}

async function run(fetch: GeoipFetch, onUpdated?: () => void) {
	const job = createGeoipUpdateJob(() => ({
		dir: geoDir,
		fetch,
		now: () => NOW,
		onUpdated,
	}));
	const lines: string[] = [];
	const ctx = {
		id: "x",
		params: {},
		host: {} as never,
		signal: new AbortController().signal,
		progress() {},
		step() {},
		log: (l: string) => lines.push(l),
	};
	return { result: await job.run(ctx as never), lines };
}

describe("the addresses", () => {
	test("this month and last month, https on download.db-ip.com", () => {
		expect(monthStamp(NOW)).toBe("2026-11");
		expect(monthStamp(NOW, 1)).toBe("2026-10");
		expect(monthStamp(Date.parse("2027-01-05T00:00:00Z"), 1)).toBe("2026-12");
		expect(geoipUrl("country", "2026-11")).toBe(
			"https://download.db-ip.com/free/dbip-country-lite-2026-11.mmdb.gz",
		);
		expect(geoipUrl("asn", "2026-11")).toBe(
			"https://download.db-ip.com/free/dbip-asn-lite-2026-11.mmdb.gz",
		);
	});
});

describe("geoip.update", () => {
	test("downloads both files, checks them, and puts them in place so that GeoIp reads them", async () => {
		const seen: string[] = [];
		let updated = 0;
		const { result } = await run(
			fakeFetch(
				{
					[geoipUrl("country", "2026-11")]: countryGz("NL"),
					[geoipUrl("asn", "2026-11")]: asnGz(),
				},
				seen,
			),
			() => updated++,
		);
		expect(result).toEqual({ updated: ["country 2026-11", "ASN 2026-11"] });
		expect(updated).toBe(2);
		expect(readdirSync(geoDir).sort()).toEqual(
			[GEOIP_FILES.asn, GEOIP_FILES.country].sort(),
		);
		const geo = new GeoIp(geoDir);
		expect(geo.lookup("8.8.8.8")).toMatchObject({
			country: "NL",
			asn: 15169,
			asOrg: "Google LLC",
		});
	});

	test("this month's file is not published yet: last month's is used", async () => {
		const seen: string[] = [];
		const { result, lines } = await run(
			fakeFetch(
				{
					[geoipUrl("country", "2026-10")]: countryGz(),
					[geoipUrl("asn", "2026-10")]: asnGz(),
				},
				seen,
			),
		);
		expect(result).toEqual({ updated: ["country 2026-10", "ASN 2026-10"] });
		expect(seen).toEqual([
			geoipUrl("country", "2026-11"),
			geoipUrl("country", "2026-10"),
			geoipUrl("asn", "2026-11"),
			geoipUrl("asn", "2026-10"),
		]);
		expect(lines.some((l) => l.includes("2026-11 is not published yet"))).toBe(
			true,
		);
	});

	test("neither month is published: the job fails and the database of before stays", async () => {
		mkdirSync(geoDir, { recursive: true });
		writeFileSync(join(geoDir, GEOIP_FILES.country), "OLD");
		await expect(run(fakeFetch({}))).rejects.toThrow(
			"No country database is published",
		);
		expect(readFileSync(join(geoDir, GEOIP_FILES.country), "utf8")).toBe("OLD");
	});

	test("a file that is not gzip, or is gzip of something else, is refused and leaves nothing behind", async () => {
		mkdirSync(geoDir, { recursive: true });
		writeFileSync(join(geoDir, GEOIP_FILES.country), "OLD");
		await expect(
			run(
				fakeFetch({
					[geoipUrl("country", "2026-11")]: Buffer.from(
						"<html>not a database</html>",
					),
				}),
			),
		).rejects.toThrow();
		await expect(
			run(
				fakeFetch({
					[geoipUrl("country", "2026-11")]: gzipSync(Buffer.from("just text")),
				}),
			),
		).rejects.toThrow("not a readable database");
		expect(readFileSync(join(geoDir, GEOIP_FILES.country), "utf8")).toBe("OLD");
		expect(readdirSync(geoDir)).toEqual([GEOIP_FILES.country]);
	});

	test("a database of the wrong type is refused: the ASN file in place of the country file", async () => {
		await expect(
			run(fakeFetch({ [geoipUrl("country", "2026-11")]: asnGz() })),
		).rejects.toThrow('is a "DBIP-ASN-Lite" database');
		expect(readdirSync(geoDir)).toEqual([]);
	});

	test("an answer larger than 50 MB (by its header) is refused before it is read", async () => {
		await expect(
			run(
				fakeFetch({
					[geoipUrl("country", "2026-11")]: {
						body: countryGz(),
						headers: { "content-length": String(60 * 2 ** 20) },
					},
				}),
			),
		).rejects.toThrow("the limit is 50 MB");
	});

	test("a file that unpacks to more than 200 MB is stopped and nothing is kept", async () => {
		const bomb = gzipSync(Buffer.alloc(210 * 2 ** 20));
		expect(bomb.length).toBeLessThan(2 * 2 ** 20);
		await expect(
			run(fakeFetch({ [geoipUrl("country", "2026-11")]: bomb })),
		).rejects.toThrow("larger than 200 MB");
		expect(readdirSync(geoDir)).toEqual([]);
	}, 60_000);

	test("a redirect inside db-ip.com is followed; one to another host, or to http, is refused", async () => {
		const ok = await run(
			fakeFetch({
				[geoipUrl("country", "2026-11")]: {
					redirect: "https://cdn.db-ip.com/files/country.mmdb.gz",
				},
				"https://cdn.db-ip.com/files/country.mmdb.gz": countryGz(),
				[geoipUrl("asn", "2026-11")]: asnGz(),
			}),
		);
		expect(ok.result).toMatchObject({ updated: expect.any(Array) });
		await expect(
			run(
				fakeFetch({
					[geoipUrl("country", "2026-11")]: {
						redirect: "https://evil.example/country.mmdb.gz",
					},
				}),
			),
		).rejects.toThrow("not on download.db-ip.com");
		await expect(
			run(
				fakeFetch({
					[geoipUrl("country", "2026-11")]: {
						redirect: "http://download.db-ip.com/free/x.gz",
					},
				}),
			),
		).rejects.toThrow("not on download.db-ip.com");
	});

	test("a server error fails the job with the status", async () => {
		await expect(
			run(fakeFetch({ [geoipUrl("country", "2026-11")]: 503 })),
		).rejects.toThrow("answered 503");
	});

	test("a new download replaces the old file whole", async () => {
		mkdirSync(geoDir, { recursive: true });
		writeFileSync(join(geoDir, GEOIP_FILES.country), "OLD");
		await run(
			fakeFetch({
				[geoipUrl("country", "2026-11")]: countryGz("DE"),
				[geoipUrl("asn", "2026-11")]: asnGz(),
			}),
		);
		expect(new GeoIp(geoDir).lookup("8.8.8.8")?.country).toBe("DE");
		expect(readdirSync(geoDir).every((f) => !f.endsWith(".part"))).toBe(true);
	});
});

describe("limited", () => {
	test("passes what fits and fails the stream at the first byte over", async () => {
		const sink: Buffer[] = [];
		await pipeline(
			Readable.from([Buffer.alloc(5), Buffer.alloc(5)]),
			limited(10, "x"),
			async (src) => {
				for await (const c of src) sink.push(c as Buffer);
			},
		);
		expect(Buffer.concat(sink).length).toBe(10);
		await expect(
			pipeline(
				Readable.from([Buffer.alloc(5), Buffer.alloc(6)]),
				limited(10, "download"),
				async (src) => {
					for await (const _ of src);
				},
			),
		).rejects.toThrow("The download is larger than 0 MB");
	});
});
