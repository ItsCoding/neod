import { MOCK_APT_CHECK_LOG } from "@neo/host";
import { describe, expect, test } from "vitest";
import {
	cutText,
	isSecurityOrigin,
	parseCheckLog,
	parseSimulate,
	summaryOfCheck,
} from "./parse.js";

test("cutText keeps the limit and does not take a surrogate pair apart", () => {
	expect(cutText("abcd", 4)).toBe("abcd");
	expect(cutText("abcde", 4)).toBe("abc…");
	expect(cutText("ab😀de", 4)).toBe("ab…");
});

describe("parseCheckLog", () => {
	test("a Debian 13 check: packages with versions, origin, security flag, size, restart reason; security first", () => {
		const out = parseCheckLog(MOCK_APT_CHECK_LOG);
		expect(out.packages.map((p) => p.name)).toEqual([
			"libssl3t64",
			"openssh-server",
			"base-files",
		]);
		const ssl = out.packages[0];
		expect(ssl).toEqual({
			name: "libssl3t64",
			from: "3.5.1-1",
			to: "3.5.1-1+deb13u1",
			origin: "Debian-Security:13/stable-security",
			security: true,
			sizeBytes: 2349616,
			restarts: null,
		});
		// two origins, one of them security: the package counts as security and shows that origin; an epoch version works
		const ssh = out.packages[1];
		expect(ssh).toMatchObject({
			from: "1:10.0p1-5",
			to: "1:10.0p1-7",
			security: true,
			origin: "Debian-Security:13/stable-security",
			sizeBytes: 604160,
		});
		expect(ssh?.restarts).toMatch(/SSH/);
		expect(out.packages[2]).toMatchObject({
			security: false,
			origin: "Debian:13.1/stable",
		});
		expect(out.keptBack).toEqual(["linux-image-amd64"]);
		expect(out.downloadBytes).toBe(72560 + 2349616 + 604160);
	});

	test("nothing to upgrade is an empty list, not an error", () => {
		const out = parseCheckLog(
			"== update ==\nReading package lists...\n== simulate ==\nCalculating upgrade...\n0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n== uris ==\n== end ==\n",
		);
		expect(out.packages).toEqual([]);
		expect(out.downloadBytes).toBe(0);
		expect(summaryOfCheck(out)).toBe("Everything is up to date");
	});

	test("a log without the end marker, or without a simulation, is refused (never read as 'up to date')", () => {
		expect(() => parseCheckLog("")).toThrow();
		expect(() => parseCheckLog("== update ==\nHit:1 x\n")).toThrow(
			/did not finish/,
		);
		expect(() => parseCheckLog("== update ==\n== end ==\n")).toThrow(/no list/);
	});

	test("sizes unknown for a package leave the total unknown", () => {
		const text = MOCK_APT_CHECK_LOG.replace(
			/^'http:\/\/deb\.debian\.org\/debian\/pool\/main\/b\/.*$/m,
			"",
		);
		const out = parseCheckLog(text);
		expect(
			out.packages.find((p) => p.name === "base-files")?.sizeBytes,
		).toBeNull();
		expect(out.downloadBytes).toBeNull();
	});

	test("hostile lines are dropped one by one and the rest is read", () => {
		const hostile = [
			"== simulate ==",
			"Inst good [1.0] (1.1 Debian:13/stable [amd64])",
			"Inst ../etc/passwd [1.0] (1.1 Debian:13/stable [amd64])",
			"Inst Bad_Name [1.0] (1.1 Debian:13/stable [amd64])",
			"Inst evil [1.0] (1.1; rm -rf / Debian:13/stable [amd64])",
			"Inst evil2 [1.0\u0000] (1.1 Debian:13/stable [amd64])",
			`Inst long [1.0] (${"9".repeat(500)} Debian:13/stable [amd64])`,
			"Inst weird [1.0] (1.1 <b>x</b> [amd64])",
			"Inst good [1.0] (9.9 Debian:13/stable [amd64])",
			"== uris ==",
			"== end ==",
		].join("\n");
		const out = parseCheckLog(hostile);
		expect(out.packages.map((p) => p.name)).toEqual(["good", "weird"]);
		// the duplicate of `good` is ignored (first wins); the odd origin text falls back to "unknown"
		expect(out.packages[0]?.to).toBe("1.1");
		expect(out.packages[1]?.origin).toBe("unknown");
	});

	test("a huge log is bounded in lines, in packages and in time", () => {
		const lines = ["== simulate =="];
		for (let i = 0; i < 5000; i++)
			lines.push(`Inst pkg${i} [1] (2 Debian:13/stable [amd64])`);
		lines.push("== uris ==", "== end ==");
		const started = Date.now();
		const out = parseCheckLog(lines.join("\n"));
		expect(out.packages.length).toBe(2000);
		expect(Date.now() - started).toBeLessThan(2000);
		const flood = `== simulate ==\n${"x\n".repeat(500_000)}== uris ==\n== end ==\n`;
		// only the first 200,000 lines are looked at: the end marker is beyond them
		expect(() => parseCheckLog(flood)).toThrow();
	});

	test("kept-back lists across several lines are collected and invalid names ignored", () => {
		const out = parseCheckLog(
			"== simulate ==\nThe following packages have been kept back:\n  a b c\n  d Bad;Name\nThe following packages will be upgraded:\n  e\n== uris ==\n== end ==\n",
		);
		expect(out.keptBack).toEqual(["a", "b", "c", "d"]);
	});
});

