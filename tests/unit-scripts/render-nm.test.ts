import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The pure parts of the NetworkManager bridge path (2c.9): the renderer that prints the nmcli lines and the checker that
// refuses a profile whose settings br0 would not carry over. Neither touches the host; the real NetworkManager cases are
// in tests/integration-real/network.test.ts.

const root = fileURLToPath(new URL("../..", import.meta.url));
const render = join(root, "install/net/render-nm.sh");
const check = join(root, "install/net/check-nm-profile.sh");
const fixtures = join(root, "tests/integration-real/fixtures/net");
const fixture = (name: string) => readFileSync(join(fixtures, name), "utf8");

const NIC = "neo-test0";
const MAC = "52:54:00:aa:bb:cc";
const UUID = "0f6d1c0e-5a3c-4c0e-9b52-8f1d2a3b4c5d";

function bash(script: string, args: string[], input = "") {
	const r = spawnSync("bash", [script, ...args], {
		encoding: "utf8",
		input,
		timeout: 20_000,
	});
	return { status: r.status, out: r.stdout, err: r.stderr };
}

describe("render-nm.sh", () => {
	it("dhcp: br0 takes its port up by itself and the port is brought up explicitly", () => {
		const r = bash(render, [NIC, MAC, "auto"]);
		expect(r.status, r.err).toBe(0);
		expect(r.out).toBe(fixture("nm-dhcp.expected"));
		expect(r.out).toContain("connection.autoconnect-slaves yes");
		const lines = r.out.trim().split("\n");
		expect(lines.at(-2)).toBe("connection up br0");
		expect(lines.at(-1)).toBe("connection up br0-port");
	});

	it("static: the address, gateway and dns of the old profile go to br0", () => {
		const r = bash(render, [
			NIC,
			MAC,
			"manual",
			"192.0.2.10/24",
			"192.0.2.1",
			"192.0.2.1,192.0.2.2",
		]);
		expect(r.status, r.err).toBe(0);
		expect(r.out).toBe(fixture("nm-static.expected"));
	});

	it("hostile arguments are refused before anything is printed", () => {
		for (const args of [
			["a b", MAC, "auto"],
			["-x; rm", MAC, "auto"],
			["x".repeat(16), MAC, "auto"],
			["../x", MAC, "auto"],
			[NIC, "01:00:5e:00:00:01x", "auto"],
			[NIC, MAC, "manual", "1.2.3.4/24; reboot"],
			[NIC, MAC, "manual", "1.2.3.4/24", "1.2.3.1 evil"],
			[NIC, MAC, "manual", "1.2.3.4/24", "1.2.3.1", "1.1.1.1,$(id)"],
			[NIC, MAC, "dhcp"],
		]) {
			const r = bash(render, args);
			expect(r.status, args.join(" ")).toBe(2);
			expect(r.out, args.join(" ")).toBe("");
		}
	});
});

describe("check-nm-profile.sh", () => {
	it("a profile with one address, no extra routes and no search list can move", () => {
		const r = bash(check, [UUID], fixture("nm-profile-ok.txt"));
		expect(r.status, r.out + r.err).toBe(0);
		expect(r.out).toBe("");
	});

	it("more than one address, extra routes, a search list and static IPv6 are refused with the exact commands, nothing silently dropped", () => {
		const r = bash(check, [UUID], fixture("nm-profile-complex.txt"));
		expect(r.status).toBe(3);
		expect(r.out.trim().split("\n")).toEqual([
			"the profile has 3 IPv4 addresses (192.0.2.10/24 192.0.2.11/24 198.51.100.7/24) and br0 would keep only the first; remove the others first:",
			`  nmcli connection modify uuid ${UUID} -ipv4.addresses 192.0.2.11/24`,
			`  nmcli connection modify uuid ${UUID} -ipv4.addresses 198.51.100.7/24`,
			"the profile has extra IPv4 routes ({ ip = 10.9.0.0/16, nh = 192.0.2.254, mt = 100 }) that br0 would not get; remove them first:",
			`  nmcli connection modify uuid ${UUID} ipv4.routes ""`,
			"the profile has a DNS search list (lab.example) that br0 would not get; remove it first:",
			`  nmcli connection modify uuid ${UUID} ipv4.dns-search ""`,
			"the profile has static IPv6 settings that br0 would not get; remove them first:",
			`  nmcli connection modify uuid ${UUID} ipv6.method ignore ipv6.addresses ""`,
			"or run the installer with --skip-bridge and make br0 yourself",
		]);
	});

	it("each problem is reported alone, and the `--` of an unset value counts as empty", () => {
		const base = fixture("nm-profile-ok.txt");
		const only = (key: string, value: string) =>
			bash(
				check,
				[UUID],
				base.replace(
					new RegExp(`^${key.replace(".", "\\.")}:.*$`, "m"),
					`${key}:${value}`,
				),
			);
		expect(only("ipv4.routes", "--").status).toBe(0);
		expect(only("ipv4.dns-search", "--").status).toBe(0);
		expect(only("ipv4.addresses", "192.0.2.10/24,192.0.2.11/24").out).toContain(
			`-ipv4.addresses 192.0.2.11/24`,
		);
		expect(only("ipv4.dns-search", "a.example").status).toBe(3);
		expect(only("ipv6.method", "manual").status).toBe(3);
		// dhcp and ignore are fine
		expect(only("ipv6.method", "ignore").status).toBe(0);
	});

	it("a hostile uuid or an address that is not plain IPv4 never ends up in a command", () => {
		for (const bad of [
			"",
			"x",
			"0f6d1c0e-5a3c-4c0e-9b52-8f1d2a3b4c5d; reboot",
			"$(id)",
		]) {
			const r = bash(check, [bad], fixture("nm-profile-ok.txt"));
			expect(r.status, bad).toBe(2);
			expect(r.out).toBe("");
		}
		const odd = fixture("nm-profile-ok.txt").replace(
			/^ipv4\.addresses:.*$/m,
			"ipv4.addresses:192.0.2.10/24, 1.2.3.4/24;reboot",
		);
		const r = bash(check, [UUID], odd);
		expect(r.status).toBe(3);
		expect(r.out).not.toContain(
			"nmcli connection modify uuid " +
				UUID +
				" -ipv4.addresses 1.2.3.4/24;reboot",
		);
		expect(r.out).toContain("simplify it by hand");
	});
});
