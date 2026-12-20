// A DNS server that stands in for a home router's resolver (and, with `answers`, for an upstream resolver), for the LAN-mode
// Verify tests and for the real-host tests, where it runs on the second dev-target container:
//   node fake-router-dns.ts --port 53 --host 0.0.0.0 --behavior forward --zone lab.example.test --lan-ip 172.17.0.2
// Only erasable TypeScript syntax and node: imports, so Node 26 runs it as it is.
import { createSocket, type Socket } from "node:dgram";

/**
 * What the router does with a name under the zone:
 *  - `forward`: it forwards the zone to neo, so the answer is the LAN address (a router set up as the guide says);
 *  - `rebind-drops`: it asks neo, gets a private address and drops it (DNS rebind protection): NOERROR, no answer;
 *  - `nxdomain`: it knows nothing about the zone and says so (no forwarding rule);
 *  - `zero`: it answers 0.0.0.0 (some filters block a name that way);
 *  - `silent`: it does not answer at all.
 */
export type RouterBehavior =
	"forward" | "rebind-drops" | "nxdomain" | "zero" | "silent";

export interface FakeRouterDnsOptions {
	port?: number;
	host?: string;
	behavior: RouterBehavior;
	/** `<sub>.<base>`. Names equal to it or under it follow `behavior`. */
	zone: string;
	/** The address `forward` answers (neo's LAN address). */
	lanIp?: string;
	/** Fixed answers for other names (`example.com` -> `93.184.216.34`, several addresses joined by commas); a name that is not listed is NXDOMAIN. */
	answers?: Record<string, string>;
}

export interface FakeRouterDns {
	port: number;
	/** The names that were asked, in order. */
	queries: string[];
	setBehavior(behavior: RouterBehavior): void;
	close(): Promise<void>;
}

function readName(
	message: Buffer,
	offset: number,
): { name: string; end: number } {
	const labels: string[] = [];
	let at = offset;
	for (;;) {
		const length = message[at] ?? 0;
		if (length === 0)
			return { name: labels.join(".").toLowerCase(), end: at + 1 };
		if (length > 63) throw new Error("compressed name in a question");
		labels.push(message.subarray(at + 1, at + 1 + length).toString("latin1"));
		at += length + 1;
	}
}

function reply(
	query: Buffer,
	end: number,
	rcode: number,
	address: string | null,
): Buffer {
	// `address` may be several addresses separated by commas (a name with more than one A record).
	const addresses = address ? address.split(",") : [];
	const header = Buffer.alloc(12);
	header.writeUInt16BE(query.readUInt16BE(0), 0);
	// QR, RD copied, RA, rcode
	header.writeUInt16BE(0x8180 | rcode, 2);
	header.writeUInt16BE(1, 4);
	header.writeUInt16BE(addresses.length, 6);
	const question = query.subarray(12, end + 4);
	const answers = addresses.map((ip) => {
		const answer = Buffer.alloc(16);
		answer.writeUInt16BE(0xc00c, 0);
		answer.writeUInt16BE(1, 2);
		answer.writeUInt16BE(1, 4);
		answer.writeUInt32BE(30, 6);
		answer.writeUInt16BE(4, 10);
		const parts = ip.split(".").map(Number);
		for (let i = 0; i < 4; i++) answer[12 + i] = parts[i] ?? 0;
		return answer;
	});
	return Buffer.concat([header, question, ...answers]);
}

export async function startFakeRouterDns(
	opts: FakeRouterDnsOptions,
): Promise<FakeRouterDns> {
	let behavior = opts.behavior;
	const queries: string[] = [];
	const socket: Socket = createSocket("udp4");
	socket.on("message", (message, remote) => {
		try {
			const { name, end } = readName(message, 12);
			queries.push(name);
			const qtype = message.readUInt16BE(end);
			const inZone = name === opts.zone || name.endsWith(`.${opts.zone}`);
			let out: Buffer | null;
			const fixed = opts.answers?.[name];
			if (inZone) {
				if (behavior === "silent") return;
				if (behavior === "nxdomain") out = reply(message, end, 3, null);
				else if (qtype !== 1 || behavior === "rebind-drops")
					out = reply(message, end, 0, null);
				else
					out = reply(
						message,
						end,
						0,
						behavior === "zero" ? "0.0.0.0" : (opts.lanIp ?? "192.168.1.5"),
					);
			} else if (fixed && qtype === 1) {
				out = reply(message, end, 0, fixed);
			} else {
				out = reply(message, end, 3, null);
			}
			socket.send(out, remote.port, remote.address);
		} catch {
			// not a query we understand: no answer
		}
	});
	await new Promise<void>((resolve) =>
		socket.bind(opts.port ?? 0, opts.host ?? "127.0.0.1", resolve),
	);
	return {
		port: socket.address().port,
		queries,
		setBehavior(next) {
			behavior = next;
		},
		close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
	};
}

// Command line: only when this file is the program that was started.
if (process.argv[1]?.endsWith("fake-router-dns.ts")) {
	const arg = (name: string, fallback: string) => {
		const i = process.argv.indexOf(`--${name}`);
		return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
	};
	const answers: Record<string, string> = {};
	process.argv.forEach((value, i) => {
		if (value !== "--answer") return;
		const [name, ip] = (process.argv[i + 1] ?? "").split("=");
		if (name && ip) answers[name.toLowerCase()] = ip;
	});
	const fake = await startFakeRouterDns({
		port: Number(arg("port", "53")),
		host: arg("host", "0.0.0.0"),
		behavior: arg("behavior", "forward") as RouterBehavior,
		zone: arg("zone", "lab.example.test"),
		lanIp: arg("lan-ip", "192.168.1.5"),
		answers,
	});
	console.log(`fake router dns on port ${fake.port}`);
}