describe("isSecurityOrigin", () => {
	test("security archives are told by the origin or the archive name", () => {
		expect(isSecurityOrigin("Debian-Security:13/stable-security")).toBe(true);
		expect(isSecurityOrigin("Debian:13/trixie-security")).toBe(true);
		expect(isSecurityOrigin("Debian:13.1/stable")).toBe(false);
		expect(isSecurityOrigin("Docker:trixie/stable")).toBe(false);
	});

	test("a third-party repository cannot earn the flag by putting 'security' in its name", () => {
		expect(isSecurityOrigin("Evil-Security:1/stable")).toBe(false);
		expect(isSecurityOrigin("Evil:1/stable-security")).toBe(false);
		expect(isSecurityOrigin("Acme:security/main")).toBe(false);
		expect(isSecurityOrigin("Debian-Securityx:13/stable")).toBe(false);
		expect(isSecurityOrigin("Debian:13/Security")).toBe(false);
	});
});

describe("summaryOfCheck", () => {
	test("counts updates and security ones", () => {
		expect(summaryOfCheck(parseCheckLog(MOCK_APT_CHECK_LOG))).toBe(
			// three from `upgrade` and the security kernel it keeps back
			"4 updates found (3 security)",
		);
	});
});

describe("parseSimulate", () => {
	test("reads the Inst lines and the kept-back list of apt-get -s output on its own, as the VM collection does", () => {
		const out = parseSimulate(
			[
				"Reading package lists...",
				"The following packages have been kept back:",
				"  linux-image-amd64",
				"Inst libssl3t64 [3.5.1-1] (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64])",
				"Inst bad;name [1] (2 Debian:13/stable [amd64])",
			].join("\n"),
		);
		expect(out.keptBack).toEqual(["linux-image-amd64"]);
		expect(out.packages).toHaveLength(1);
		expect(out.packages[0]).toMatchObject({
			name: "libssl3t64",
			security: true,
			sizeBytes: null,
		});
	});
});

