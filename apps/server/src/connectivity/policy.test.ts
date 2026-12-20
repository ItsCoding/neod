import { NeoError, TargetInput } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	checkProbeAddress,
	checkTargetForSave,
	type ProbeNetContext,
	resolveProbeHost,
	urlHost,
} from "./policy.js";

const ctx: ProbeNetContext = {
	ownAddresses: () => ["192.168.1.5", "172.17.0.1"],
	attached: () => [
		{ cidr: "192.168.1.0/24", kind: "lan", name: "br0" },
		{ cidr: "172.17.0.0/16", kind: "docker", name: "docker0" },
		{ cidr: "192.168.122.0/24", kind: "libvirt", name: "virbr0" },
	],
};

describe("checkProbeAddress", () => {
	test.each([
		["1.1.1.1"],
		["8.8.8.8"],
		["192.168.1.1"],
		["10.20.0.7"],
		["100.64.0.9"],
	])("lets a probe dial %s", (ip) => {
		expect(() => checkProbeAddress(ip, ctx)).not.toThrow();
	});

	test.each([
		["169.254.169.254", /metadata/],
		["169.254.170.2", /metadata/],
		["100.100.100.200", /metadata/],
		["168.63.129.16", /metadata/],
		["127.0.0.1", /loopback/],
		["127.8.9.10", /loopback/],
		["0.0.0.0", /cannot be reached/],
		["169.254.1.1", /link-local/],
		["224.0.0.1", /multicast/],
		["255.255.255.255", /multicast or reserved/],
		["192.168.1.5", /this host/],
		["172.17.4.4", /Docker/],
		["192.168.122.9", /virtual machine/],
		["not-an-ip", /IPv4/],
		["1.2.3", /IPv4/],
		["01.2.3.4", /IPv4/],
	])("refuses %s", (ip, why) => {
		expect(() => checkProbeAddress(ip, ctx)).toThrow(why);
		try {
			checkProbeAddress(ip, ctx);
		} catch (error) {
			expect(error).toBeInstanceOf(NeoError);
			expect((error as NeoError).code).toBe("INVALID");
		}
	});
});

describe("resolveProbeHost", () => {
	test("a literal is checked and returned as it is", async () => {
		expect(await resolveProbeHost("1.1.1.1", ctx)).toEqual(["1.1.1.1"]);
		await expect(resolveProbeHost("127.0.0.1", ctx)).rejects.toThrow(
			/loopback/,
		);
	});

	test("a name is resolved and every answer is checked", async () => {
		const resolve4 = async () => ["9.9.9.9", "1.1.1.1"];
		expect(await resolveProbeHost("example.com", ctx, { resolve4 })).toEqual([
			"1.1.1.1",
			"9.9.9.9",
		]);
	});

	test("a name with one forbidden answer among good ones is refused as a whole", async () => {
		const resolve4 = async () => ["9.9.9.9", "169.254.169.254"];
		await expect(
			resolveProbeHost("rebind.example", ctx, { resolve4 }),
		).rejects.toThrow(/metadata/);
	});

	test.each(["localhost", "a.localhost", "localhost.localdomain"])(
		"%s means this host and is refused without asking a resolver",
		async (name) => {
			const resolve4 = async () => {
				throw new Error("must not be asked");
			};
			await expect(resolveProbeHost(name, ctx, { resolve4 })).rejects.toThrow(
				/this host/,
			);
		},
	);

	test("a name that does not resolve is UNAVAILABLE, not INVALID", async () => {
		const resolve4 = async () => {
			throw new Error("ENOTFOUND");
		};
		await expect(
			resolveProbeHost("nope.example", ctx, { resolve4 }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(
			resolveProbeHost("empty.example", ctx, { resolve4: async () => [] }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

describe("urlHost", () => {
	test("reads the dialled host after WHATWG normalisation", () => {
		expect(urlHost("https://EXAMPLE.com/x")).toBe("example.com");
		expect(urlHost("https://2130706433/")).toBe("127.0.0.1");
		expect(urlHost("https://0x7f.1/")).toBe("127.0.0.1");
		expect(urlHost("nonsense")).toBeNull();
	});
});

describe("checkTargetForSave", () => {
	const parse = (input: object) =>
		TargetInput.parse({ name: "t", group: "network", ...input });

	test("refuses a loopback literal and the metadata address at once", async () => {
		await expect(
			checkTargetForSave(parse({ kind: "icmp", host: "127.0.0.1" }), ctx),
		).rejects.toThrow(/loopback/);
		await expect(
			checkTargetForSave(
				parse({ kind: "https", url: "https://169.254.169.254/latest" }),
				ctx,
			),
		).rejects.toThrow(/metadata/);
	});

	test("refuses an https URL whose numeric host is loopback in disguise", async () => {
		await expect(
			checkTargetForSave(
				parse({ kind: "https", url: "https://2130706433/" }),
				ctx,
			),
		).rejects.toThrow(/loopback/);
	});

	test("refuses a name that resolves to a forbidden address, accepts one that does not resolve", async () => {
		await expect(
			checkTargetForSave(parse({ kind: "icmp", host: "inner.example" }), ctx, {
				resolve4: async () => ["172.17.9.9"],
			}),
		).rejects.toThrow(/Docker/);
		await expect(
			checkTargetForSave(parse({ kind: "icmp", host: "later.example" }), ctx, {
				resolve4: async () => {
					throw new Error("ENOTFOUND");
				},
			}),
		).resolves.toBeUndefined();
	});

	test("a dns target without a resolver address and a builtin have nothing to check", async () => {
		await expect(
			checkTargetForSave(parse({ kind: "dns", query: "example.com" }), ctx),
		).resolves.toBeUndefined();
		await expect(
			checkTargetForSave(
				parse({ kind: "builtin", builtin: "nas", group: "service" }),
				ctx,
			),
		).resolves.toBeUndefined();
	});
});
