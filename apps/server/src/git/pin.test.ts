import { parseGitUrl } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { resolvePinned } from "./pin.js";

const url = (raw: string) => parseGitUrl(raw);
const resolver = (...answers: string[]) => ({
	resolve: async () => answers,
	own: ["192.168.1.50"],
});

describe("resolvePinned", () => {
	test("a public name is pinned to its address and the port of the scheme", async () => {
		const pin = await resolvePinned(
			url("https://github.com/me/r"),
			{ allowLan: false },
			resolver("140.82.121.3"),
		);
		expect(pin).toEqual({ ip: "140.82.121.3", port: 443 });
		const ssh = await resolvePinned(
			url("git@github.com:me/r.git"),
			{ allowLan: false },
			resolver("140.82.121.3"),
		);
		expect(ssh.port).toBe(22);
		const odd = await resolvePinned(
			url("ssh://git@git.example.com:2222/r"),
			{ allowLan: false },
			resolver("203.0.113.9"),
		);
		expect(odd).toEqual({ ip: "203.0.113.9", port: 2222 });
	});

	test("loopback, link-local and the host's own address are refused, also with allowLan", async () => {
		for (const ip of [
			"127.0.0.1",
			"169.254.169.254",
			"192.168.1.50",
			"0.0.0.0",
			"::1",
		])
			await expect(
				resolvePinned(
					url("https://git.example.com/r"),
					{ allowLan: true },
					resolver(ip),
				),
			).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a private address needs allowLan and says so", async () => {
		await expect(
			resolvePinned(
				url("ssh://git@nas.lan/r"),
				{ allowLan: false },
				resolver("192.168.1.9"),
			),
		).rejects.toThrow(/private or local/);
		await expect(
			resolvePinned(
				url("ssh://git@nas.lan/r"),
				{ allowLan: true },
				resolver("192.168.1.9"),
			),
		).resolves.toEqual({ ip: "192.168.1.9", port: 22 });
	});

	test("one unsafe answer of several refuses the host (DNS rebinding set-up)", async () => {
		await expect(
			resolvePinned(
				url("https://git.example.com/r"),
				{ allowLan: false },
				resolver("203.0.113.9", "127.0.0.1"),
			),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("an address literal is judged without a lookup", async () => {
		let asked = false;
		const deps = {
			resolve: async () => {
				asked = true;
				return [];
			},
			own: [],
		};
		await expect(
			resolvePinned(url("https://10.1.2.3/r"), { allowLan: false }, deps),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			resolvePinned(url("https://10.1.2.3/r"), { allowLan: true }, deps),
		).resolves.toEqual({ ip: "10.1.2.3", port: 443 });
		expect(asked).toBe(false);
	});

	test("a name that does not resolve is UNAVAILABLE", async () => {
		await expect(
			resolvePinned(
				url("https://nope.example/r"),
				{ allowLan: false },
				{
					resolve: async () => {
						throw new Error("ENOTFOUND");
					},
				},
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});
