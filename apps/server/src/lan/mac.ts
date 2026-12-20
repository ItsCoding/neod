import { normalizeMac } from "@neo/shared";

export { normalizeMac };

/** A locally administered (private) address: bit 0x02 of the first octet. Phones use one per network. */
export function isPrivateMac(mac: string): boolean {
	return (Number.parseInt(mac.slice(0, 2), 16) & 0x02) !== 0;
}

/** The Wake-on-LAN magic packet: 6 x 0xFF, then the MAC 16 times (102 bytes). Throws for anything but a MAC. */
export function magicPacket(mac: string): Uint8Array {
	const normal = normalizeMac(mac);
	if (normal === null) throw new Error("not a MAC address");
	const bytes = normal.split(":").map((h) => Number.parseInt(h, 16));
	const packet = new Uint8Array(102).fill(0xff);
	for (let i = 0; i < 16; i++) packet.set(bytes, 6 + i * 6);
	return packet;
}
