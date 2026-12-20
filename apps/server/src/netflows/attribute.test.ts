import { FLOW_MARKS } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	type Attribution,
	type AttributionContext,
	attribute,
	type ContainerRecordLike,
	OwnerDirectory,
	unitOfMark,
} from "./attribute.js";
import type { AggRow } from "./ipc.js";

const HOST = "192.168.1.2";
const T = 1_795_398_000_000;

const container = (
	over: Partial<ContainerRecordLike> & { ip: string },
): ContainerRecordLike => {
	const { ip, ...rest } = over;
	return {
		id: "c1",
		name: "immich_server",
		stack: "immich",
		project: "immich",
		state: "running",
		startedAt: T - 3_600_000,
		networks: [{ name: "immich_default", ip }],
		...rest,
	};
};

function setup() {
	const dir = new OwnerDirectory();
	dir.syncContainers(
		[
			container({ ip: "172.21.0.2" }),
			container({ id: "c2", name: "immich_redis", ip: "172.21.0.3" }),
			container({
				id: "c3",
				name: "jellyfin",
				stack: null,
				project: null,
				ip: "172.18.0.2",
			}),
			container({
				id: "c4",
				name: "proxied",
				stack: "web",
				project: "web",
				ip: "172.30.1.4",
			}),
		],
		T - 1_000_000,
	);
	dir.syncMachines([
		{
			id: "11111111-1111-4111-8111-111111111111",
			name: "home-assistant",
			macs: ["52:54:00:9e:61:b3"],
			ip: null,
		},
		{
			id: "22222222-2222-4222-8222-222222222222",
			name: "dev-host",
			macs: ["52:54:00:4a:1c:07"],
			ip: "192.168.1.60",
		},
	]);
	dir.observeMac("192.168.1.50", "52:54:00:9E:61:B3", T - 1000);
	dir.observeMac("fd00::50", "52:54:00:9e:61:b3", T - 1000);
	dir.setDockerSubnets([
		(ip) =>
			ip.startsWith("172.2") ||
			ip.startsWith("172.30.") ||
			ip.startsWith("172.18."),
	]);
	const ctx: AttributionContext = {
		dir,
		isHostIp: (ip) => ip === HOST || ip === "172.30.0.1" || ip === "100.64.0.9",
		tailscalePeers: new Map([
			["100.101.102.103", "phone.example-tailnet.ts.net"],
		]),
		routeHosts: new Map([
			["172.30.1.4:8080", ["immich.example.com", "photos.example.com"]],
		]),
		tunnelPort: 8444,
	};
	return { dir, ctx };
}

const row = (over: Partial<AggRow>): AggRow => ({
	proto: "tcp",
	src: "172.21.0.2",
	dst: "140.82.121.4",
	dport: 443,
	rsrc: "140.82.121.4",
	rdst: HOST,
	mark: 0,
	bytesOrig: 100,
	bytesReply: 1000,
	flows: 1,
	firstTs: T,
	lastTs: T,
	...over,
});

const one = (a: Attribution[]): Attribution => {
	expect(a).toHaveLength(1);
	return a[0] as Attribution;
};

