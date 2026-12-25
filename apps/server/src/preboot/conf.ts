import { PB_MAPPER } from "./paths.js";

// /neo-preboot/conf.json of the image: what the unlock program needs to know. The hook writes it from /etc/neo/preboot.conf and net.env.
// Only the partition and the mapper matter here; the device path is built from the UUID, never taken from the file as a path.

const PART_UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface UnlockConf {
	device: string;
	mapper: "neo-root";
	/** `inplace`: the partition may be a plain ext4 that is not encrypted yet (the in-place encryption); `fresh`: it is always LUKS. */
	layout: "fresh" | "inplace";
}

export function readUnlockConf(text: string): UnlockConf {
	let v: unknown;
	try {
		v = JSON.parse(text);
	} catch {
		throw new Error("the unlock config is not valid JSON");
	}
	if (typeof v !== "object" || v === null || Array.isArray(v))
		throw new Error("the unlock config is not an object");
	const o = v as Record<string, unknown>;
	if (typeof o.partUuid !== "string" || !PART_UUID.test(o.partUuid))
		throw new Error("the unlock config has no valid partition UUID");
	if (o.mapper !== PB_MAPPER)
		throw new Error(`the unlock config's mapper is not ${PB_MAPPER}`);
	return {
		device: `/dev/disk/by-partuuid/${o.partUuid}`,
		mapper: PB_MAPPER,
		layout: o.layout === "inplace" ? "inplace" : "fresh",
	};
}
