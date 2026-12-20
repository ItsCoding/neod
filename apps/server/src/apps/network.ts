import type { NetworkRecord } from "@neo/host";
import { NeoError } from "@neo/shared";
import { inCidr } from "../stacks/ipam.js";

// The address of the dev container on its own network. Docker picks the network's subnet; the container gets the first address
// after the gateway, written into the dev compose file (`ipv4_address`), so the gateway has a fixed upstream.

const toInt = (ip: string): number =>
	ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
const toIp = (n: number): string =>
	[n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

/** The address the dev container has on its network: the one after the gateway (the first usable one when there is none). */
export function previewAddressOf(net: NetworkRecord): string {
	const subnet = net.subnets.find((s) =>
		/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(s.subnet),
	);
	if (!subnet)
		throw new NeoError(
			"UNAVAILABLE",
			`The network ${net.name} has no IPv4 subnet`,
		);
	const [base, bits] = subnet.subnet.split("/") as [string, string];
	const size = 2 ** (32 - Number(bits));
	if (!Number.isInteger(size) || size < 8)
		throw new NeoError(
			"UNAVAILABLE",
			`The subnet ${subnet.subnet} is too small`,
		);
	const start = Math.floor(toInt(base) / size) * size;
	const gateway =
		subnet.gateway && inCidr(subnet.gateway, subnet.subnet)
			? toInt(subnet.gateway)
			: start + 1;
	const ip = toIp(gateway + 1);
	if (!inCidr(ip, subnet.subnet))
		throw new NeoError("UNAVAILABLE", `The subnet ${subnet.subnet} is full`);
	return ip;
}
