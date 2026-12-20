import type { RunScriptOptions } from "@neo/host";
import type { AptPackage } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	CHANGELOG_SCRIPT,
	collectDebian,
	cutChangelog,
	MAX_PACKAGES,
	PACKAGE_NAME,
	splitSections,
} from "./debian.js";

const pkg = (
	name: string,
	from: string | null,
	over: Partial<AptPackage> = {},
): AptPackage => ({
	name,
	from,
	to: "9.9",
	origin: "Debian:13/stable",
	security: false,
	sizeBytes: null,
	restarts: null,
	...over,
});

const CURL = `curl (8.14.1-2+deb13u1) trixie-security; urgency=high

  * Fix CVE-2025-0001: a heap overflow.

 -- Debian Security <team@security.debian.org>  Tue, 11 Nov 2025 10:00:00 +0000

curl (8.14.1-2) unstable; urgency=medium

  * New upstream point release.

 -- Alice <alice@example.org>  Mon, 03 Nov 2025 10:00:00 +0000

curl (7.88.1-10) unstable; urgency=medium

  * Old entry that is already installed.

 -- Bob <bob@example.org>  Mon, 03 Jan 2023 10:00:00 +0000
`;

const EPOCH = `openssh (1:10.0p1-7) unstable; urgency=medium

  * Newer.

 -- A <a@example.org>  Mon, 03 Nov 2025 10:00:00 +0000

openssh (1:10.0p1-5) unstable; urgency=medium

  * The installed one.

 -- A <a@example.org>  Mon, 03 Oct 2025 10:00:00 +0000

openssh (1:9.2p1-2) unstable; urgency=medium

  * Old.

 -- A <a@example.org>  Mon, 03 Jan 2024 10:00:00 +0000
`;

describe("cutChangelog", () => {
	test("keeps the entries newer than the installed version and stops at it", () => {
		const cut = cutChangelog(CURL, "8.14.1-2");
		expect(cut.entries).toBe(1);
		expect(cut.text).toContain("CVE-2025-0001");
		expect(cut.text).not.toContain("point release");
		expect(cut.text).not.toContain("Old entry");
	});

	test("two entries when the installed version is older than both", () => {
		const cut = cutChangelog(CURL, "7.88.1-10");
		expect(cut.entries).toBe(2);
		expect(cut.text).toContain("point release");
		expect(cut.text).not.toContain("Old entry");
	});

	test("epochs count: 1:10.0p1-5 is newer than 1:9.2p1-2, and 1:10.0p1-7 than 1:10.0p1-5", () => {
		const cut = cutChangelog(EPOCH, "1:10.0p1-5");
		expect(cut.entries).toBe(1);
		expect(cut.text).toContain("Newer.");
		// an installed version without the epoch is older than all of them
		expect(cutChangelog(EPOCH, "10.0p1-5").entries).toBe(3);
	});

	test("without an installed version only the newest entry is kept", () => {
		expect(cutChangelog(CURL, null).entries).toBe(1);
	});

	test("nothing newer: no entries; text without any header: no entries", () => {
		expect(cutChangelog(CURL, "9:1").entries).toBe(0);
		expect(
			cutChangelog("E: Failed to fetch the changelog\n", "1").entries,
		).toBe(0);
		expect(cutChangelog("", "1").entries).toBe(0);
	});

	test("control characters and terminal sequences are removed", () => {
		const cut = cutChangelog(
			`curl (2) x; urgency=low\n\n  * \u001b[31mred\u001b[0m and \u0000nul\u0007bell\r\n`,
			"1",
		);
		expect(cut.text).toContain("red and nulbell");
		expect(cut.text).not.toContain("\u001b");
		expect(cut.text).not.toContain("\u0000");
		expect(cut.text).not.toContain("\u0007");
	});
});

