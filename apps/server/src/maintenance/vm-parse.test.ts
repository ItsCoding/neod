import { describe, expect, test } from "vitest";
import {
	answerWith,
	BASE_ANSWER,
	HELD_BACK_SIMULATE,
	SECURITY_SIMULATE,
} from "./test-answers.js";
import {
	isDebianLike,
	parseVmAnswer,
	VM_ANSWER_HARD_CAP,
	VM_COLLECT_SCRIPT,
	VM_SECTION_CAPS,
	VmAnswerError,
	VmAnswerReader,
} from "./vm-parse.js";

describe("parseVmAnswer on a Debian 13 answer", () => {
	test("no updates: os-release, no lists, a dpkg status and no reboot", () => {
		const a = parseVmAnswer(BASE_ANSWER);
		expect(a.osRelease).toMatchObject({
			ID: "debian",
			VERSION_ID: "13",
			VERSION_CODENAME: "trixie",
			PRETTY_NAME: "Debian GNU/Linux 13 (trixie)",
		});
		expect(isDebianLike(a.osRelease)).toBe(true);
		expect(a.updates).toEqual([]);
		expect(a.keptBack).toEqual([]);
		expect(a.rebootRequired).toBe(false);
		expect(a.listsAgeMs).toBeNull();
		expect(a.dpkgStatus.toString()).toMatch(/^Package: adduser\n/);
	});

	test("security updates, with the age of the package lists", () => {
		const a = parseVmAnswer(
			answerWith({
				lists: "newest=1795300000\nnow=1795308884\n",
				simulate: SECURITY_SIMULATE,
			}),
		);
		expect(a.updates.map((p) => [p.name, p.security])).toEqual([
			["libssl3t64", true],
			["openssh-server", true],
		]);
		expect(a.updates[1]).toMatchObject({
			from: "1:10.0p1-5",
			to: "1:10.0p1-7",
		});
		expect(a.updates[1]?.restarts).toMatch(/SSH/);
		expect(a.listsAgeMs).toBe(8884_000);
	});

	test("held back packages are read and not counted as updates", () => {
		const a = parseVmAnswer(answerWith({ simulate: HELD_BACK_SIMULATE }));
		expect(a.updates.map((p) => p.name)).toEqual(["base-files"]);
		expect(a.keptBack).toEqual(["linux-image-amd64", "linux-headers-amd64"]);
	});

	test("a reboot waiting", () => {
		expect(parseVmAnswer(answerWith({ reboot: "yes\n" })).rebootRequired).toBe(
			true,
		);
		expect(parseVmAnswer(answerWith({ reboot: "no\n" })).rebootRequired).toBe(
			false,
		);
	});
});

