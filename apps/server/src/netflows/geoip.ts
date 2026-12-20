import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type AsnResponse, type CountryResponse, Reader } from "mmdb-lib";
import { COUNTRY_POINTS } from "./country-points.js";
import { isLocatable } from "./scope.js";

// Where a destination is, from the DB-IP Lite databases (CC BY 4.0, "IP geolocation by DB-IP"): Country (which country an
// address belongs to) and ASN (which network operator). There is no city level: the globe puts an address at its country's
// representative point, moved a little by a number taken from the address itself, so the same address is always in the same
// place and two addresses of one country do not sit on one pixel. Private, loopback, Tailscale and other local addresses are
// never looked up.

export const GEOIP_DIR = "/var/lib/neo/geoip";
export const GEOIP_FILES = {
	country: "dbip-country-lite.mmdb",
	asn: "dbip-asn-lite.mmdb",
} as const;

export interface GeoPlace {
	/** ISO 3166-1 alpha-2, upper case. */
	country: string | null;
	/** Null when the country has no point in the table, or no country database is loaded. */
	lat: number | null;
	lon: number | null;
	asn: number | null;
	asOrg: string | null;
}

type DbState = { state: "ready" | "missing"; builtAt?: number };

/** A small shift (up to about 3 degrees) that depends only on the address. */
export function jitter(ip: string, lat: number, lon: number): [number, number] {
	const h = createHash("sha1").update(ip).digest();
	const dLat = (((h[0] ?? 0) * 256 + (h[1] ?? 0)) / 65535 - 0.5) * 6;
	const dLon = (((h[2] ?? 0) * 256 + (h[3] ?? 0)) / 65535 - 0.5) * 8;
	const la = Math.max(-85, Math.min(85, lat + dLat));
	let lo = lon + dLon;
	if (lo > 180) lo -= 360;
	if (lo < -180) lo += 360;
	return [Math.round(la * 100) / 100, Math.round(lo * 100) / 100];
}

export class GeoIp {
	private country: Reader<CountryResponse> | null = null;
	private asn: Reader<AsnResponse> | null = null;
	private states: { country: DbState; asn: DbState } = {
		country: { state: "missing" },
		asn: { state: "missing" },
	};

	constructor(private readonly dir: string = GEOIP_DIR) {
		this.reload();
	}

	/** Reads both files again (after the update job swapped one in). A file that cannot be read leaves that database missing. */
	reload(): void {
		this.country = null;
		this.asn = null;
		this.states = { country: { state: "missing" }, asn: { state: "missing" } };
		const country = this.open<CountryResponse>(GEOIP_FILES.country);
		if (country) {
			this.country = country.reader;
			this.states.country = { state: "ready", builtAt: country.builtAt };
		}
		const asn = this.open<AsnResponse>(GEOIP_FILES.asn);
		if (asn) {
			this.asn = asn.reader;
			this.states.asn = { state: "ready", builtAt: asn.builtAt };
		}
	}

	private open<T extends CountryResponse | AsnResponse>(
		file: string,
	): { reader: Reader<T>; builtAt: number } | null {
		try {
			const path = join(this.dir, file);
			if (!statSync(path).isFile()) return null;
			const reader = new Reader<T>(readFileSync(path));
			return { reader, builtAt: reader.metadata.buildEpoch.getTime() };
		} catch {
			return null;
		}
	}

	status(): { country: DbState; asn: DbState } {
		return { country: { ...this.states.country }, asn: { ...this.states.asn } };
	}

	lookup(ip: string): GeoPlace | null {
		if (!isLocatable(ip)) return null;
		let country: string | null = null;
		let asn: number | null = null;
		let asOrg: string | null = null;
		try {
			const c = this.country?.get(ip);
			const code = c?.country?.iso_code;
			if (typeof code === "string" && /^[A-Za-z]{2}$/.test(code))
				country = code.toUpperCase();
		} catch {
			// an address this database cannot take (a malformed one): no answer
		}
		try {
			const a = this.asn?.get(ip);
			if (typeof a?.autonomous_system_number === "number")
				asn = a.autonomous_system_number;
			if (typeof a?.autonomous_system_organization === "string")
				asOrg = a.autonomous_system_organization.slice(0, 200);
		} catch {
			// as above
		}
		if (country === null && asn === null) return null;
		const point = country ? COUNTRY_POINTS[country] : undefined;
		const [lat, lon] = point ? jitter(ip, point[0], point[1]) : [null, null];
		return { country, lat, lon, asn, asOrg };
	}
}