describe("a container's flows", () => {
	test("outbound from a container address: the stack is the owner, bytes go out and come in", () => {
		const { ctx } = setup();
		const a = one(attribute(row({}), T, ctx));
		expect(a).toMatchObject({
			owner: "stack:immich",
			label: "immich",
			kind: "stack",
			direction: "out",
			peerIp: "140.82.121.4",
			port: 443,
			scope: "internet",
			bytesOut: 100,
			bytesIn: 1000,
			connections: 1,
			sourceIps: ["172.21.0.2"],
			localName: null,
		});
	});

	test("a container that is in no stack is its own owner", () => {
		const { ctx } = setup();
		expect(one(attribute(row({ src: "172.18.0.2" }), T, ctx))).toMatchObject({
			owner: "container:jellyfin",
			kind: "container",
		});
	});

	test("a published port (DNAT): the container is the responder, the LAN client is the peer, bytes come in", () => {
		const { ctx } = setup();
		const a = one(
			attribute(
				row({
					src: "192.168.1.9",
					dst: HOST,
					dport: 2283,
					rsrc: "172.21.0.2",
					rdst: "192.168.1.9",
					bytesOrig: 500,
					bytesReply: 9000,
				}),
				T,
				ctx,
			),
		);
		expect(a).toMatchObject({
			owner: "stack:immich",
			direction: "in",
			peerIp: "192.168.1.9",
			scope: "lan",
			bytesIn: 500,
			bytesOut: 9000,
			sourceIps: ["172.21.0.2"],
		});
	});

	test("two stacks talking: the initiator's outbound and the responder's inbound, each with the other as the peer's name", () => {
		const { ctx } = setup();
		const a = attribute(
			row({
				src: "172.18.0.2",
				dst: "172.21.0.2",
				rsrc: "172.21.0.2",
				rdst: "172.18.0.2",
				dport: 6379,
			}),
			T,
			ctx,
		);
		expect(a).toHaveLength(2);
		expect(a[0]).toMatchObject({
			owner: "container:jellyfin",
			direction: "out",
			scope: "container",
			localName: { name: "immich_server", source: "local" },
		});
		expect(a[1]).toMatchObject({
			owner: "stack:immich",
			direction: "in",
			scope: "container",
			localName: { name: "jellyfin", source: "local" },
		});
	});

	test("two containers of the same stack talking is nobody's news", () => {
		const { ctx } = setup();
		expect(
			attribute(
				row({
					src: "172.21.0.2",
					dst: "172.21.0.3",
					rsrc: "172.21.0.3",
					rdst: "172.21.0.2",
					dport: 6379,
				}),
				T,
				ctx,
			),
		).toEqual([]);
	});
});

describe("container addresses are reused over time", () => {
	test("a flow is the owner of the address at the time of the flow", () => {
		const { dir, ctx } = setup();
		// immich_redis (172.21.0.3) is removed; another stack's container gets the address
		dir.syncContainers(
			[
				container({ ip: "172.21.0.2" }),
				container({
					id: "c9",
					name: "other_app",
					stack: "other",
					project: "other",
					ip: "172.21.0.3",
					startedAt: T + 60_000,
				}),
			],
			T + 61_000,
		);
		const before = one(
			attribute(
				row({ src: "172.21.0.3", lastTs: T } as Partial<AggRow>),
				T,
				ctx,
			),
		);
		const after = one(attribute(row({ src: "172.21.0.3" }), T + 120_000, ctx));
		expect(before.owner).toBe("stack:immich");
		expect(after.owner).toBe("stack:other");
	});

	test("an address that nobody has any more is nobody's, once its container has been gone a few seconds", () => {
		const { dir, ctx } = setup();
		dir.syncContainers([container({ ip: "172.21.0.2" })], T + 1_000);
		expect(attribute(row({ src: "172.21.0.3" }), T + 60_000, ctx)).toEqual([]);
		// a flow that ended as the container went still belongs to it
		expect(one(attribute(row({ src: "172.21.0.3" }), T + 500, ctx)).owner).toBe(
			"stack:immich",
		);
	});

	test("a container recreated on the same address with another id is another owner from then on", () => {
		const { dir, ctx } = setup();
		dir.syncContainers(
			[
				container({
					id: "new",
					name: "jellyfin2",
					stack: null,
					project: null,
					ip: "172.21.0.2",
					startedAt: T + 100_000,
				}),
			],
			T + 101_000,
		);
		expect(one(attribute(row({}), T, ctx)).owner).toBe("stack:immich");
		expect(one(attribute(row({}), T + 200_000, ctx)).owner).toBe(
			"container:jellyfin2",
		);
	});

	test("a container that is not running is not an owner", () => {
		const dir = new OwnerDirectory();
		dir.syncContainers([container({ ip: "172.21.0.2", state: "exited" })], T);
		expect(dir.containerAt("172.21.0.2", T)).toBeNull();
	});
});

