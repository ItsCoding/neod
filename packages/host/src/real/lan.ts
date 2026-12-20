import { createSocket } from "node:dgram";
import { readFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import { join } from "node:path";
import type { LanDriver, LanInterface } from "../lan.js";

export interface RealLanOptions {
	/** Root of the /proc tree. Defaults to "/". */
	root?: string;
	/** Default `os.networkInterfaces`. */
	interfaces?: () => Record<string, NetworkInterfaceInfo[] | undefined>;
}

function prefixOf(info: NetworkInterfaceInfo): number | null {
	const fromCidr = /\/(\d{1,2})$/.exec(info.cidr ?? "")?.[1];
	if (fromCidr !== undefined) return Number(fromCidr);
	const octets = info.netmask.split(".").map(Number);
	if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o)))
		return null;
	return octets.reduce((n, o) => n + o.toString(2).replace(/0/g, "").length, 0);
}

/** The IPv4 addresses of the host's interfaces, loopback and addresses without a mask left out. */
export function lanInterfaces(
	all: Record<string, NetworkInterfaceInfo[] | undefined>,
): LanInterface[] {
	const out: LanInterface[] = [];
	for (const [name, infos] of Object.entries(all))
		for (const info of infos ?? []) {
			if (info.family !== "IPv4" || info.internal) continue;
			const prefix = prefixOf(info);
			if (prefix === null || prefix < 0 || prefix > 32) continue;
			out.push({ name, address: info.address, prefix, mac: info.mac });
		}
	return out;
}

/** The LAN module's host seam: kernel tables read as text, and unprivileged UDP over `node:dgram`. */
export function createRealLan(options: RealLanOptions = {}): LanDriver {
	const root = options.root ?? "/";
	const read = (path: string) => readFile(join(root, path), "utf8");
	return {
		readArp: () => read("proc/net/arp"),
		readRoutes: () => read("proc/net/route"),
		interfaces: () =>
			lanInterfaces((options.interfaces ?? networkInterfaces)()),
		sendUdp: ({ from, to, port, payload, broadcast }) =>
			new Promise<void>((resolve, reject) => {
				if (!isIPv4(from) || !isIPv4(to) || !Number.isInteger(port)) {
					reject(new Error("an IPv4 address and a port are needed"));
					return;
				}
				const socket = createSocket("udp4");
				const done = (error?: Error) => {
					try {
						socket.close();
					} catch {
						// closed already
					}
					if (error) reject(error);
					else resolve();
				};
				socket.once("error", done);
				socket.bind({ address: from, port: 0 }, () => {
					try {
						if (broadcast) socket.setBroadcast(true);
						socket.send(payload, port, to, (error) => done(error ?? undefined));
					} catch (error) {
						done(error as Error);
					}
				});
			}),
		query: ({ to, port, payload, timeoutMs }) =>
			new Promise<Uint8Array | null>((resolve) => {
				if (!isIPv4(to) || !Number.isInteger(port)) {
					resolve(null);
					return;
				}
				const socket = createSocket("udp4");
				let timer: NodeJS.Timeout | undefined;
				const done = (answer: Uint8Array | null) => {
					clearTimeout(timer);
					try {
						socket.close();
					} catch {
						// closed already
					}
					resolve(answer);
				};
				timer = setTimeout(() => done(null), timeoutMs);
				socket.once("error", () => done(null));
				// Only the asked host answers; anything else on the port is noise.
				socket.on("message", (message, from) => {
					if (from.address === to && from.port === port)
						done(new Uint8Array(message));
				});
				socket.bind({ port: 0 }, () => {
					socket.send(payload, port, to, (error) => {
						if (error) done(null);
					});
				});
			}),
	};
}
