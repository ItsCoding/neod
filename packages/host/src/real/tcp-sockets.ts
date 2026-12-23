import { NeoError } from "@neo/shared";
import type { HostExec, TcpSocket, TcpSockets } from "../ports.js";

/**
 * The TCP sockets of the host's network, as `ss` lists them: one line each, with the socket's inode number and the bytes it
 * moved. neod runs it itself: its unit allows `AF_NETLINK`, and an unprivileged listing has the sockets of every user (not
 * whose they are: the root helper says that, `proc.sockets`). No address leaves here: of a peer only whether it is the NFS
 * service of the NAS is kept.
 */

const SS = "/usr/bin/ss";
const ARGS = ["-tinHOe"];
const TIMEOUT_MS = 5000;
/** Sockets one listing keeps; with more it is said to be cut. */
export const TCP_SOCKETS_MAX = 16_384;
const NFS_PORT = ":2049";

/** The address of `ss`'s `address:port`, without brackets, device (`%eth0`) and the prefix of an IPv4 address in IPv6. */
function addressOf(peer: string): string {
	let address = peer.slice(0, -NFS_PORT.length);
	if (address.startsWith("[")) address = address.slice(1, -1);
	const device = address.indexOf("%");
	if (device >= 0) address = address.slice(0, device);
	return address.startsWith("::ffff:") && address.includes(".")
		? address.slice("::ffff:".length)
		: address;
}

/** The number after `name` in a line; 0 when the line has none. `ss` prints a byte count only when it is not 0. */
function numberAt(line: string, at: number, name: string): number {
	return at < 0 ? 0 : Number.parseInt(line.slice(at + name.length), 10) || 0;
}

/**
 * `ss -tinHOe`. A line without an inode number is left out. The counts are the last of their name in the line: the name of a
 * control group, which stands before them, can hold anything but a newline. `sent` is what the peer acknowledged, so that a
 * byte sent again is not counted again.
 */
export function parseSs(text: string, nas: ReadonlySet<string>): TcpSockets {
	const sockets: TcpSocket[] = [];
	let truncated = false;
	for (const line of text.split("\n")) {
		// the first one: it stands before the control group
		const inode = numberAt(line, line.indexOf(" ino:"), " ino:");
		if (inode <= 0 || inode > 0xffff_ffff) continue;
		// state, the two queues, the local and the peer address
		const peer = line.split(/\s+/, 5)[4];
		if (peer === undefined) continue;
		if (sockets.length === TCP_SOCKETS_MAX) {
			truncated = true;
			break;
		}
		sockets.push({
			inode,
			sent: numberAt(line, line.lastIndexOf(" bytes_acked:"), " bytes_acked:"),
			received: numberAt(
				line,
				line.lastIndexOf(" bytes_received:"),
				" bytes_received:",
			),
			nas: peer.endsWith(NFS_PORT) && nas.has(addressOf(peer)),
		});
	}
	return { sockets, truncated };
}

export async function readTcpSockets(
	exec: HostExec,
	nas: readonly string[],
): Promise<TcpSockets> {
	const result = await exec(SS, ARGS, { timeoutMs: TIMEOUT_MS });
	if (result.code !== 0)
		throw new NeoError("UNAVAILABLE", "The TCP sockets could not be listed");
	return parseSs(result.stdout, new Set(nas));
}
