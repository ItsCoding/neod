import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { renderDnsmasqConf, renderLockedDnsmasqConf } from "./render.js";

const golden = (name: string) =>
	readFileSync(new URL(`./__golden__/${name}`, import.meta.url), "utf8");

const ts = {
	mode: "tailscale",
	listen: "100.64.0.7",
	zone: "lab.example.test",
	answer: "100.64.0.7",
} as const;

describe("renderDnsmasqConf", () => {
	test("the Tailscale instance matches its golden file", () => {
		expect(renderDnsmasqConf(ts)).toBe(golden("ts.conf"));
	});

	test("the LAN instance matches its golden file", () => {
		expect(
			renderDnsmasqConf({
				mode: "lan",
				listen: "192.168.1.5",
				zone: "lab.example.test",
				answer: "192.168.1.5",
				upstreams: ["1.1.1.1", "2606:4700:4700::1111"],
			}),
		).toBe(golden("lan.conf"));
	});

	test("no server= line in Tailscale mode, and an upstream there is refused", () => {
		expect(renderDnsmasqConf(ts)).not.toMatch(/^server=/m);
		expect(renderDnsmasqConf(ts)).toContain("no-resolv");
		expect(() =>
			renderDnsmasqConf({ ...ts, upstreams: ["1.1.1.1"] }),
		).toThrow();
	});

	test("the instance binds one address and never loopback", () => {
		const conf = renderDnsmasqConf(ts);
		expect(conf).toContain("listen-address=100.64.0.7\n");
		expect(conf).toContain("bind-dynamic\n");
		expect(conf).toContain("except-interface=lo\n");
		expect(conf).not.toMatch(/^interface=/m);
	});

	test.each([
		"lab.example.test\naddress=/evil.example/1.2.3.4",
		"lab.example.test#",
		"lab.example.test,evil.example",
		"lab.example.test/evil",
		"lab.example.test ",
		"Lab.example.test",
		"example",
		"{env.HOME}.example.test",
		"",
	])("a hostile zone (%j) cannot add a line", (zone) => {
		expect(() => renderDnsmasqConf({ ...ts, zone })).toThrow();
	});

	test.each([
		"100.64.0.7\nport=5353",
		"100.64.0.7#x",
		"100.64.0.7,1.1.1.1",
		"::1",
		"0.0.0.0/0",
		"100.064.0.7",
		"example.com",
		"",
	])("a hostile address (%j) is refused as listen and as answer", (value) => {
		expect(() => renderDnsmasqConf({ ...ts, listen: value })).toThrow();
		expect(() => renderDnsmasqConf({ ...ts, answer: value })).toThrow();
	});

	test.each([
		[[]],
		[["1.1.1.1", "1.0.0.1", "8.8.8.8", "8.8.4.4", "9.9.9.9"]],
		[["1.1.1.1\nport=1"]],
		[["1.1.1.1,8.8.8.8"]],
		[["dns.example.com"]],
		[["1.1.1.1/example.com"]],
		// loops and addresses that are never a resolver for the LAN
		[["192.168.1.5"]],
		[["127.0.0.53"]],
		[["0.0.0.0"]],
		[["::1"]],
		[["fe80::1"]],
		[["fe80::1%eth0"]],
		[["169.254.1.1"]],
		[["224.0.0.251"]],
		[["1.1.1.1", "1.1.1.1"]],
		[["1.1.1.1 "]],
		[["-1.1.1.1"]],
	])("LAN upstreams %j are refused", (upstreams) => {
		expect(() =>
			renderDnsmasqConf({
				mode: "lan",
				listen: "192.168.1.5",
				zone: "lab.example.test",
				answer: "192.168.1.5",
				upstreams,
			}),
		).toThrow();
	});

	test("every line is one key or key=value, nothing else", () => {
		for (const line of renderDnsmasqConf(ts).trimEnd().split("\n"))
			expect(line).toMatch(/^(#.*|[a-z-]+(=[A-Za-z0-9=/:.,_-]+)?)$/);
	});
});

describe("renderLockedDnsmasqConf (the panel's name while the state volume is closed; review I5)", () => {
	const lan = {
		mode: "lan",
		listen: "192.168.1.5",
		zone: "lab.example.test",
		answer: "192.168.1.5",
		upstreams: ["1.1.1.1", "2606:4700:4700::1111"] as string[],
	} as const;

	test("the Tailscale and the LAN instance match their golden files", () => {
		expect(renderLockedDnsmasqConf(ts)).toBe(golden("locked-ts.conf"));
		expect(renderLockedDnsmasqConf(lan)).toBe(golden("locked-lan.conf"));
	});

	test("it answers exactly the panel's name: one host-record, no address=/zone/, and a local= for that one name only (review m6)", () => {
		for (const conf of [
			renderLockedDnsmasqConf(ts),
			renderLockedDnsmasqConf(lan),
		]) {
			expect(conf.match(/^host-record=/gm)).toHaveLength(1);
			expect(conf).toContain("host-record=neo.lab.example.test,");
			expect(conf).not.toMatch(/^address=/m);
			// local= keeps AAAA/HTTPS/MX queries for the panel's name here (NODATA), where an upstream HTTPS record with ECH would break
			// the page's TLS; it is for that name, not for the zone: every other name of the zone still goes where the real one sends it
			expect(conf.match(/^local=/gm)).toHaveLength(1);
			expect(conf).toContain("\nlocal=/neo.lab.example.test/\n");
			expect(conf).not.toMatch(
				/^(cname|ptr-record|srv-host|txt-record|mx-host)=/m,
			);
			// nothing about stacks, VMs or shares: the only name in the file is the panel's
			expect([
				...new Set(conf.match(/[a-z0-9-]+\.lab\.example\.test/g)),
			]).toEqual(["neo.lab.example.test"]);
		}
	});

	test("it forwards the rest where the real instance does: the same server= lines, rebind protection and loop detection", () => {
		const real = renderDnsmasqConf(lan);
		const locked = renderLockedDnsmasqConf(lan);
		for (const line of real
			.split("\n")
			.filter((l) =>
				/^(server|stop-dns-rebind|rebind-domain-ok|dns-loop-detect|domain-needed|bogus-priv|no-resolv|listen-address|bind-dynamic|port|user|group)/.test(
					l,
				),
			))
			expect(locked.split("\n"), line).toContain(line);
		// the Tailscale one has no upstream, like the real one
		expect(renderLockedDnsmasqConf(ts)).not.toMatch(/^server=/m);
		expect(() =>
			renderLockedDnsmasqConf({ ...ts, upstreams: ["1.1.1.1"] }),
		).toThrow();
	});

	test("it binds the one address, never loopback; bad values are refused as in the real renderer", () => {
		expect(renderLockedDnsmasqConf(lan)).toContain(
			"listen-address=192.168.1.5\n",
		);
		expect(renderLockedDnsmasqConf(lan)).toContain("except-interface=lo\n");
		expect(() =>
			renderLockedDnsmasqConf({
				...lan,
				zone: "lab.example.test\naddress=/x/1.2.3.4",
			}),
		).toThrow();
		expect(() => renderLockedDnsmasqConf({ ...lan, upstreams: [] })).toThrow();
		expect(() =>
			renderLockedDnsmasqConf({ ...lan, upstreams: ["127.0.0.1"] }),
		).toThrow();
		expect(() => renderLockedDnsmasqConf({ ...lan, listen: "nope" })).toThrow();
	});
});
