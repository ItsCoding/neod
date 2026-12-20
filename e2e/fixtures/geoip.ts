import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildMmdb } from "../../apps/server/src/netflows/test-mmdb.ts";

// A small GeoIP database for the e2e server (NEO_GEOIP_DIR), so that the globe of the Network tab has places. Test only: it names
// the public addresses of the scripted flows of the mock host (`E2E_FLOWS`), nothing else.
const PLACES = [
	{
		cidr: "140.82.112.0/20",
		country: "US",
		asn: 36459,
		org: "GitHub, Inc.",
	},
	{
		cidr: "104.18.0.0/16",
		country: "US",
		asn: 13335,
		org: "Cloudflare, Inc.",
	},
	{
		cidr: "185.199.108.0/22",
		country: "NL",
		asn: 54113,
		org: "Fastly, Inc.",
	},
	{
		cidr: "81.2.69.0/24",
		country: "GB",
		asn: 2856,
		org: "Example Telecom Ltd",
	},
	{
		cidr: "78.46.0.0/16",
		country: "DE",
		asn: 24940,
		org: "Example Cloud GmbH",
	},
	{
		cidr: "3.120.0.0/16",
		country: "DE",
		asn: 16509,
		org: "Example Analytics Inc",
	},
];

/** Writes the two databases into `dir` and returns it. */
export async function writeTestGeoip(dir: string): Promise<string> {
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "dbip-country-lite.mmdb"),
		buildMmdb(
			"DBIP-Country-Lite",
			PLACES.map((p) => ({
				cidr: p.cidr,
				data: { country: { iso_code: p.country } },
			})),
		),
	);
	await writeFile(
		join(dir, "dbip-asn-lite.mmdb"),
		buildMmdb(
			"DBIP-ASN-Lite",
			PLACES.map((p) => ({
				cidr: p.cidr,
				data: {
					autonomous_system_number: p.asn,
					autonomous_system_organization: p.org,
				},
			})),
		),
	);
	return dir;
}