describe("parseVmAnswer on hostile input", () => {
	test("an answer without the end marker is incomplete, never 'up to date'", () => {
		const cut = BASE_ANSWER.replace(/== end ==\n$/, "");
		expect(() => parseVmAnswer(cut)).toThrow(VmAnswerError);
		expect(() => parseVmAnswer(cut)).toThrow(/incomplete/);
		expect(() => parseVmAnswer("")).toThrow(/incomplete/);
		expect(() => parseVmAnswer("hello\nworld\n")).toThrow(/incomplete/);
	});

	test("a missing middle marker is incomplete", () => {
		expect(() =>
			parseVmAnswer(BASE_ANSWER.replace("== simulate ==\n", "")),
		).toThrow(/incomplete/);
	});

	test("markers out of order do not make an answer", () => {
		expect(() =>
			parseVmAnswer("== end ==\n== os-release ==\nID=debian\n"),
		).toThrow(/incomplete/);
	});

	test("lines before the first marker are ignored", () => {
		const a = parseVmAnswer(`Welcome to debian\nMOTD\n${BASE_ANSWER}`);
		expect(a.osRelease.ID).toBe("debian");
	});

	test("odd package names, versions and control characters are dropped line by line", () => {
		const simulate = `Inst Bad_Name [1] (2 Debian:13/stable [amd64])
Inst ok-pkg [1.0] (1.1 Debian:13/stable [amd64])
Inst evil;rm [1.0] (1.1 Debian:13/stable [amd64])
Inst pkg2 [1.0] ($(reboot) Debian:13/stable [amd64])
Inst pkg3 [1.0] (1.1\u0007 Debian:13/stable [amd64])
Inst \u001b[31mred [1.0] (1.1 Debian:13/stable [amd64])
Inst ${"a".repeat(300)} [1.0] (1.1 Debian:13/stable [amd64])
not an inst line at all
`;
		const a = parseVmAnswer(answerWith({ simulate }));
		expect(a.updates.map((p) => p.name)).toEqual(["ok-pkg"]);
	});

	test("an origin that names itself security does not count as Debian's", () => {
		const a = parseVmAnswer(
			answerWith({
				simulate: "Inst foo [1] (2 Evil-Security:13/stable-security [amd64])\n",
			}),
		);
		expect(a.updates[0]?.security).toBe(false);
	});

	test("os-release keeps only KEY=value lines, without quotes and control characters, at most 40 keys", () => {
		const lines = [
			"ID=debian",
			'NAME="Deb\u001bian"',
			"lowercase=bad",
			"=novalue",
			...Array.from({ length: 60 }, (_, i) => `K${i}=v`),
			`LONG=${"x".repeat(1000)}`,
		].join("\n");
		const text = BASE_ANSWER.replace(
			/== os-release ==\n[\s\S]*?== lists ==/,
			`== os-release ==\n${lines}\n== lists ==`,
		);
		const a = parseVmAnswer(text);
		expect(a.osRelease.NAME).toBe("Debian");
		expect(a.osRelease.lowercase).toBeUndefined();
		expect(Object.keys(a.osRelease).length).toBeLessThanOrEqual(40);
		for (const v of Object.values(a.osRelease))
			expect(v.length).toBeLessThanOrEqual(200);
	});

	test("lists numbers that are not numbers, or a clock behind the files, give no age", () => {
		expect(
			parseVmAnswer(answerWith({ lists: "newest=abc\nnow=5\n" })).listsAgeMs,
		).toBeNull();
		expect(
			parseVmAnswer(answerWith({ lists: "newest=10\nnow=5\n" })).listsAgeMs,
		).toBeNull();
		expect(
			parseVmAnswer(answerWith({ lists: "newest=1\nnow=3\n" })).listsAgeMs,
		).toBe(2000);
	});

	test("a section over its cap fails the answer", () => {
		const big = `${"x".repeat(1000)}\n`.repeat(
			Math.ceil(VM_SECTION_CAPS.simulate / 1001) + 2,
		);
		expect(() => parseVmAnswer(answerWith({ simulate: big }))).toThrow(
			/simulate section is larger/,
		);
		const osBig = "ID=debian\n".repeat(2000);
		expect(() =>
			parseVmAnswer(
				BASE_ANSWER.replace(
					/== os-release ==\n[\s\S]*?== lists ==/,
					`== os-release ==\n${osBig}== lists ==`,
				),
			),
		).toThrow(/os-release section is larger/);
	});

	test("the reader reports an overflow while the answer arrives, and ignores what follows", () => {
		const reader = new VmAnswerReader();
		reader.push("== os-release ==");
		reader.push("ID=debian");
		reader.push("== lists ==");
		reader.push("== dpkg ==");
		expect(reader.overflow).toBeNull();
		for (let i = 0; i < VM_ANSWER_HARD_CAP / 1000 && !reader.overflow; i++)
			reader.push("p".repeat(999));
		expect(reader.overflow).toMatch(/larger|too large/);
		reader.push("== simulate ==");
		expect(() => reader.finish()).toThrow(VmAnswerError);
	});

	test("the dpkg status is kept verbatim up to its cap", () => {
		const status = "Package: x\nStatus: install ok installed\n".repeat(50_000);
		expect(status.length).toBeLessThan(VM_SECTION_CAPS.dpkg);
		const text = BASE_ANSWER.replace(
			/== dpkg ==\n[\s\S]*?== simulate ==/,
			`== dpkg ==\n${status}== simulate ==`,
		);
		expect(parseVmAnswer(text).dpkgStatus.toString()).toContain(status);
	});
});

describe("isDebianLike", () => {
	test.each([
		[{ ID: "debian" }, true],
		[{ ID: "ubuntu" }, true],
		[{ ID: "linuxmint", ID_LIKE: "ubuntu debian" }, true],
		[{ ID: "raspbian", ID_LIKE: "debian" }, true],
		[{ ID: "alpine" }, false],
		[{ ID: "fedora", ID_LIKE: "rhel" }, false],
		[{ ID: "arch" }, false],
		[{}, false],
	])("%j is %s", (os, expected) => {
		expect(isDebianLike(os as Record<string, string>)).toBe(expected);
	});
});

describe("VM_COLLECT_SCRIPT", () => {
	test("is constant text: no argument, no input, nothing that writes or runs a package verb", () => {
		expect(VM_COLLECT_SCRIPT).not.toMatch(/\$[0-9@*#]/);
		expect(VM_COLLECT_SCRIPT).not.toMatch(/\bsudo\b/);
		expect(VM_COLLECT_SCRIPT).toContain("apt-get -s ");
		const verbs = [...VM_COLLECT_SCRIPT.matchAll(/apt-get [^\n]*/g)].map(
			(m) => m[0],
		);
		expect(verbs).toHaveLength(1);
		expect(verbs[0]).toMatch(/ upgrade/);
		expect(VM_COLLECT_SCRIPT).not.toMatch(
			/\b(install|remove|purge|dist-upgrade)\b/,
		);
	});
	test("prints the six markers in the order the parser reads", () => {
		const markers = [
			...VM_COLLECT_SCRIPT.matchAll(/echo '== ([a-z-]+) =='/g),
		].map((m) => m[1]);
		expect(markers).toEqual([
			"os-release",
			"lists",
			"dpkg",
			"simulate",
			"reboot",
			"end",
		]);
	});
});
