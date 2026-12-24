import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	lastUnattendedRun,
	newerKernelOf,
	readBoot,
	securityStateOf,
} from "./files.js";

describe("lastUnattendedRun", () => {
	test("no log, or a log without a run, is null", () => {
		expect(lastUnattendedRun(null)).toBeNull();
		expect(lastUnattendedRun("")).toBeNull();
		expect(
			lastUnattendedRun("2026-11-01 01:00:00,1 DEBUG nothing\n"),
		).toBeNull();
	});

	test("takes the last run of the log, with its time and at most 12 lines", () => {
		const text = [
			"2026-11-14 06:00:00,100 INFO Starting unattended upgrades script",
			"2026-11-14 06:00:02,100 INFO old run",
			"2026-11-15 06:25:04,123 INFO Starting unattended upgrades script",
			...Array.from(
				{ length: 30 },
				(_, i) => `2026-11-15 06:25:05,000 INFO line ${i}`,
			),
		].join("\n");
		const run = lastUnattendedRun(text);
		expect(run?.at).toBe(Date.parse("2026-11-15T06:25:04"));
		expect(run?.lines).toHaveLength(12);
		expect(run?.lines[0]).toContain("Starting unattended upgrades script");
		expect(run?.lines.join("\n")).not.toContain("old run");
	});

	test("control characters and very long lines are taken out", () => {
		const run = lastUnattendedRun(
			`2026-11-15 06:25:04,1 INFO Starting unattended upgrades script\n\u001b[31mred\u0000\n${"x".repeat(1000)}\n`,
		);
		expect(run?.lines[1]).toBe(" [31mred");
		expect(run?.lines[2]?.length).toBe(300);
	});
});

describe("securityStateOf: what apt will really do, not whether neod's file exists", () => {
	const debian20 = {
		name: "20auto-upgrades",
		text: 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n',
	};
	const neoOn = {
		name: "52neo-security-updates",
		text: '// x\nAPT::Periodic::Unattended-Upgrade "1";\n',
	};
	const neoOff = {
		name: "52neo-security-updates",
		text: '// x\nAPT::Periodic::Unattended-Upgrade "0";\n',
	};

	test("nothing configured: off, and not neod's", () => {
		expect(securityStateOf([])).toEqual({ enabled: false, byNeo: false });
	});

	test("neod's on file: on, by neod; neod's off file after the package's own 20auto-upgrades: off, by neod", () => {
		expect(securityStateOf([neoOn])).toEqual({ enabled: true, byNeo: true });
		expect(securityStateOf([debian20, neoOff])).toEqual({
			enabled: false,
			byNeo: true,
		});
	});

	test("the package turned itself on (20auto-upgrades) and neod's file is absent: on, not by neod", () => {
		expect(securityStateOf([debian20])).toEqual({
			enabled: true,
			byNeo: false,
		});
	});

	test("the last file in the sorted order wins, whatever the order it is given in", () => {
		expect(securityStateOf([neoOff, debian20])).toEqual({
			enabled: false,
			byNeo: true,
		});
		const later = {
			name: "99local",
			text: 'APT::Periodic::Unattended-Upgrade "1";',
		};
		expect(securityStateOf([neoOff, debian20, later])).toEqual({
			enabled: true,
			byNeo: false,
		});
	});

	test("comments do not count, the nested form does, and files apt ignores are ignored", () => {
		expect(
			securityStateOf([
				{
					name: "30x",
					text: '// APT::Periodic::Unattended-Upgrade "1";\n/* APT::Periodic::Unattended-Upgrade "1"; */',
				},
			]),
		).toEqual({ enabled: false, byNeo: false });
		expect(
			securityStateOf([
				{
					name: "30x",
					text: 'APT::Periodic { Unattended-Upgrade "1"; };',
				},
			]).enabled,
		).toBe(true);
		expect(
			securityStateOf([
				{ ...debian20, name: "20auto-upgrades.dpkg-old" },
				{ ...debian20, name: "20auto-upgrades~" },
			]),
		).toEqual({ enabled: false, byNeo: false });
	});
});

