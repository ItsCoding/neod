import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { ProxyIpam } from "../stacks/ipam.js";
import { ownerOf, stackUpstreamPolicy } from "./routes.js";

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(() => db.$client.close());

const upstream = (host: string) => ({
	host,
	port: 5173,
	scheme: "http" as const,
	tlsInsecure: false,
});

describe("the upstream policy of a stack's route", () => {
	test("accepts the address neod gave to the stack on neo-proxy, and refuses another stack's", () => {
		const ipam = new ProxyIpam(db, "172.30.0.0/16");
		const policy = stackUpstreamPolicy(ipam, "172.30.0.0/16");
		const mine = ipam.ipFor("aaaaaaaaaaaa", "web");
		expect(() =>
			policy(upstream(mine), ownerOf("aaaaaaaaaaaa", "s1")),
		).not.toThrow();
		expect(() => policy(upstream(mine), ownerOf("bbbbbbbbbbbb", "s1"))).toThrow(
			/not given to a service of this stack/,
		);
	});

	test("accepts the address of a dev server on a network of its own only for the stack it was given to", () => {
		const ipam = new ProxyIpam(db, "172.30.0.0/16");
		const policy = stackUpstreamPolicy(ipam, "172.30.0.0/16");
		ipam.assignExternal("aaaaaaaaaaaa", "dev", "172.23.4.2");
		expect(() =>
			policy(upstream("172.23.4.2"), ownerOf("aaaaaaaaaaaa", "s1")),
		).not.toThrow();
		expect(() =>
			policy(upstream("172.23.4.2"), ownerOf("bbbbbbbbbbbb", "s1")),
		).toThrow();
	});

	test("an address nobody was given, on the LAN or in a Docker network, is refused", () => {
		const ipam = new ProxyIpam(db, "172.30.0.0/16");
		const policy = stackUpstreamPolicy(ipam, "172.30.0.0/16");
		for (const host of ["172.23.4.9", "192.168.1.10", "127.0.0.1", "10.0.0.1"])
			expect(
				() => policy(upstream(host), ownerOf("aaaaaaaaaaaa", "s1")),
				host,
			).toThrow(/must point at its address on neo-proxy/);
	});
});
