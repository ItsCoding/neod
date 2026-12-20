import { isPrivateMac, normalizeMac } from "./mac.js";
import { OUI_DATA } from "./oui-data.js";

let table: Map<string, string> | undefined;

function load(): Map<string, string> {
	if (!table) {
		table = new Map();
		for (const line of OUI_DATA.split("\n")) {
			const tab = line.indexOf("\t");
			if (tab === 6) table.set(line.slice(0, 6), line.slice(7));
		}
	}
	return table;
}

/** The maker of a MAC from the bundled IEEE list (MA-L); null for a private (locally administered) address or an unknown prefix. */
export function makerOf(mac: string): string | null {
	const normal = normalizeMac(mac);
	if (normal === null || isPrivateMac(normal)) return null;
	return load().get(normal.slice(0, 8).replace(/:/g, "").toUpperCase()) ?? null;
}
