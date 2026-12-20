import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	inCidr,
	LanSubnets,
	ProxyIpam,
	releaseAddressesOnDelete,
} from "./ipam.js";
import { inlineInput, opId, stackHarness, waitFor } from "./test-support.js";

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(() => db.$client.close());

describe("ProxyIpam", () => {
	test("ips are stable across calls and start at 172.30.1.1", () => {
		const ipam = new ProxyIpam(db, "172.30.0.0/16");
		expect(ipam.ipFor("aaaaaaaaaaaa", "web")).toBe("172.30.1.1");
		expect(ipam.ipFor("aaaaaaaaaaaa", "web")).toBe("172.30.1.1");
		expect(ipam.ipFor("aaaaaaaaaaaa", "db")).toBe("172.30.1.2");
		expect(ipam.ipFor("aaaaaaaaaaaa", "web")).toBe("172.30.1.1");
	});

	test("two stacks never share an ip, also across two instances (server and job)", () => {
		const a = new ProxyIpam(db, "172.30.0.0/16");
		const b = new ProxyIpam(db, "172.30.0.0/16");
		const got = [
			a.ipFor("aaaaaaaaaaaa", "web"),
			b.ipFor("bbbbbbbbbbbb", "web"),
			a.ipFor("cccccccccccc", "web"),
			b.ipFor("aaaaaaaaaaaa", "other"),
		];
		expect(new Set(got).size).toBe(4);
		expect(a.all()).toHaveLength(4);
	});

	test("the lowest free ip is reused after release", () => {
		const ipam = new ProxyIpam(db, "172.30.0.0/16");
		ipam.ipFor("aaaaaaaaaaaa", "web");
		ipam.ipFor("bbbbbbbbbbbb", "web");
		ipam.ipFor("cccccccccccc", "web");
		ipam.release("bbbbbbbbbbbb");
		expect(ipam.ipFor("dddddddddddd", "web")).toBe("172.30.1.2");
		ipam.release("aaaaaaaaaaaa", "web");
		expect(ipam.forStack("aaaaaaaaaaaa")).toEqual([]);
		expect(ipam.ipFor("eeeeeeeeeeee", "web")).toBe("172.30.1.1");
	});

	test("release of one service keeps the others of the stack", () => {
		const ipam = new ProxyIpam(db, "172.30.0.0/16");
		ipam.ipFor("aaaaaaaaaaaa", "web");
		ipam.ipFor("aaaaaaaaaaaa", "db");
		ipam.release("aaaaaaaaaaaa", "web");
		expect(ipam.forStack("aaaaaaaaaaaa")).toEqual([
			{ service: "db", ip: "172.30.1.2" },
		]);
	});

	test("skips .0 and .255 and moves on to the next /24", () => {
		const ipam = new ProxyIpam(db, "172.30.0.0/16");
		let last = "";
		for (let i = 0; i < 260; i++) last = ipam.ipFor("aaaaaaaaaaaa", `s${i}`);
		expect(last).toBe("172.30.2.6");
		const all = ipam.all().map((r) => r.ip);
		expect(all.some((ip) => ip.endsWith(".0") || ip.endsWith(".255"))).toBe(
			false,
		);
	});

	test("the subnet exhaustion is CONFLICT", () => {
		// 512 addresses is the smallest accepted subnet: the first /24 is not used, so one /24 is left.
		const ipam = new ProxyIpam(db, "172.30.0.0/23");
		let thrown: unknown;
		try {
			for (let i = 0; i < 400; i++) ipam.ipFor("aaaaaaaaaaaa", `s${i}`);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ code: "CONFLICT" });
		expect(String((thrown as Error).message)).toMatch(/full/);
	});

	test("a subnet that is too small or not a network is INVALID", () => {
		expect(() => new ProxyIpam(db, "172.30.0.0/28")).toThrow(/too small/);
		expect(() => new ProxyIpam(db, "nonsense")).toThrow();
	});
});