describe("readBoot: the files of /boot", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0))
			rmSync(dir, { recursive: true, force: true });
	});
	const boot = () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-boot-"));
		dirs.push(dir);
		writeFileSync(join(dir, "vmlinuz-6.12.48+deb13-amd64"), "k");
		return dir;
	};
	const running = "6.12.38+deb13-amd64";

	test("reads the kernels, a link to nothing left out", () => {
		const dir = boot();
		symlinkSync(join(dir, "gone"), join(dir, "vmlinuz-6.12.57+deb13-amd64"));
		expect(readBoot(dir, running)).toMatchObject({
			newest: "6.12.48+deb13-amd64",
		});
	});

	test("no folder is no kernel; a folder that cannot be listed is said, not taken as empty", () => {
		const dir = boot();
		expect(readBoot(join(dir, "none"), running)).toBeNull();
		// listing a file fails for every user, root too, with another error than "no such folder"
		expect(readBoot(join(dir, "vmlinuz-6.12.48+deb13-amd64"), running)).toBe(
			"unreadable",
		);
	});
});

describe("newerKernelOf: a kernel in /boot that does not run", () => {
	const at = (names: string[]) =>
		names.map((name, i) => ({ name, changedAt: i + 1, size: 1 }));

	test("the newest one, by numbers and not by letters", () => {
		expect(
			newerKernelOf(
				"6.1.0-9-amd64",
				at([
					"vmlinuz-6.1.0-9-amd64",
					"vmlinuz-6.1.0-23-amd64",
					"vmlinuz-6.1.0-10-amd64",
				]),
			),
		).toEqual({
			running: "6.1.0-9-amd64",
			newest: "6.1.0-23-amd64",
			installedAt: 2,
			complete: true,
		});
		expect(
			newerKernelOf(
				"6.12.9+deb13-amd64",
				at(["vmlinuz-6.12.48+deb13-amd64", "initrd.img-6.13.0-amd64"]),
			)?.newest,
		).toBe("6.12.48+deb13-amd64");
	});

	test("nothing for an older one, the same version, or a running kernel of another shape", () => {
		const boot = at([
			"vmlinuz-6.12.38+deb13-amd64",
			"vmlinuz-6.12.48+deb13-cloud-amd64",
		]);
		// the running one is the first of the menu: neither the older one nor itself is ahead of it
		expect(newerKernelOf("6.12.48+deb13-cloud-amd64", boot)).toBeNull();
		expect(newerKernelOf("25.6.0", boot)).toBeNull();
	});

	test("another flavour counts: the boot loader starts the newest version whatever its flavour", () => {
		expect(
			newerKernelOf(
				"6.12.38+deb13-amd64",
				at(["vmlinuz-6.12.48+deb13-cloud-amd64"]),
			)?.newest,
		).toBe("6.12.48+deb13-cloud-amd64");
	});

	test("of two equal versions the later flavour is first in the boot menu (amd64, cloud, rt)", () => {
		const at3 = at([
			"vmlinuz-6.12.48+deb13-amd64",
			"vmlinuz-6.12.48+deb13-cloud-amd64",
			"vmlinuz-6.12.48+deb13-rt-amd64",
		]);
		// the failed one was rt; the owner runs the plain one of the same version
		expect(newerKernelOf("6.12.48+deb13-amd64", at3)).toMatchObject({
			newest: "6.12.48+deb13-rt-amd64",
			installedAt: 3,
		});
		expect(newerKernelOf("6.12.48+deb13-cloud-amd64", at3)?.newest).toBe(
			"6.12.48+deb13-rt-amd64",
		);
		expect(newerKernelOf("6.12.48+deb13-rt-amd64", at3)).toBeNull();
	});

	test("complete only with its initramfs, on a host whose running kernel has one", () => {
		const running = "6.12.38+deb13-amd64";
		const complete = (files: [string, number][]) =>
			newerKernelOf(
				running,
				[[`initrd.img-${running}`, 9] as [string, number], ...files].map(
					([name, size]) => ({ name, size, changedAt: 1 }),
				),
			)?.complete;
		const kernel = "vmlinuz-6.12.48+deb13-amd64";
		const initrd = "initrd.img-6.12.48+deb13-amd64";
		expect(
			complete([
				[kernel, 9],
				[initrd, 9],
			]),
		).toBe(true);
		expect(complete([[kernel, 9]])).toBe(false);
		expect(
			complete([
				[kernel, 9],
				[initrd, 0],
			]),
		).toBe(false);
		expect(
			complete([
				[kernel, 0],
				[initrd, 9],
			]),
		).toBe(false);
	});
});
