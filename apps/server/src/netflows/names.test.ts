import { describe, expect, test, vi } from "vitest";
import { NameMap } from "./names.js";

const clock = () => {
	const c = { t: 1_000_000 };
	return { c, now: () => c.t };
};
const never = () => new Promise<string[]>(() => {});

describe("NameMap", () => {
	test("a DNS name wins over a TLS name, which wins over a reverse name, which wins over the bare address", async () => {
		const { now } = clock();
		const names = new NameMap({
			now,
			reverse: () => Promise.resolve(["rev.example.net."]),
		});
		expect(names.lookup("203.0.113.5", [], true)).toEqual({
			name: "203.0.113.5",
			source: "ip",
			verifiedForOwner: false,
		});
		await vi.waitFor(() =>
			expect(names.lookup("203.0.113.5", [], true).source).toBe("rdns"),
		);
		expect(names.lookup("203.0.113.5", [], true).name).toBe("rev.example.net");
		names.observe({
			ip: "203.0.113.5",
			name: "sni.example",
			source: "tls",
			ttlS: 300,
			queriedBy: "10.0.0.2",
		});
		expect(names.lookup("203.0.113.5", [], true)).toMatchObject({
			name: "sni.example",
			source: "tls",
		});
		names.observe({
			ip: "203.0.113.5",
			name: "dns.example",
			source: "dns",
			ttlS: 300,
			queriedBy: "10.0.0.2",
		});
		expect(names.lookup("203.0.113.5", [], true)).toMatchObject({
			name: "dns.example",
			source: "dns",
		});
	});

	test("a name is verified only for an owner that asked for it", () => {
		const { now } = clock();
		const names = new NameMap({ now, reverse: never });
		names.observe({
			ip: "1.2.3.4",
			name: "api.github.com",
			source: "dns",
			ttlS: 300,
			queriedBy: "172.21.0.2",
		});
		expect(names.lookup("1.2.3.4", ["172.21.0.2"])).toEqual({
			name: "api.github.com",
			source: "dns",
			verifiedForOwner: true,
		});
		expect(names.lookup("1.2.3.4", ["172.22.0.9"])).toEqual({
			name: "api.github.com",
			source: "dns",
			verifiedForOwner: false,
		});
		expect(names.lookup("1.2.3.4", [])).toMatchObject({
			verifiedForOwner: false,
		});
	});

	test("with two names for an address, the one the owner asked for is the owner's", () => {
		const { now } = clock();
		const names = new NameMap({ now, reverse: never });
		names.observe({
			ip: "1.2.3.4",
			name: "a.example",
			source: "dns",
			ttlS: 300,
			queriedBy: "172.21.0.2",
		});
		names.observe({
			ip: "1.2.3.4",
			name: "b.example",
			source: "dns",
			ttlS: 300,
			queriedBy: "172.22.0.2",
		});
		expect(names.lookup("1.2.3.4", ["172.21.0.2"])).toMatchObject({
			name: "a.example",
			verifiedForOwner: true,
		});
		expect(names.lookup("1.2.3.4", ["172.22.0.2"])).toMatchObject({
			name: "b.example",
			verifiedForOwner: true,
		});
		// nobody asked: the latest
		expect(names.lookup("1.2.3.4", ["172.23.0.2"])).toMatchObject({
			name: "b.example",
			verifiedForOwner: false,
		});
	});

	test("a name lives as long as the answer said, at least a minute and at most a day", () => {
		const { c, now } = clock();
		const names = new NameMap({ now, reverse: never });
		names.observe({
			ip: "1.2.3.4",
			name: "short.example",
			source: "dns",
			ttlS: 5,
			queriedBy: null,
		});
		names.observe({
			ip: "1.2.3.5",
			name: "long.example",
			source: "dns",
			ttlS: 10 * 86_400,
			queriedBy: null,
		});
		c.t += 59_000;
		expect(names.lookup("1.2.3.4", []).name).toBe("short.example");
		c.t += 2_000;
		expect(names.lookup("1.2.3.4", []).source).toBe("ip");
		c.t += 23 * 3_600_000;
		expect(names.lookup("1.2.3.5", []).name).toBe("long.example");
		c.t += 3_600_000;
		expect(names.lookup("1.2.3.5", []).source).toBe("ip");
	});

	test("a name that is seen again lives on", () => {
		const { c, now } = clock();
		const names = new NameMap({ now, reverse: never });
		names.observe({
			ip: "1.2.3.4",
			name: "a.example",
			source: "dns",
			ttlS: 60,
			queriedBy: null,
		});
		c.t += 50_000;
		names.observe({
			ip: "1.2.3.4",
			name: "a.example",
			source: "dns",
			ttlS: 60,
			queriedBy: null,
		});
		c.t += 50_000;
		expect(names.lookup("1.2.3.4", []).name).toBe("a.example");
	});

	test("an address keeps at most 8 names; the oldest goes", () => {
		const { c, now } = clock();
		const names = new NameMap({ now, reverse: never });
		for (let i = 0; i < 12; i++) {
			c.t += 1;
			names.observe({
				ip: "1.2.3.4",
				name: `n${i}.example`,
				source: "dns",
				ttlS: 300,
				queriedBy: `10.0.0.${i}`,
			});
		}
		expect(names.lookup("1.2.3.4", ["10.0.0.0"]).verifiedForOwner).toBe(false);
		expect(names.lookup("1.2.3.4", ["10.0.0.11"])).toMatchObject({
			name: "n11.example",
			verifiedForOwner: true,
		});
	});
});

