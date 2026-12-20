import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LINKTYPE_LINUX_SLL2, sll2Frame } from "@neo/host";
import { PcapReader, type PcapRecord } from "./pcap.js";

/** A recorded file of fixtures/. */
export const fixture = (name: string): Buffer =>
	readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)));

/** The records of a recorded pcap fixture. */
export const fixtureRecords = (name: string): PcapRecord[] =>
	new PcapReader().push(fixture(name));

/** A LINUX_SLL2 record around a network-layer packet. */
export function sllRecord(
	l3: Buffer,
	ethertype: number,
	opts: { ifindex?: number; mac?: string; packetType?: number } = {},
): PcapRecord {
	const data = sll2Frame(l3, ethertype, opts);
	return {
		ts: 1_700_000_000_000,
		ifindex: opts.ifindex ?? 2,
		linkType: LINKTYPE_LINUX_SLL2,
		data,
		origLen: data.length,
	};
}

/** A record of the given link type with the bytes as they are. */
export function rawRecord(data: Buffer, linkType: number): PcapRecord {
	return {
		ts: 1_700_000_000_000,
		ifindex: 0,
		linkType,
		data,
		origLen: data.length,
	};
}