describe("ProxyIpam.assignExternal (a dev server on a network of its own)", () => {
	test("gives a service an address outside neo-proxy; the deploy and the route policy see it as its own", () => {
		const ipam = new ProxyIpam(db, "172.30.0.0/16");
		ipam.assignExternal("aaaaaaaaaaaa", "dev", "172.23.4.2");
		expect(ipam.isExternal("aaaaaaaaaaaa", "dev")).toBe(true);
		expect(ipam.isExternalAddress("aaaaaaaaaaaa", "172.23.4.2")).toBe(true);
		// another stack's address is not this stack's
		expect(ipam.isExternalAddress("bbbbbbbbbbbb", "172.23.4.2")).toBe(false);
		// a neo-proxy address is not external
		const proxied = ipam.ipFor("bbbbbbbbbbbb", "web");
		expect(ipam.isExternal("bbbbbbbbbbbb", "web")).toBe(false);
		expect(ipam.isExternalAddress(undefined, proxied)).toBe(false);
		// the same call again changes nothing; a new address replaces the old one
		ipam.assignExternal("aaaaaaaaaaaa", "dev", "172.23.4.2");
		ipam.assignExternal("aaaaaaaaaaaa", "dev", "172.23.5.2");
		expect(ipam.forStack("aaaaaaaaaaaa")).toEqual([
			{ service: "dev", ip: "172.23.5.2" },
		]);
	});

	test("refuses a public address, an address in the proxy subnet, a network address and one that another service has", () => {
		const ipam = new ProxyIpam(db, "172.30.0.0/16");
		for (const ip of [
			"8.8.8.8",
			"172.30.1.5",
			"172.23.4.0",
			"172.23.4.255",
			"nope",
		])
			expect(
				() => ipam.assignExternal("aaaaaaaaaaaa", "dev", ip),
				ip,
			).toThrow();
		ipam.assignExternal("aaaaaaaaaaaa", "dev", "172.23.4.2");
		expect(() =>
			ipam.assignExternal("bbbbbbbbbbbb", "dev", "172.23.4.2"),
		).toThrow(/another service/);
	});

	test("release gives the address back like any other", () => {
		const ipam = new ProxyIpam(db, "172.30.0.0/16");
		ipam.assignExternal("aaaaaaaaaaaa", "dev", "172.23.4.2");
		ipam.release("aaaaaaaaaaaa");
		expect(ipam.all()).toEqual([]);
	});
});

describe("LanSubnets", () => {
	test("one /24 per (stack, network), stable and distinct", () => {
		const lan = new LanSubnets(db, "172.29.0.0/16");
		expect(lan.subnetFor("aaaaaaaaaaaa", "default")).toBe("172.29.0.0/24");
		expect(lan.subnetFor("aaaaaaaaaaaa", "default")).toBe("172.29.0.0/24");
		expect(lan.subnetFor("aaaaaaaaaaaa", "back")).toBe("172.29.1.0/24");
		expect(lan.subnetFor("bbbbbbbbbbbb", "default")).toBe("172.29.2.0/24");
	});

	test("release frees the stack's subnets for reuse", () => {
		const lan = new LanSubnets(db, "172.29.0.0/16");
		lan.subnetFor("aaaaaaaaaaaa", "default");
		lan.subnetFor("bbbbbbbbbbbb", "default");
		lan.release("aaaaaaaaaaaa");
		expect(lan.forStack("aaaaaaaaaaaa")).toEqual([]);
		expect(lan.subnetFor("cccccccccccc", "default")).toBe("172.29.0.0/24");
	});

	test("the pool exhaustion is CONFLICT", () => {
		const lan = new LanSubnets(db, "172.29.0.0/22");
		for (let i = 0; i < 4; i++) lan.subnetFor("aaaaaaaaaaaa", `n${i}`);
		expect(() => lan.subnetFor("aaaaaaaaaaaa", "n4")).toThrow(/full/);
	});
});

describe("inCidr", () => {
	test("judges an address against a network", () => {
		expect(inCidr("172.30.1.5", "172.30.0.0/16")).toBe(true);
		expect(inCidr("172.31.0.1", "172.30.0.0/16")).toBe(false);
		expect(inCidr("10.0.0.1", "10.0.0.0/8")).toBe(true);
	});
});

describe("releaseAddressesOnDelete", () => {
	test("deleting a stack frees its proxy addresses and LAN subnets, and only its own", async () => {
		const h = stackHarness();
		try {
			const proxy = new ProxyIpam(h.db, "172.30.0.0/16");
			const lan = new LanSubnets(h.db, "172.29.0.0/16");
			releaseAddressesOnDelete(h.service, proxy, lan);
			await h.service.create(inlineInput("gone"));
			await h.service.create(inlineInput("kept"));
			const gone = h.service.store.byName("gone") as { id: string };
			const kept = h.service.store.byName("kept") as { id: string };
			for (const s of [gone, kept]) {
				proxy.ipFor(s.id, "web");
				lan.subnetFor(s.id, "default");
			}
			const { jobId } = await h.service.delete({
				name: "gone",
				confirm: "gone",
				removeVolumes: false,
				removeProjectDir: false,
				opId: opId(),
			});
			await h.jobs.ended(jobId);
			await waitFor(() => proxy.forStack(gone.id).length === 0, "release");
			expect(lan.forStack(gone.id)).toEqual([]);
			expect(proxy.forStack(kept.id)).toHaveLength(1);
			expect(lan.forStack(kept.id)).toHaveLength(1);
		} finally {
			await h.close();
		}
	});
});
