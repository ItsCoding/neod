import { Readable } from "node:stream";
import type { FlowSource, FlowStreamKind, NetflowsDriver } from "../ports.js";
import {
	arpMessage,
	clientHello,
	dnsMessage,
	ETHERTYPE_ARP,
	ETHERTYPE_IPV4,
	ipv4Packet,
	pcapHeader,
	pcapRecord,
	sll2Frame,
	tcpSegment,
	udpDatagram,
} from "./netflows-packets.js";

// The scripted flow source of the mock host (always on; `NEO_MOCK_FLOWS=e2e` picks the scenario of the e2e specs below): it writes what the capture units would write, conntrack event
// lines and a pcap stream, so the parser child, the attribution and the store run the same code as on a real host. The set
// of flows is deterministic: every tick each scripted flow starts and ends once with fixed byte counts. Nothing here touches
// the network.

export interface MockFlow {
	/** The one who connects: a container's or VM's address, or the host's. */
	src: string;
	/** The address connected to. */
	dst: string;
	dport: number;
	proto?: "tcp" | "udp";
	/** The name that `src` looked up for `dst` (a DNS query and answer are written for it), and, for tcp 443, the ClientHello's name. */
	name?: string;
	/** The connmark of a host service (see FLOW_MARKS); 0 when the flow is not one. */
	mark?: number;
	bytesOrig?: number;
	bytesReply?: number;
	/** Written every `every` ticks (default 1). */
	every?: number;
	/** After NAT: the reply tuple's source (a DNAT'd inbound flow). Default: `dst`. */
	replySrc?: string;
	/** After NAT: the reply tuple's destination (masquerading). Default: `src`. */
	replyDst?: string;
}

export interface MockFlowOptions {
	flows?: MockFlow[];
	/** Neighbours that get an ARP reply written (an address and the MAC it is at). */
	neighbors?: { ip: string; mac: string }[];
	/** The resolver the scripted queries go to. */
	resolver?: string;
	/** The clock; default Date.now. */
	now?: () => number;
	/** The time between ticks of the live ct stream, ms. Default 1000. */
	tickMs?: number;
	/** Write the warning about lost events once, after this many ticks (a lossy window). */
	lossAfterTicks?: number;
}

const DEFAULT_FLOWS: MockFlow[] = [
	{
		src: "172.21.0.2",
		dst: "140.82.121.4",
		dport: 443,
		name: "api.github.com",
		bytesOrig: 4_200,
		bytesReply: 38_000,
	},
	{
		src: "172.21.0.2",
		dst: "104.18.20.10",
		dport: 443,
		name: "cdn.example.net",
		bytesOrig: 900,
		bytesReply: 120_000,
	},
];

/**
 * The scenario of the e2e specs (`NEO_MOCK_FLOWS=e2e`): several owners, an inbound LAN flow, a tunnel hop, a destination that
 * only appears after about 16 seconds (so it is new once a short learning period is over), and one warning about lost events.
 * The public addresses are in the test GeoIP database of the e2e fixture. Test only: no setting of a real install reads this.
 */