describe("reverse names", () => {
	test("one lookup per address in a day, also when it found nothing for an hour", async () => {
		const { c, now } = clock();
		const reverse = vi.fn(() => Promise.resolve([] as string[]));
		const names = new NameMap({ now, reverse });
		names.lookup("8.8.4.4", [], true);
		names.lookup("8.8.4.4", [], true);
		await vi.waitFor(() => expect(reverse).toHaveBeenCalledTimes(1));
		await new Promise((r) => setTimeout(r, 5));
		names.lookup("8.8.4.4", [], true);
		expect(reverse).toHaveBeenCalledTimes(1);
		c.t += 3_600_001;
		names.lookup("8.8.4.4", [], true);
		await vi.waitFor(() => expect(reverse).toHaveBeenCalledTimes(2));
	});

	test("only outbound peers are looked up: a lookup without the flag (an inbound peer, a scanner) never leaves the host (I4)", async () => {
		const { now } = clock();
		const reverse = vi.fn(() => Promise.resolve(["rev.example.net."]));
		const names = new NameMap({ now, reverse });
		expect(names.lookup("203.0.113.77", [])).toMatchObject({ source: "ip" });
		expect(names.lookup("203.0.113.77", [], false)).toMatchObject({
			source: "ip",
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(reverse).not.toHaveBeenCalled();
		// asked for as an outbound peer, the answer is then known for any flow with that address
		names.lookup("203.0.113.77", [], true);
		await vi.waitFor(() => expect(reverse).toHaveBeenCalledTimes(1));
		await vi.waitFor(() =>
			expect(names.lookup("203.0.113.77", [], false).source).toBe("rdns"),
		);
	});

	test("the cache of reverse names is bounded: the least recently used goes first, and expired ones go before them (I4)", async () => {
		const { c, now } = clock();
		const reverse = vi.fn((ip: string) => Promise.resolve([`h-${ip}.example`]));
		const names = new NameMap({ now, reverse, rdnsMax: 100 });
		for (let i = 0; i < 1_000; i++) {
			names.lookup(`203.0.${(i >> 8) + 1}.${i & 255}`, [], true);
			if (i % 20 === 0) await new Promise((r) => setTimeout(r, 1));
		}
		await vi.waitFor(() => expect(names.reverseInFlight).toBe(0));
		expect(names.rdnsSize()).toBeLessThanOrEqual(100);
		// the newest is still there, an old one is not
		expect(names.lookup("203.0.4.231", [], false).source).toBe("rdns");
		expect(names.lookup("203.0.1.1", [], false).source).toBe("ip");
		// a day later everything has expired: the next answers make room
		c.t += 25 * 3_600_000;
		names.lookup("203.0.9.9", [], true);
		await vi.waitFor(() => expect(names.rdnsSize()).toBeLessThanOrEqual(100));
	});

	test("at most 20 at a time; the rest wait, and none is lost under the queue limit", async () => {
		const { now } = clock();
		const pending: (() => void)[] = [];
		const reverse = vi.fn(
			() =>
				new Promise<string[]>((resolve) =>
					pending.push(() => resolve(["x.example"])),
				),
		);
		const names = new NameMap({ now, reverse });
		for (let i = 0; i < 50; i++) names.lookup(`198.51.100.${i}`, [], true);
		expect(reverse).toHaveBeenCalledTimes(20);
		expect(names.reverseInFlight).toBe(20);
		for (const done of pending.splice(0)) done();
		await vi.waitFor(() => expect(reverse).toHaveBeenCalledTimes(40));
		for (const done of pending.splice(0)) done();
		await vi.waitFor(() => expect(reverse).toHaveBeenCalledTimes(50));
	});

	test("a queue over its limit drops the oldest and says so", () => {
		const { now } = clock();
		const names = new NameMap({ now, reverse: never });
		for (let i = 0; i < 400; i++)
			names.lookup(`198.51.${(i >> 8) + 100}.${i & 255}`, [], true);
		expect(names.rdnsDropped).toBeGreaterThan(0);
	});

	test("addresses that have no reverse name are not asked for: loopback, tailnet, link-local, multicast", () => {
		const { now } = clock();
		const reverse = vi.fn(never);
		const names = new NameMap({ now, reverse });
		for (const ip of [
			"127.0.0.1",
			"100.101.1.1",
			"169.254.1.1",
			"224.0.0.251",
			"fd7a:115c:a1e0::1",
		])
			names.lookup(ip, [], true);
		expect(reverse).not.toHaveBeenCalled();
		names.lookup("192.168.1.50", [], true);
		expect(reverse).toHaveBeenCalledTimes(1);
	});

	test("a reverse name that is not a hostname is not used; a failing or slow lookup is not an error", async () => {
		const { now } = clock();
		const names = new NameMap({
			now,
			reverse: (ip) =>
				ip === "8.8.8.8"
					? Promise.resolve(["bad name!"])
					: ip === "8.8.4.4"
						? Promise.reject(new Error("SERVFAIL"))
						: never(),
		});
		names.lookup("8.8.8.8", [], true);
		names.lookup("8.8.4.4", [], true);
		await new Promise((r) => setTimeout(r, 20));
		expect(names.lookup("8.8.8.8", [], true).source).toBe("ip");
		expect(names.lookup("8.8.4.4", [], true).source).toBe("ip");
	});
});