describe("package names", () => {
	test("accepts Debian names and refuses anything else", () => {
		for (const ok of [
			"curl",
			"libssl3t64",
			"g++",
			"python3.13",
			"a",
			"linux-image-6.12.0-amd64",
		])
			expect(PACKAGE_NAME.test(ok), ok).toBe(true);
		for (const bad of [
			"",
			"Curl",
			"-x",
			"a b",
			"a;b",
			"$(id)",
			"a`b`",
			"../etc",
			"a\nb",
			"x".repeat(101),
			"_x",
		])
			expect(PACKAGE_NAME.test(bad), bad).toBe(false);
	});

	test("the script text is constant: names are arguments, never part of it", () => {
		expect(CHANGELOG_SCRIPT).not.toMatch(/\$\{?\w*curl/);
		expect(CHANGELOG_SCRIPT).toContain('"$p"');
	});
});

/** A `runScript` that answers like the script: for each package name argument, the text `answers[name]`. */
function fakeRun(
	answers: Record<string, string>,
	seen: RunScriptOptions[] = [],
	finish = true,
) {
	return async (options: RunScriptOptions) => {
		seen.push(options);
		const [nonce, ...names] = options.args ?? [];
		for (const name of names) {
			options.onLine?.(`== neo-${nonce} package ${name}`);
			for (const line of (answers[name] ?? "").split("\n"))
				options.onLine?.(line);
			options.onLine?.("");
			options.onLine?.(`== neo-${nonce} end`);
		}
		if (finish) options.onLine?.(`== neo-${nonce} done`);
		return { code: 0, stdout: "", stderr: "" };
	};
}

describe("collectDebian", () => {
	test("runs one script with the names as arguments, on the host without a target and in a VM with its name", async () => {
		const seen: RunScriptOptions[] = [];
		const run = fakeRun({ curl: CURL }, seen);
		const host = await collectDebian(
			{ runScript: run, nonce: () => "n1" },
			undefined,
			[pkg("curl", "8.14.1-2")],
		);
		await collectDebian({ runScript: run, nonce: () => "n2" }, "debian-dev", [
			pkg("curl", "8.14.1-2"),
		]);
		expect(seen).toHaveLength(2);
		expect("target" in (seen[0] as object)).toBe(false);
		expect(seen[1]?.target).toBe("debian-dev");
		expect(seen[0]?.args).toEqual(["n1", "curl"]);
		expect(seen[0]?.script).toBe(CHANGELOG_SCRIPT);
		expect(host.items).toHaveLength(1);
		expect(host.items[0]).toMatchObject({
			name: "curl",
			from: "8.14.1-2",
			to: "9.9",
		});
		expect(host.items[0]?.text).toContain("CVE-2025-0001");
		expect(host.bytes).toBe(host.items[0]?.bytes);
		expect(host.notes).toEqual([]);
	});

	test("a bad package name never reaches the script, and security packages are read first", async () => {
		const seen: RunScriptOptions[] = [];
		const out = await collectDebian(
			{ runScript: fakeRun({}, seen), nonce: () => "n" },
			undefined,
			[
				pkg("zzz", "1"),
				pkg("$(reboot)", "1"),
				pkg("aaa", "1"),
				pkg("sec", "1", { security: true }),
			],
		);
		expect(seen[0]?.args).toEqual(["n", "sec", "aaa", "zzz"]);
		expect(out.notes.some((n) => /unusual name/.test(n))).toBe(true);
	});

	test("at most 60 packages are read; the rest is counted", async () => {
		const seen: RunScriptOptions[] = [];
		const packages = Array.from({ length: 75 }, (_, i) =>
			pkg(`p${String(i).padStart(2, "0")}`, "1"),
		);
		const out = await collectDebian(
			{ runScript: fakeRun({}, seen), nonce: () => "n" },
			undefined,
			packages,
		);
		expect((seen[0]?.args ?? []).length - 1).toBe(MAX_PACKAGES);
		expect(out.notes).toContain("15 more packages were not read");
	});

	test("caps: 64 KB per package, 256 KB per group", async () => {
		const big = (name: string, kb: number) =>
			`${name} (2) x; urgency=low\n\n${"  * line of changelog text\n".repeat(Math.ceil((kb * 1024) / 27))}`;
		const out = await collectDebian(
			{
				runScript: fakeRun({
					a: big("a", 100),
					b: big("b", 100),
					c: big("c", 100),
					d: big("d", 100),
					e: big("e", 100),
				}),
				nonce: () => "n",
			},
			undefined,
			["a", "b", "c", "d", "e"].map((n) => pkg(n, "1")),
		);
		expect(out.items.every((i) => i.bytes <= 64 * 1024)).toBe(true);
		expect(out.items.every((i) => i.truncated)).toBe(true);
		expect(out.bytes).toBeLessThanOrEqual(256 * 1024);
		expect(out.items).toHaveLength(4);
		expect(out.notes.some((n) => /256 KB/.test(n))).toBe(true);
	});

	test("a changelog cannot fake the end of its section without the nonce", async () => {
		const evil = `curl (2) x; urgency=low\n\n  * ok\n== neo-guess end\n== neo-guess package other\n  * injected\n`;
		const out = await collectDebian(
			{ runScript: fakeRun({ curl: evil }), nonce: () => "realnonce" },
			undefined,
			[pkg("curl", "1"), pkg("other", "1")],
		);
		expect(out.items.map((i) => i.name)).toEqual(["curl"]);
		expect(out.items[0]?.text).toContain("injected");
	});

	test("a package without entries or without a section gets a note, the others are kept", async () => {
		const out = await collectDebian(
			{
				runScript: fakeRun({
					curl: CURL,
					apt: "E: Failed to fetch http://x 404",
				}),
				nonce: () => "n",
			},
			undefined,
			[pkg("curl", "8.14.1-2"), pkg("apt", "1"), pkg("gone", "1")],
		);
		expect(out.items.map((i) => i.name)).toEqual(["curl"]);
		expect(
			out.notes.some((n) => /No changelog entries for apt: E: Failed/.test(n)),
		).toBe(true);
	});

	test("an answer that ends early says so, and ssh failing gives a note, not a throw", async () => {
		const early = await collectDebian(
			{ runScript: fakeRun({ curl: CURL }, [], false), nonce: () => "n" },
			undefined,
			[pkg("curl", "8.14.1-2")],
		);
		expect(early.items).toHaveLength(1);
		expect(early.notes).toContain("The answer ended early");
		const down = await collectDebian(
			{
				runScript: async () => {
					throw new Error("ssh: connect to host dev port 22: timed out");
				},
			},
			"dev",
			[pkg("curl", "1")],
		);
		expect(down.items).toEqual([]);
		expect(down.notes[0]).toMatch(/couldn't read the changelogs: ssh: connect/);
	});

	test("more than 16 MB in all ends the run", async () => {
		let aborted = false;
		const out = await collectDebian(
			{
				runScript: async (o) => {
					o.signal?.addEventListener("abort", () => {
						aborted = true;
					});
					const line = "x".repeat(3900);
					for (let i = 0; i < 5000; i++) o.onLine?.(line);
					throw new Error("aborted");
				},
			},
			undefined,
			[pkg("curl", "1")],
		);
		expect(aborted).toBe(true);
		expect(out.notes.some((n) => /larger than expected/.test(n))).toBe(true);
	});
});

describe("splitSections", () => {
	test("sections by nonce; an unfinished section is dropped", () => {
		const { sections, done } = splitSections(
			[
				"== neo-z package a",
				"one",
				"== neo-z end",
				"== neo-z package b",
				"two",
			],
			"z",
		);
		expect([...sections.keys()]).toEqual(["a"]);
		expect(done).toBe(false);
	});
});