export const E2E_FLOWS: MockFlowOptions = {
	flows: [
		// vaultwarden: immich is stopped in the full app, so its flows would have no owner
		{
			src: "172.20.0.2",
			dst: "140.82.121.4",
			dport: 443,
			name: "api.github.com",
			bytesOrig: 4_200,
			bytesReply: 38_000,
		},
		{
			src: "172.20.0.2",
			dst: "104.18.20.10",
			dport: 443,
			name: "cdn.example.net",
			bytesOrig: 900,
			bytesReply: 120_000,
		},
		{
			src: "172.18.0.2",
			dst: "185.199.108.153",
			dport: 443,
			name: "metadata.example.nl",
			bytesOrig: 2_000,
			bytesReply: 6_000_000,
		},
		{
			src: "172.19.0.2",
			dst: "81.2.69.142",
			dport: 443,
			name: "updates.example.co.uk",
			bytesOrig: 8_000,
			bytesReply: 250_000,
		},
		{
			// the machine dev-debian-01
			src: "192.168.1.41",
			dst: "78.46.10.20",
			dport: 443,
			name: "deb.example.de",
			bytesOrig: 12_000,
			bytesReply: 900_000,
		},
		{
			// Caddy (mark 0x11) reaching vaultwarden
			src: "127.0.0.1",
			dst: "172.20.0.2",
			dport: 8080,
			mark: 0x11,
			bytesOrig: 1_000,
			bytesReply: 20_000,
		},
		{
			// a LAN device using jellyfin: DNAT to the container
			src: "192.168.1.60",
			dst: "192.168.1.2",
			dport: 8096,
			replySrc: "172.18.0.2",
			replyDst: "192.168.1.60",
			bytesOrig: 3_000,
			bytesReply: 450_000,
		},
		{
			// cloudflared handing a request from the tunnel to Caddy (loopback, mark 0x12)
			src: "127.0.0.1",
			dst: "127.0.0.1",
			dport: 8444,
			mark: 0x12,
			bytesOrig: 2_000,
			bytesReply: 90_000,
		},
		{
			// first written at tick 16: a new destination for vaultwarden
			src: "172.20.0.2",
			dst: "3.120.0.9",
			dport: 443,
			name: "telemetry.example.io",
			bytesOrig: 700,
			bytesReply: 300,
			every: 16,
		},
	],
	lossAfterTicks: 6,
};

function ctLine(
	event: "NEW" | "DESTROY",
	ts: number,
	id: number,
	f: Required<Pick<MockFlow, "proto" | "mark">> & MockFlow,
	sport: number,
): string {
	const sec = Math.floor(ts / 1000);
	const usec = String(Math.floor((ts % 1000) * 1000)).padStart(6, "0");
	const num = f.proto === "tcp" ? 6 : 17;
	const rsrc = f.replySrc ?? f.dst;
	const rdst = f.replyDst ?? f.src;
	const counters =
		event === "DESTROY"
			? ` packets=${Math.ceil((f.bytesOrig ?? 0) / 800)} bytes=${f.bytesOrig ?? 0}`
			: "";
	const replyCounters =
		event === "DESTROY"
			? ` packets=${Math.ceil((f.bytesReply ?? 0) / 1400)} bytes=${f.bytesReply ?? 0}`
			: "";
	const state =
		f.proto === "tcp" ? (event === "NEW" ? "SYN_SENT " : "TIME_WAIT ") : "";
	const flag = event === "NEW" ? " [UNREPLIED]" : " [ASSURED]";
	const delta = event === "DESTROY" ? " delta-time=1" : "";
	const tail = event === "DESTROY" ? " [USERSPACE] portid=1" : "";
	return `[${sec}.${usec}]\t${event === "NEW" ? "    [NEW]" : "[DESTROY]"} ipv4     2 ${f.proto.padEnd(8)} ${num} ${event === "NEW" ? 120 : 118} ${state}src=${f.src} dst=${f.dst} sport=${sport} dport=${f.dport}${counters}${flag} src=${rsrc} dst=${rdst} sport=${f.dport} dport=${sport}${replyCounters} mark=${f.mark}${delta} id=${id}${tail}`;
}

