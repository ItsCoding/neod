import { describe, expect, test } from "vitest";
import {
	APT_PACKAGE_NAME,
	AptRunKind,
	AptStatusResult,
	AptUnit,
	isKernelPackage,
	rebootAlsoRestarts,
	rebootReason,
	workloadReason,
} from "./updates.js";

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
