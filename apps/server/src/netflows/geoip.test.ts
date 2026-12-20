import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { GEOIP_FILES, GeoIp, jitter } from "./geoip.js";
import { buildMmdb } from "./test-mmdb.js";

let dir: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-geoip-"));
});
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

const countryDb = () =>
	buildMmdb("DBIP-Country-Lite", [
		{ cidr: "140.82.112.0/20", data: { country: { iso_code: "US" } } },
		{ cidr: "185.199.108.0/22", data: { country: { iso_code: "NL" } } },
		{ cidr: "203.0.113.0/24", data: { country: { iso_code: "ZZ" } } },
		{ cidr: "2606:4700::/32", data: { country: { iso_code: "US" } } },
		{ cidr: "10.0.0.0/8", data: { country: { iso_code: "XX" } } },
	]);
const asnDb = () =>
	buildMmdb("DBIP-ASN-Lite", [
		{
			cidr: "140.82.112.0/20",
			data: {
				autonomous_system_number: 36459,
				autonomous_system_organization: "GitHub, Inc.",
			},
		},
		{
			cidr: "2606:4700::/32",
			data: {
				autonomous_system_number: 13335,
				autonomous_system_organization: "Cloudflare, Inc.",
			},
		},
	]);

function dbDir(name: string, files: { country?: Buffer; asn?: Buffer }) {
	const d = join(dir, name);
	mkdirSync(d, { recursive: true });
	if (files.country) writeFileSync(join(d, GEOIP_FILES.country), files.country);
	if (files.asn) writeFileSync(join(d, GEOIP_FILES.asn), files.asn);
	return d;
}

describe("GeoIp", () => {
	test("an address gets its country, its place on the globe and its network", () => {
		const geo = new GeoIp(
			dbDir("both", { country: countryDb(), asn: asnDb() }),
		);
		const g = geo.lookup("140.82.121.4");
		expect(g).toMatchObject({
			country: "US",
			asn: 36459,
			asOrg: "GitHub, Inc.",
		});
		// the point of the US, moved by at most 3 and 4 degrees
		expect(Math.abs((g?.lat ?? 0) - 39.8)).toBeLessThanOrEqual(3);
		expect(Math.abs((g?.lon ?? 0) - -98.6)).toBeLessThanOrEqual(4);
		expect(geo.lookup("185.199.108.153")).toMatchObject({
			country: "NL",
			asn: null,
			asOrg: null,
		});
		expect(geo.lookup("2606:4700::6810:84e5")).toMatchObject({
			country: "US",
			asOrg: "Cloudflare, Inc.",
		});
	});

	test("the same address is always in the same place; two addresses of a country are not on one point", () => {
		const geo = new GeoIp(
			dbDir("both2", { country: countryDb(), asn: asnDb() }),
		);
		const a = geo.lookup("140.82.121.4");
		const b = geo.lookup("140.82.121.5");
		expect(geo.lookup("140.82.121.4")).toEqual(a);
		expect([a?.lat, a?.lon]).not.toEqual([b?.lat, b?.lon]);
	});

	test("private, loopback, CGNAT, Tailscale and link-local addresses are never looked up, even when a database has a record", () => {
		const geo = new GeoIp(
			dbDir("priv", { country: countryDb(), asn: asnDb() }),
		);
		for (const ip of [
			"10.1.2.3",
			"192.168.1.5",
			"127.0.0.1",
			"100.64.1.1",
			"fd7a:115c:a1e0::1",
			"fe80::1",
			"169.254.2.2",
		])
			expect(geo.lookup(ip), ip).toBeNull();
	});

	test("an address that is in no database, or a country with no point, gives a partial answer or none", () => {
		const geo = new GeoIp(
			dbDir("partial", { country: countryDb(), asn: asnDb() }),
		);
		expect(geo.lookup("8.8.8.8")).toBeNull();
		// a country code the table does not know: the country is still said, there is no place for it
		expect(geo.lookup("203.0.113.9")).toMatchObject({
			country: "ZZ",
			lat: null,
			lon: null,
		});
	});

	test("with only the ASN database there is a network and no place; with none there is nothing", () => {
		const asnOnly = new GeoIp(dbDir("asnonly", { asn: asnDb() }));
		expect(asnOnly.lookup("140.82.121.4")).toMatchObject({
			country: null,
			lat: null,
			asOrg: "GitHub, Inc.",
		});
		expect(asnOnly.status()).toMatchObject({
			country: { state: "missing" },
			asn: { state: "ready" },
		});
		const none = new GeoIp(dbDir("none", {}));
		expect(none.lookup("140.82.121.4")).toBeNull();
		expect(none.status().country.state).toBe("missing");
		expect(new GeoIp(join(dir, "does-not-exist")).lookup("8.8.8.8")).toBeNull();
	});

	test("a damaged file leaves its database missing and does not throw", () => {
		const d = dbDir("bad", { asn: asnDb() });
		writeFileSync(
			join(d, GEOIP_FILES.country),
			Buffer.from("not a database at all"),
		);
		const geo = new GeoIp(d);
		expect(geo.status().country.state).toBe("missing");
		expect(geo.lookup("140.82.121.4")?.asOrg).toBe("GitHub, Inc.");
	});

	test("status says when a database was built; reload picks up a swapped file", () => {
		const d = dbDir("reload", {});
		const geo = new GeoIp(d);
		expect(geo.status().asn.state).toBe("missing");
		writeFileSync(join(d, GEOIP_FILES.asn), asnDb());
		geo.reload();
		expect(geo.status().asn.state).toBe("ready");
		expect(geo.status().asn.builtAt).toBe(1_795_000_000_000);
	});
});

describe("jitter", () => {
	test("stays on the globe", () => {
		for (let i = 0; i < 200; i++) {
			const [lat, lon] = jitter(
				`1.2.3.${i}`,
				i % 2 ? 84 : -84,
				i % 3 ? 179 : -179,
			);
			expect(lat).toBeLessThanOrEqual(85);
			expect(lat).toBeGreaterThanOrEqual(-85);
			expect(lon).toBeLessThanOrEqual(180);
			expect(lon).toBeGreaterThanOrEqual(-180);
		}
	});
});
