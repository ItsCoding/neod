import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// The IPv4 helpers of install/lib.sh that stage 72 uses for the Docker address plan, run under bash.
const lib = join(import.meta.dirname, "..", "..", "install", "lib.sh");

function bash(script: string) {
	const r = spawnSync("bash", ["-c", `. '${lib}'; ${script}`], {
		encoding: "utf8",
	});
	return { status: r.status, out: r.stdout.trim() };
}

describe("cidr_valid", () => {
	test.each([
		"172.20.0.0/14",
		"172.30.0.0/16",
		"10.0.0.0/8",
		"192.168.50.0/24",
		"192.168.50.4/30",
	])("%s is valid", (cidr) => {
		expect(bash(`cidr_valid ${cidr}`).status).toBe(0);
	});
	test.each([
		"172.20.0.1/14",
		"172.30.0.0/7",
		"172.30.0.0/31",
		"256.0.0.0/16",
		"172.30.0/16",
		"172.30.0.0",
		"172.30.0.0/16x",
		"a.b.c.d/16",
		"",
	])("%j is refused", (cidr) => {
		expect(bash(`cidr_valid '${cidr}'`).status).not.toBe(0);
	});
});

describe("cidr_overlaps", () => {
	test("overlap and no overlap", () => {
		expect(bash("cidr_overlaps 172.20.0.0/14 172.23.5.0/24").status).toBe(0);
		expect(bash("cidr_overlaps 172.30.0.0/16 172.30.0.0/24").status).toBe(0);
		expect(bash("cidr_overlaps 172.29.0.0/16 172.30.0.0/16").status).not.toBe(
			0,
		);
		expect(bash("cidr_overlaps 100.64.0.0/10 172.30.0.0/16").status).not.toBe(
			0,
		);
		expect(bash("cidr_overlaps 100.64.0.0/10 100.100.0.0/16").status).toBe(0);
	});
});

describe("cidr_host", () => {
	test("the first host of a network is its gateway", () => {
		expect(bash("cidr_host 172.30.0.0/16 1").out).toBe("172.30.0.1");
		expect(bash("cidr_host 192.168.50.0/24 1").out).toBe("192.168.50.1");
		expect(bash("cidr_host 10.0.0.0/8 257").out).toBe("10.0.1.1");
	});
});

describe("version_ge", () => {
	test("dotted versions compare as numbers", () => {
		expect(bash("version_ge 28.5.1 28.0").status).toBe(0);
		expect(bash("version_ge 28.0 28.0").status).toBe(0);
		expect(bash("version_ge 27.9.9 28.0").status).not.toBe(0);
		expect(bash("version_ge 2.40.1 2.33").status).toBe(0);
		expect(bash("version_ge 2.9 2.33").status).not.toBe(0);
		expect(bash("version_ge 2.100.0 2.33").status).toBe(0);
	});
});
