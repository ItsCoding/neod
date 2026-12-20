import { isIPv4 } from "node:net";
import { normalizeMac } from "./mac.js";

export interface ArpRow {
	ip: string;
	mac: string;
	/** The kernel resolved it: flag 0x2 (ATF_COM) and a real MAC. */
	complete: boolean;
}

const ATF_COM = 0x2;
const ZERO_MAC = "00:00:00:00:00:00";

/**
 * The rows of `/proc/net/arp` text for one interface. The header is skipped; a row that does not read as
 * `IP type flags MAC mask device` is skipped too (the file is the kernel's, but a short or odd row costs nothing to ignore).
 */
export function parseArp(text: string, iface: string): ArpRow[] {
	const rows: ArpRow[] = [];
	for (const line of text.split("\n").slice(1)) {
		const [ip, , flags, hw, , device] = line.trim().split(/\s+/);
		if (!ip || !hw || device !== iface || !isIPv4(ip)) continue;
		const mac = normalizeMac(hw);
		if (mac === null) continue;
		const com = (Number.parseInt(flags ?? "", 16) & ATF_COM) !== 0;
		rows.push({ ip, mac, complete: com && mac !== ZERO_MAC });
	}
	return rows;
}
