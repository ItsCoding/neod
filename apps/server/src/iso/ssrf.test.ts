import { describe, expect, test } from "vitest";
import { isSafeAddress, safeLookup } from "./ssrf.js";

const OWN = ["192.168.1.5", "fd00::5", "203.0.113.9"];
const safe = (ip: string, allowLan = false) => isSafeAddress(ip, allowLan, OWN);

describe("isSafeAddress", () => {
	test.each([
		"127.0.0.1",
		"127.255.255.254",
		"0.0.0.0",
		"0.1.2.3",
		"169.254.169.254",
		"169.254.0.1",
		"224.0.0.1",
		"239.255.255.250",
		"255.255.255.255",
		"240.0.0.1",
		"::",
		"::1",
		"fe80::1",
		"febf::1",
		"ff02::1",
		"fec0::1",
		// IPv4-mapped, IPv4-compatible, NAT64 and 6to4 forms of the same addresses
		"::ffff:127.0.0.1",
		"::ffff:7f00:1",
		"::ffff:169.254.169.254",
		"::ffff:a9fe:a9fe",
		"::ffff:0.0.0.0",
		"0:0:0:0:0:ffff:127.0.0.1",
		"::127.0.0.1",
		"64:ff9b::7f00:1",
		"64:ff9b::169.254.169.254",
		"2002:7f00:1::",
		"2002:a9fe:a9fe::1",
		// the host's own addresses are never allowed, with or without allowLan
		"192.168.1.5",
		"203.0.113.9",
		"fd00::5",
		"::ffff:192.168.1.5",
		// not an address at all
		"example.com",
		"",
		"1.2.3",
		"256.1.1.1",
		"1.2.3.4.5",
		"fe80::1%eth0",
		"127.0.0.1 ",
	])("%s is refused, also with allowLan", (ip) => {
		expect(safe(ip, false)).toBe(false);
		expect(safe(ip, true)).toBe(false);
	});

	test.each([
		"10.0.0.1",
		"10.255.255.255",
		"172.16.0.1",
		"172.31.255.255",
		"192.168.1.10",
		"100.64.0.1",
		"100.127.255.255",
		"fc00::1",
		"fd12:3456::1",
		"::ffff:10.0.0.1",
		"::ffff:192.168.1.10",
	])("%s is a LAN address: refused by default, allowed with allowLan", (ip) => {
		expect(safe(ip, false)).toBe(false);
		expect(safe(ip, true)).toBe(true);
	});

	test.each([
		"1.1.1.1",
		"8.8.8.8",
		"93.184.216.34",
		"172.15.255.255",
		"172.32.0.1",
		"100.63.255.255",
		"100.128.0.1",
		"2606:4700:4700::1111",
		"2001:4860:4860::8888",
		"::ffff:8.8.8.8",
	])("%s is public and allowed", (ip) => {
		expect(safe(ip, false)).toBe(true);
		expect(safe(ip, true)).toBe(true);
	});

	test("allowLan permits 192.168.1.10 but never 127.0.0.1 or 169.254.169.254", () => {
		expect(isSafeAddress("192.168.1.10", true, [])).toBe(true);
		expect(isSafeAddress("127.0.0.1", true, [])).toBe(false);
		expect(isSafeAddress("169.254.169.254", true, [])).toBe(false);
	});
});

describe("safeLookup", () => {
	type Answer = { address: string; family: number };
	const resolver =
		(answers: Answer[] | Error) =>
		(
			_host: string,
			_options: unknown,
			cb: (e: Error | null, a?: Answer[]) => void,
		) =>
			answers instanceof Error ? cb(answers) : cb(null, answers);

	const call = (
		lookup: ReturnType<typeof safeLookup>,
		options: { all?: boolean; family?: number } = {},
	) =>
		new Promise<{ error: Error | null; address?: unknown }>((done) =>
			lookup("host.example", options, (error, address) =>
				done({ error, address }),
			),
		);

	test("a public answer passes (single and all)", async () => {
		const lookup = safeLookup(false, {
			resolve: resolver([{ address: "93.184.216.34", family: 4 }]),
			own: [],
		});
		expect(await call(lookup)).toEqual({
			error: null,
			address: "93.184.216.34",
		});
		expect((await call(lookup, { all: true })).address).toEqual([
			{ address: "93.184.216.34", family: 4 },
		]);
	});

	test("an answer in a private range is refused at connect time", async () => {
		const lookup = safeLookup(false, {
			resolve: resolver([{ address: "10.0.0.7", family: 4 }]),
			own: [],
		});
		const result = await call(lookup);
		expect(result.error?.message).toMatch(/not allowed/);
		expect(result.address).toBeUndefined();
	});

	test("a rebinding answer is judged every time it is asked", async () => {
		let n = 0;
		const lookup = safeLookup(false, {
			resolve: (_h, _o, cb) =>
				cb(
					null,
					n++ === 0
						? [{ address: "93.184.216.34", family: 4 }]
						: [{ address: "127.0.0.1", family: 4 }],
				),
			own: [],
		});
		expect((await call(lookup)).error).toBeNull();
		expect((await call(lookup)).error?.message).toMatch(/not allowed/);
	});

	test("one unsafe address among several refuses the host", async () => {
		const lookup = safeLookup(false, {
			resolve: resolver([
				{ address: "93.184.216.34", family: 4 },
				{ address: "169.254.169.254", family: 4 },
			]),
			own: [],
		});
		expect((await call(lookup, { all: true })).error?.message).toMatch(
			/not allowed/,
		);
	});

	test("allowLan lets a LAN answer through but never loopback", async () => {
		const lan = safeLookup(true, {
			resolve: resolver([{ address: "192.168.1.10", family: 4 }]),
			own: [],
		});
		expect((await call(lan)).error).toBeNull();
		const loop = safeLookup(true, {
			resolve: resolver([{ address: "127.0.0.1", family: 4 }]),
			own: [],
		});
		expect((await call(loop)).error?.message).toMatch(/not allowed/);
	});

	test("a failed lookup or an empty answer is an error", async () => {
		expect(
			(
				await call(
					safeLookup(false, { resolve: resolver(new Error("ENOTFOUND")) }),
				)
			).error?.message,
		).toMatch(/ENOTFOUND/);
		expect(
			(await call(safeLookup(false, { resolve: resolver([]), own: [] }))).error,
		).not.toBeNull();
	});
});