export function createMockFlowSource(
	options: MockFlowOptions = {},
): FlowSource & {
	/** The warning about lost events, written to the live ct stream now. */
	injectLoss(): void;
} {
	const flows = options.flows ?? DEFAULT_FLOWS;
	const neighbors = options.neighbors ?? [];
	const resolver = options.resolver ?? "192.168.1.1";
	const now = options.now ?? Date.now;
	const tickMs = options.tickMs ?? 1000;
	let nextId = 1000;
	const liveCt = new Set<Readable>();

	function ctStream(): Readable {
		let tick = 0;
		const stream = new Readable({ read() {} });
		const timer = setInterval(() => {
			tick++;
			const ts = now();
			flows.forEach((flow, i) => {
				if (tick % (flow.every ?? 1) !== 0) return;
				const f = { proto: "tcp" as const, mark: 0, ...flow };
				const id = nextId++;
				const sport = 30_000 + ((id * 7) % 20_000);
				stream.push(`${ctLine("NEW", ts, id, f, sport + i)}\n`);
				stream.push(`${ctLine("DESTROY", ts + 100, id, f, sport + i)}\n`);
			});
			if (
				options.lossAfterTicks !== undefined &&
				tick === options.lossAfterTicks
			)
				stream.push(
					"WARNING: We have hit ENOBUFS! We are losing events.\nThis message means that the current netlink socket buffer size is too small.\nPlease, check --buffer-size in conntrack(8) manpage.\n",
				);
		}, tickMs);
		timer.unref?.();
		stream.on("close", () => {
			clearInterval(timer);
			liveCt.delete(stream);
		});
		liveCt.add(stream);
		return stream;
	}

	function pcapStream(): Readable {
		const stream = new Readable({ read() {} });
		stream.push(pcapHeader());
		const write = () => {
			const ts = now();
			const record = (l3: Buffer, ethertype: number, at: number) =>
				stream.push(
					pcapRecord({
						ts: at,
						data: sll2Frame(l3, ethertype, { ifindex: 2 }),
					}),
				);
			neighbors.forEach((n, i) => {
				record(
					arpMessage(2, n.mac, n.ip, "02:00:00:00:00:fe", "192.168.1.2"),
					ETHERTYPE_ARP,
					ts + i,
				);
			});
			const seen = new Set<string>();
			flows.forEach((flow, i) => {
				if (!flow.name) return;
				const key = `${flow.src}|${flow.name}`;
				if (seen.has(key)) return;
				seen.add(key);
				const sport = 40_000 + i;
				const id = 0x1000 + i;
				const query = dnsMessage({
					id,
					qr: false,
					questions: [{ name: flow.name, type: "A" }],
				});
				const answer = dnsMessage({
					id,
					qr: true,
					questions: [{ name: flow.name, type: "A" }],
					answers: [{ name: flow.name, type: "A", ttl: 300, data: flow.dst }],
				});
				record(
					ipv4Packet(flow.src, resolver, 17, udpDatagram(sport, 53, query)),
					ETHERTYPE_IPV4,
					ts,
				);
				record(
					ipv4Packet(resolver, flow.src, 17, udpDatagram(53, sport, answer)),
					ETHERTYPE_IPV4,
					ts + 5,
				);
				if (flow.dport === 443 && (flow.proto ?? "tcp") === "tcp")
					record(
						ipv4Packet(
							flow.src,
							flow.dst,
							6,
							tcpSegment(sport + 1000, 443, clientHello(flow.name)),
						),
						ETHERTYPE_IPV4,
						ts + 20,
					);
			});
		};
		write();
		const timer = setInterval(write, Math.max(tickMs * 10, 100));
		timer.unref?.();
		stream.on("close", () => clearInterval(timer));
		return stream;
	}

	return {
		connect(kind: FlowStreamKind): Readable {
			return kind === "ct" ? ctStream() : pcapStream();
		},
		dump(): Promise<Readable> {
			// every scripted flow is over within its tick: there is nothing live to list
			return Promise.resolve(Readable.from([]));
		},
		injectLoss() {
			for (const s of liveCt)
				s.push(
					"WARNING: We have hit ENOBUFS! We are losing events.\nThis message means that the current netlink socket buffer size is too small.\n",
				);
		},
	};
}

export function createMockNetflows(options?: MockFlowOptions): NetflowsDriver {
	return { scripted: createMockFlowSource(options) };
}
