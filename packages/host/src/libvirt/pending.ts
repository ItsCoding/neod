import type { HardwareField } from "@neo/shared";
import { type ParsedDomain, parseDomainXml } from "./parse.js";

const same = (a: unknown, b: unknown): boolean =>
	JSON.stringify(a) === JSON.stringify(b);

/** The adapters of a domain, keyed by MAC, with what the person can pick (`source`). */
const adapters = (d: ParsedDomain) =>
	[...d.nics]
		.map((n) => ({ mac: n.mac.toLowerCase(), source: n.source }))
		.sort((a, b) => a.mac.localeCompare(b.mac));

/**
 * The fields where the saved definition (`dumpxml --inactive`) differs from what the running machine uses
 * (`dumpxml`): the changes that wait for the next start.
 */
export function pendingFromParsed(
	live: ParsedDomain,
	inactive: ParsedDomain,
): HardwareField[] {
	const out: HardwareField[] = [];
	if (live.vcpus !== inactive.vcpus) out.push("vcpus");
	if (live.memoryKiB !== inactive.memoryKiB) out.push("maxMemory");
	if (!same(live.bootOrder, inactive.bootOrder)) out.push("bootOrder");
	if (!same(adapters(live), adapters(inactive))) out.push("network");
	if (live.keymap !== inactive.keymap) out.push("keymap");
	if (live.video !== inactive.video) out.push("video");
	if (live.firmware !== inactive.firmware) out.push("secureBoot");
	if (live.vdagent !== inactive.vdagent) out.push("clipboard");
	return out;
}

/** `pendingFromParsed` for the two XML documents of `dumpxml` and `dumpxml --inactive`. */
export function pendingFields(
	liveXml: string,
	inactiveXml: string,
): HardwareField[] {
	return pendingFromParsed(
		parseDomainXml(liveXml),
		parseDomainXml(inactiveXml),
	);
}
