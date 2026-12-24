import { describe, expect, test } from "vitest";
import {
	APT_PACKAGE_NAME,
	AptRunKind,
	AptStatusResult,
	AptUnit,
	isKernelPackage,
	isNewerKernel,
	kernelHoldText,
	kernelsBeside,
	newerKernelNote,
	parseKernelLines,
	rebootAlsoRestarts,
	rebootReason,
	securityKernelNote,
	workloadReason,
} from "./updates.js";

describe("a kernel that holds automatic reboots", () => {
	test("boot menu order: the higher version whatever the flavour, then the flavour as sort -V has it", () => {
		const order = [
			"6.12.48+deb13-amd64",
			"6.12.48+deb13-cloud-amd64",
			"6.12.48+deb13-rt-amd64",
			"6.12.57+deb13-amd64",
		];
		for (const [i, a] of order.entries())
			for (const [j, b] of order.entries())
				expect(isNewerKernel(a, b), `${a} > ${b}`).toBe(i > j);
	});

	test("the words say what is wrong; only the incomplete one says what to run, and none asks for a reboot", () => {
		const running = "6.12.38+deb13-amd64";
		const newest = "6.12.48+deb13-amd64";
		const notUsed = kernelHoldText({ why: "not-used", running, newest });
		const incomplete = kernelHoldText({ why: "incomplete", running, newest });
		const unreadable = kernelHoldText({
			why: "unreadable",
			running,
			newest: null,
		});
		expect(notUsed.detail).toContain("the last start did not use it");
		expect(incomplete.title).toBe(
			`Do not reboot: kernel ${newest} has no initramfs`,
		);
		expect(incomplete.detail).toContain(
			`sudo dpkg-reconfigure linux-image-${newest}`,
		);
		expect(unreadable.detail).toContain("neod cannot list /boot");
		// chmod does nothing on a FAT partition: that one is named too
		expect(unreadable.detail).toContain("umask=0022 for it in /etc/fstab");
		for (const text of [notUsed, incomplete, unreadable])
			expect(`${text.title} ${text.detail}`).not.toMatch(
				/reboot is (waiting|needed)|reboot the host/i,
			);
	});
});

describe("the apt units of auto-update", () => {
	test("the three new units are in the enum, in the run kinds and in the status", () => {
		for (const unit of ["upgrade-list", "needrestart", "restart-services"]) {
			expect(AptUnit.safeParse(unit).success, unit).toBe(true);
			expect(AptRunKind.safeParse(unit).success, unit).toBe(true);
			expect(Object.keys(AptStatusResult.shape.units.shape), unit).toContain(
				unit,
			);
		}
	});
});

describe("the package name check", () => {
	test.each([
		"curl",
		"libssl3t64",
		"g++-14",
		"libc6:i386",
		"a",
		"x".repeat(120),
	])("%s is a package name", (name) => {
		expect(APT_PACKAGE_NAME.test(name)).toBe(true);
	});
	test.each([
		"",
		"-curl",
		"Curl",
		"curl bash",
		"curl\n",
		"curl;ls",
		"$(id)",
		"../x",
		"curl:",
		"curl:amd64:x",
		"x".repeat(121),
		".hidden",
	])("%j is not", (name) => {
		expect(APT_PACKAGE_NAME.test(name)).toBe(false);
	});
});

describe("kernel packages (they stay a manual update)", () => {
	test("the image, headers and modules packages, with or without a version, are kernel packages", () => {
		for (const name of [
			"linux-image-amd64",
			"linux-image-6.12.43-amd64",
			"linux-image-6.12.43-amd64-dbg",
			"linux-headers-amd64",
			"linux-headers-6.12.43-common",
			"linux-modules-6.12.43-amd64",
		])
			expect(isKernelPackage(name), name).toBe(true);
	});
	test("other packages are not, not even ones that start with linux-", () => {
		for (const name of ["linux-libc-dev", "linuxlogo", "curl", "systemd"])
			expect(isKernelPackage(name), name).toBe(false);
	});
});

describe("packages that need a reboot", () => {
	test("kernel, systemd and libc6 are reboot class, with a reason", () => {
		for (const name of [
			"linux-image-amd64",
			"linux-image-6.12.43-amd64",
			"systemd",
			"systemd-sysv",
			"libc6",
			"libc6:i386",
			// the packages that need the exact version of systemd or libc6 (I-H1)
			"libc6-dev",
			"libsystemd0",
			"libsystemd-shared",
			"libpam-systemd",
			"libnss-systemd",
			"udev",
			"libudev1",
		])
			expect(rebootReason(name), name).toEqual(expect.any(String));
	});
	test("the systemd family restarts services like systemd; a kernel and libc6 only wait for the reboot", () => {
		for (const name of ["systemd", "libpam-systemd", "udev", "libsystemd0"])
			expect(rebootAlsoRestarts(name), name).toBe(true);
		for (const name of ["linux-image-amd64", "libc6", "libc6-dev"])
			expect(rebootAlsoRestarts(name), name).toBe(false);
	});
	test("other packages are not", () => {
		for (const name of ["curl", "systemdgrind", "openssh-server"])
			expect(rebootReason(name), name).toBeNull();
	});
	test("the workload rules are unchanged: docker-ce restarts, curl does not", () => {
		expect(workloadReason("docker-ce")).toEqual(expect.any(String));
		expect(workloadReason("curl")).toBeNull();
	});
});

describe("what is said of a kernel that waits", () => {
	const kernel = (held: string | null = null) => ({
		meta: "linux-image-amd64",
		from: "6.12.38-1",
		to: "6.12.48-1",
		image: "linux-image-6.12.48+deb13-amd64",
		held,
	});

	test("waiting, held with the script's sentence, or in the list already", () => {
		expect(securityKernelNote([], [kernel()])).toBe("a security kernel waits");
		expect(securityKernelNote([], [kernel("/boot is full.")])).toBe(
			"a security kernel is held: /boot is full.",
		);
		// updated in place: `upgrade` installs it, so it is one of the packages
		const inPlace = [{ name: "linux-image-amd64" }];
		expect(kernelsBeside(inPlace, [kernel()])).toEqual([]);
		expect(securityKernelNote(inPlace, [kernel()])).toBeNull();
		// but a hold on it is still told
		expect(securityKernelNote(inPlace, [kernel("dkms.")])).toContain("dkms.");
	});

	test("a newer kernel of the main archive says when security fixes wait below it", () => {
		const line =
			"neo-kernel-manual: linux-image-amd64 6.12.43-1 6.12.57-1 security";
		const { manual } = parseKernelLines(line);
		expect(manual).toMatchObject([{ to: "6.12.57-1", security: true }]);
		expect(newerKernelNote(manual)).toBe(
			"a newer kernel with security fixes waits: sudo apt upgrade",
		);
		expect(parseKernelLines(`${line} rm`).manual).toEqual([]);
	});
});