describe("the kernel section of a check", () => {
	const log = (kernel: string) =>
		`== update ==\n== simulate ==\nCalculating upgrade...\n== uris ==\n== kernel ==\n${kernel}== end ==\n`;
	const WAITING =
		"neo-kernel-waiting: linux-image-amd64 6.12.38-1 6.12.48-1 linux-image-6.12.48+deb13-amd64\n";

	test("a waiting security kernel, with the sentence of why it cannot be installed", () => {
		expect(parseCheckLog(log(WAITING)).kernels).toEqual([
			{
				meta: "linux-image-amd64",
				from: "6.12.38-1",
				to: "6.12.48-1",
				image: "linux-image-6.12.48+deb13-amd64",
				held: null,
			},
		]);
		const sentence =
			"/boot has 20 MB free (dkms: r8125); run sudo apt upgrade.";
		const held = parseCheckLog(
			log(`${WAITING}neo-kernel-held: linux-image-amd64 ${sentence}\n`),
		);
		expect(held.kernels?.[0]?.held).toBe(sentence);
		// a kernel alone is not "up to date"
		expect(summaryOfCheck(held)).toBe(
			`1 update found (1 security); a security kernel is held: ${sentence}`,
		);
	});

	test("lines of another shape, or outside the section, are not a kernel", () => {
		for (const text of [
			log(""),
			log("neo-kernel-waiting: linux-image-amd64 6.12.48-1\n"),
			log("neo-kernel-waiting: Evil; 1 2 linux-image-x\n"),
			log("").replace("== simulate ==\n", `== simulate ==\n${WAITING}`),
		])
			expect(parseCheckLog(text).kernels).toBeUndefined();
	});
});

describe("a newer kernel of Debian's main archive", () => {
	const log = (kernel: string, simulate = "Calculating upgrade...\n") =>
		`== update ==\n== simulate ==\n${simulate}== uris ==\n== kernel ==\n${kernel}== end ==\n`;
	const MANUAL = "neo-kernel-manual: linux-image-amd64 6.12.41-1 6.12.57-1\n";

	test("is named beside the check, is not an update neod installs, and the summary says what helps", () => {
		const out = parseCheckLog(log(MANUAL));
		expect(out.manualKernels).toEqual([
			{ meta: "linux-image-amd64", from: "6.12.41-1", to: "6.12.57-1" },
		]);
		expect(out.kernels).toBeUndefined();
		expect(out.packages).toEqual([]);
		expect(summaryOfCheck(out)).toBe(
			"No updates, but a newer kernel waits: sudo apt upgrade",
		);
	});

	test("a line of another shape is none", () => {
		for (const text of [
			log("neo-kernel-manual: linux-image-amd64 6.12.57-1\n"),
			log("neo-kernel-manual: linux-image-amd64 6.12.41-1 6.12.57-1; rm\n"),
		])
			expect(parseCheckLog(text).manualKernels).toBeUndefined();
	});
});

describe("kernels that are held, or among the packages", () => {
	const log = (simulate: string, kernel: string) =>
		`== update ==\n== simulate ==\n${simulate}== uris ==\n== kernel ==\n${kernel}== end ==\n`;
	const inPlace =
		"Inst linux-image-amd64 [6.12.38-1] (6.12.38-2 Debian:13.1/stable [amd64])\n";

	test("the summary of a check says why a security kernel is held", () => {
		const out = parseCheckLog(
			log(
				"",
				"neo-kernel-waiting: linux-image-amd64 6.12.38-1 6.12.48-1 linux-image-6.12.48+deb13-amd64\nneo-kernel-held: linux-image-amd64 /boot has 20 MB free.\n",
			),
		);
		expect(summaryOfCheck(out)).toBe(
			"1 update found (1 security); a security kernel is held: /boot has 20 MB free.",
		);
	});

	test("a newer kernel that is among the packages is not said a second time", () => {
		const out = parseCheckLog(
			log(
				inPlace,
				"neo-kernel-manual: linux-image-amd64 6.12.38-1 6.12.38-2\n",
			),
		);
		expect(out.packages).toHaveLength(1);
		expect(out.manualKernels).toBeUndefined();
	});
});