describe("machines", () => {
	test("a bridged VM: the address is tied to the machine by the MAC that ARP gave, upper or lower case", () => {
		const { ctx } = setup();
		const a = one(
			attribute(row({ src: "192.168.1.50", rdst: "192.168.1.50" }), T, ctx),
		);
		expect(a).toMatchObject({
			owner: "vm:11111111-1111-4111-8111-111111111111",
			label: "home-assistant",
			kind: "vm",
			direction: "out",
			scope: "internet",
		});
	});

	test("an IPv6 VM address from neighbour discovery", () => {
		const { ctx } = setup();
		const a = one(
			attribute(
				row({
					src: "fd00::50",
					dst: "2606:4700::1",
					rsrc: "2606:4700::1",
					rdst: "fd00::50",
				}),
				T,
				ctx,
			),
		);
		expect(a.owner).toBe("vm:11111111-1111-4111-8111-111111111111");
	});

	test("a machine whose address libvirt knows, before ARP has told", () => {
		const { ctx } = setup();
		expect(one(attribute(row({ src: "192.168.1.60" }), T, ctx)).label).toBe(
			"dev-host",
		);
	});

	test("a LAN device that is no machine and no container is nobody (the host only routes it)", () => {
		const { ctx } = setup();
		expect(
			attribute(
				row({ src: "192.168.1.77", rsrc: "8.8.8.8", dst: "8.8.8.8" }),
				T,
				ctx,
			),
		).toEqual([]);
	});

	test("an observation that is older than a day is not used", () => {
		const { ctx } = setup();
		expect(
			attribute(row({ src: "192.168.1.50" }), T + 25 * 3_600_000, ctx),
		).toEqual([]);
	});

	test("inbound to a VM: the LAN client is the peer", () => {
		const { ctx } = setup();
		const a = one(
			attribute(
				row({
					src: "192.168.1.9",
					dst: "192.168.1.50",
					dport: 8123,
					rsrc: "192.168.1.50",
					rdst: "192.168.1.9",
				}),
				T,
				ctx,
			),
		);
		expect(a).toMatchObject({
			owner: "vm:11111111-1111-4111-8111-111111111111",
			direction: "in",
			peerIp: "192.168.1.9",
			scope: "lan",
		});
	});
});

