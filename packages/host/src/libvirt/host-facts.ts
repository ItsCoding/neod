import { XMLParser } from "fast-xml-parser";
import type { HostFacts } from "../ports.js";

// What a move looks at on a box, read from what libvirt and the kernel say: the processor (`virsh capabilities`), whether UEFI and a TPM can
// be used (`virsh domcapabilities`), and the default gateway (`ip route`, `ip neigh`). Pure parsers; the driver runs the commands.

const xml = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: "@_",
});

const asArray = <T>(value: T | T[] | undefined): T[] =>
	value === undefined ? [] : Array.isArray(value) ? value : [value];

/** The processor of the host in `virsh capabilities`: `<host><cpu><model>…</model><vendor>…</vendor><feature name='…'/>`. */
export function parseHostCpu(
	capabilitiesXml: string,
): Omit<HostFacts["cpu"], "models"> {
	try {
		const parsed = xml.parse(capabilitiesXml) as {
			capabilities?: {
				host?: {
					cpu?: {
						model?: unknown;
						vendor?: unknown;
						feature?: { "@_name"?: string } | { "@_name"?: string }[];
					};
				};
			};
		};
		const cpu = parsed.capabilities?.host?.cpu;
		const text = (v: unknown): string | null =>
			typeof v === "string" && v !== ""
				? v.slice(0, 100)
				: typeof v === "object" &&
						v !== null &&
						typeof (v as Record<string, unknown>)["#text"] === "string"
					? String((v as Record<string, unknown>)["#text"]).slice(0, 100)
					: null;
		return {
			vendor: text(cpu?.vendor),
			model: text(cpu?.model),
			features: asArray(cpu?.feature)
				.map((f) => f["@_name"])
				.filter((n): n is string => typeof n === "string" && n.length <= 40)
				.slice(0, 512),
		};
	} catch {
		return { vendor: null, model: null, features: [] };
	}
}

/** `<os supported='yes'><loader supported='yes'>`, `<tpm supported='yes'>` and the usable named models in `virsh domcapabilities`. */
export function parseDomCapabilities(domcapabilitiesXml: string): {
	uefi: boolean;
	tpm: boolean;
	models: string[];
} {
	const text = domcapabilitiesXml.replaceAll('"', "'");
	return {
		uefi: /<os\b[^>]*supported='yes'[\s\S]*?<loader\b[^>]*supported='yes'/.test(
			text,
		),
		tpm: /<tpm\b[^>]*supported='yes'/.test(text),
		models: [
			...text.matchAll(
				/<model\b[^>]*usable='yes'[^>]*>([A-Za-z0-9._-]{1,60})<\/model>/g,
			),
		]
			.map((m) => m[1] as string)
			.slice(0, 512),
	};
}

/**
 * The default gateway in `/proc/net/route` (tab separated: Iface Destination Gateway Flags … , addresses as little-endian hex): the line
 * whose destination and mask are 0 and whose flags have the gateway bit (2) set. The one with the lowest metric wins.
 */
export function parseProcRoute(text: string): string | null {
	let best: { metric: number; address: string } | null = null;
	for (const line of text.split("\n").slice(1)) {
		const f = line.trim().split(/\s+/);
		if (f.length < 8 || f[1] !== "00000000" || f[7] !== "00000000") continue;
		const flags = Number.parseInt(f[3] ?? "", 16);
		const raw = f[2] ?? "";
		if (!/^[0-9A-Fa-f]{8}$/.test(raw) || !(flags & 2) || raw === "00000000")
			continue;
		const metric = Number.parseInt(f[6] ?? "", 10) || 0;
		const address = [6, 4, 2, 0]
			.map((i) => Number.parseInt(raw.slice(i, i + 2), 16))
			.join(".");
		if (!best || metric < best.metric) best = { metric, address };
	}
	return best?.address ?? null;
}

/** The hardware address of `address` in `/proc/net/arp`; null while the neighbour is not in the table or not resolved. */
export function parseProcArp(text: string, address: string): string | null {
	for (const line of text.split("\n").slice(1)) {
		const f = line.trim().split(/\s+/);
		if (f[0] !== address || f.length < 4) continue;
		const flags = Number.parseInt(f[2] ?? "", 16);
		const mac = (f[3] ?? "").toLowerCase();
		if (
			flags & 2 &&
			/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) &&
			mac !== "00:00:00:00:00:00"
		)
			return mac;
	}
	return null;
}