describe("the host's services, by connmark", () => {
	test("each mark names its unit", () => {
		const { ctx } = setup();
		for (const [name, id] of Object.entries(FLOW_MARKS)) {
			const a = one(
				attribute(row({ src: HOST, rdst: HOST, mark: id }), T, ctx),
			);
			expect(a.owner, name).toBe(`unit:${name}`);
			expect(a.direction).toBe("out");
		}
	});

	test("mark 0 and a mark we did not set are 'host (other)'; bits above the mask are ignored", () => {
		const { ctx } = setup();
		expect(
			one(attribute(row({ src: HOST, rdst: HOST, mark: 0 }), T, ctx)).owner,
		).toBe("host:other");
		expect(
			one(attribute(row({ src: HOST, rdst: HOST, mark: 0x99 }), T, ctx)).owner,
		).toBe("host:other");
		expect(
			one(
				attribute(row({ src: HOST, rdst: HOST, mark: 0x40000 | 0x22 }), T, ctx),
			).owner,
		).toBe("unit:tailscaled");
		expect(unitOfMark(0)).toMatchObject({
			owner: "host:other",
			label: "Host (other)",
			kind: "host",
		});
	});

	test("an inbound connection to a host service: the unit is the responder", () => {
		const { ctx } = setup();
		const a = one(
			attribute(
				row({
					src: "192.168.1.9",
					dst: HOST,
					dport: 443,
					rsrc: HOST,
					rdst: "192.168.1.50",
					mark: FLOW_MARKS.caddy,
					bytesOrig: 700,
					bytesReply: 7000,
				}),
				T,
				ctx,
			),
		);
		expect(a).toMatchObject({
			owner: "unit:caddy",
			direction: "in",
			scope: "lan",
			bytesIn: 700,
			bytesOut: 7000,
		});
	});

	test("a Tailscale peer is named exactly, and its scope is the tailnet", () => {
		const { ctx } = setup();
		const a = one(
			attribute(
				row({
					src: "100.101.102.103",
					dst: "100.64.0.9",
					dport: 443,
					rsrc: "100.64.0.9",
					rdst: "100.101.102.103",
					mark: FLOW_MARKS.caddy,
				}),
				T,
				ctx,
			),
		);
		expect(a).toMatchObject({
			owner: "unit:caddy",
			direction: "in",
			scope: "tailscale",
			localName: { name: "phone.example-tailnet.ts.net", source: "tailscale" },
		});
	});

	test("Caddy's flow to a container upstream: Caddy's outbound is named by the route, the container's inbound has Caddy as the peer", () => {
		const { ctx } = setup();
		const a = attribute(
			row({
				src: "172.30.0.1",
				dst: "172.30.1.4",
				dport: 8080,
				rsrc: "172.30.1.4",
				rdst: "172.30.0.1",
				mark: FLOW_MARKS.caddy,
				bytesOrig: 300,
				bytesReply: 3000,
			}),
			T,
			ctx,
		);
		expect(a).toHaveLength(2);
		expect(a[0]).toMatchObject({
			owner: "unit:caddy",
			direction: "out",
			scope: "container",
			localName: { name: "immich.example.com", source: "local" },
		});
		expect(a[1]).toMatchObject({
			owner: "stack:web",
			direction: "in",
			scope: "host",
			localName: { name: "Caddy (gateway)", source: "local" },
			bytesIn: 300,
			bytesOut: 3000,
		});
	});

	test("the hop from cloudflared to Caddy on loopback is the tunnel: cloudflared out, Caddy in, whatever the mark says", () => {
		const { ctx } = setup();
		for (const mark of [FLOW_MARKS.cloudflared, FLOW_MARKS.caddy, 0]) {
			const a = attribute(
				row({
					src: "127.0.0.1",
					dst: "127.0.0.1",
					dport: 8444,
					rsrc: "127.0.0.1",
					rdst: "127.0.0.1",
					mark,
				}),
				T,
				ctx,
			);
			expect(a).toHaveLength(2);
			expect(a[0]).toMatchObject({
				owner: "unit:cloudflared",
				direction: "out",
				scope: "tunnel",
				localName: { name: "Cloudflare tunnel" },
			});
			expect(a[1]).toMatchObject({
				owner: "unit:caddy",
				direction: "in",
				scope: "tunnel",
				localName: { name: "Cloudflare tunnel" },
			});
		}
	});

	test("another loopback flow between host services is one row for the unit, scope host", () => {
		const { ctx } = setup();
		const a = one(
			attribute(
				row({
					src: "127.0.0.1",
					dst: "127.0.0.1",
					dport: 9000,
					rsrc: "127.0.0.1",
					rdst: "127.0.0.1",
					mark: FLOW_MARKS.neo,
				}),
				T,
				ctx,
			),
		);
		expect(a).toMatchObject({ owner: "unit:neo", scope: "host" });
	});

	test("a container to a host service: the container's outbound (scope host) and the service's inbound", () => {
		const { ctx } = setup();
		const a = attribute(
			row({
				src: "172.21.0.2",
				dst: HOST,
				dport: 11434,
				rsrc: HOST,
				rdst: "172.21.0.2",
				mark: FLOW_MARKS.neo,
			}),
			T,
			ctx,
		);
		expect(a).toHaveLength(2);
		expect(a[0]).toMatchObject({
			owner: "stack:immich",
			direction: "out",
			scope: "host",
		});
		expect(a[1]).toMatchObject({
			owner: "unit:neo",
			direction: "in",
			peerIp: "172.21.0.2",
			scope: "container",
		});
	});
});

describe("the figures", () => {
	test("an outbound row's bytesOrig are what the owner sent; an inbound row's are what it received", () => {
		const { ctx } = setup();
		const out = one(attribute(row({ bytesOrig: 11, bytesReply: 22 }), T, ctx));
		expect([out.bytesOut, out.bytesIn]).toEqual([11, 22]);
		const inbound = one(
			attribute(
				row({
					src: "192.168.1.9",
					dst: HOST,
					rsrc: "172.21.0.2",
					rdst: "192.168.1.50",
					bytesOrig: 11,
					bytesReply: 22,
				}),
				T,
				ctx,
			),
		);
		expect([inbound.bytesIn, inbound.bytesOut]).toEqual([11, 22]);
	});
});
