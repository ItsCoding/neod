import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseKernelLines } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { mockAptCheckLog } from "./apt.js";
import { createMockHelperHandle } from "./helper.js";

// The mock host's side of the auto-update operations: the same shapes and refusals as the real helper, and a scripted effect
// (a package list "installed", needrestart listing nginx after libssl, a kernel leaving a reboot flag, bundles).

const RUN = "6f1c1d0e-5b7a-4c1e-9d55-0a1b2c3d4e5f";
const OTHER = "0a0a0a0a-1111-4222-8333-444444444444";

let clock = 1_000_000;
const handle = (over: Parameters<typeof createMockHelperHandle>[0] = {}) =>
	createMockHelperHandle({
		now: () => clock,
		apt: { runMs: 1000 },
		...over,
	});

/** Starts the check and lets it end, so that the mock has a list to upgrade from. */
async function checked(h: ReturnType<typeof handle>) {
	await h.call("apt.check", {});
	clock += 2000;
}

describe("apt.upgrade.list on the mock host", () => {
	test("it upgrades the named packages of the check and nothing else", async () => {
		const h = handle();
		await checked(h);
		await h.call("apt.upgrade.list", {
			packages: ["libssl3t64", "base-files"],
		});
		clock += 2000;
		expect(h.apt.installedLists()).toEqual([["libssl3t64", "base-files"]]);
		expect(h.apt.starts().at(-1)).toBe("upgrade-list");
		const { units } = await h.call("apt.status", {});
		expect(units["upgrade-list"].state).toBe("succeeded");
	});

	test("it refuses a package that the check did not list, and an empty or hostile list", async () => {
		const h = handle();
		await checked(h);
		await expect(
			h.call("apt.upgrade.list", { packages: ["nginx"] }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			h.call("apt.upgrade.list", { packages: [] }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			h.call("apt.upgrade.list", { packages: ["-y"] }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(h.apt.installedLists()).toEqual([]);
	});

	test("it refuses before any check has run", async () => {
		const h = handle();
		await expect(
			h.call("apt.upgrade.list", { packages: ["libssl3t64"] }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("it is refused while another unit runs", async () => {
		const h = handle();
		await checked(h);
		await h.call("apt.check", {});
		await expect(
			h.call("apt.upgrade.list", { packages: ["base-files"] }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("a kernel package leaves the reboot flag; others do not", async () => {
		const h = handle({
			apt: {
				runMs: 1000,
				checkLog: `== update ==
== simulate ==
Inst linux-image-amd64 [6.12.41-1] (6.12.43-1 Debian-Security:13/stable-security [amd64])
Inst curl [8.14.1-1] (8.14.1-2 Debian:13.1/stable [amd64])
== uris ==
== end ==
`,
			},
		});
		await checked(h);
		await h.call("apt.upgrade.list", { packages: ["curl"] });
		clock += 2000;
		expect(h.apt.rebootPackages()).toEqual([]);
		await h.call("apt.upgrade.list", { packages: ["linux-image-amd64"] });
		clock += 2000;
		expect(h.apt.rebootPackages()).toEqual(["linux-image-amd64"]);
	});

	test("a failed run installs nothing", async () => {
		const h = handle({ apt: { runMs: 1000, manual: true } });
		await h.call("apt.check", {});
		h.apt.finish("check", true);
		await h.call("apt.upgrade.list", { packages: ["base-files"] });
		h.apt.finish(
			"upgrade-list",
			false,
			"neo-refused: the update would remove a package\n",
		);
		expect(h.apt.installedLists()).toEqual([]);
		expect((await h.call("apt.log", { unit: "upgrade-list" })).text).toContain(
			"neo-refused",
		);
	});
});

describe("apt.needrestart.* on the mock host", () => {
	test("after libssl was installed it lists nginx; restarting clears the list", async () => {
		const h = handle();
		await checked(h);
		await h.call("apt.needrestart.list", {});
		clock += 2000;
		let log = (await h.call("apt.log", { unit: "needrestart" })).text;
		expect(log).toContain("NEEDRESTART-VER:");
		expect(log).not.toContain("NEEDRESTART-SVC");

		await h.call("apt.upgrade.list", { packages: ["libssl3t64"] });
		clock += 2000;
		await h.call("apt.needrestart.list", {});
		clock += 2000;
		log = (await h.call("apt.log", { unit: "needrestart" })).text;
		expect(log).toContain("NEEDRESTART-SVC: nginx.service");

		await h.call("apt.needrestart.restart", {});
		clock += 2000;
		expect(h.apt.restartedServices()).toEqual(["nginx.service"]);
		await h.call("apt.needrestart.list", {});
		clock += 2000;
		log = (await h.call("apt.log", { unit: "needrestart" })).text;
		expect(log).not.toContain("NEEDRESTART-SVC");
	});

	test("C-1: like needrestart's own rules, the restart leaves dbus, docker and neod's own services listed", async () => {
		const h = handle();
		h.apt.setServices([
			"nginx.service",
			"dbus.service",
			"docker.service",
			"neo-helper.service",
		]);
		await h.call("apt.needrestart.restart", {});
		clock += 2000;
		expect(h.apt.restartedServices()).toEqual(["nginx.service"]);
		await h.call("apt.needrestart.list", {});
		clock += 2000;
		const log = (await h.call("apt.log", { unit: "needrestart" })).text;
		expect(log).not.toContain("NEEDRESTART-SVC: nginx.service");
		expect(log).toContain("NEEDRESTART-SVC: dbus.service");
		expect(log).toContain("NEEDRESTART-SVC: docker.service");
		expect(log).toContain("NEEDRESTART-SVC: neo-helper.service");
	});

	test("a host without needrestart says so", async () => {
		const h = handle({ apt: { runMs: 1000, needrestartMissing: true } });
		await h.call("apt.needrestart.list", {});
		clock += 2000;
		expect((await h.call("apt.log", { unit: "needrestart" })).text).toBe(
			"NEEDRESTART-MISSING\n",
		);
	});

	test("both are refused while a unit runs", async () => {
		const h = handle();
		await h.call("apt.check", {});
		await expect(h.call("apt.needrestart.list", {})).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(h.call("apt.needrestart.restart", {})).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});
});

describe("autoupdate.bundle.* on the mock host", () => {
	let root = "";
	afterEach(() => {
		if (root) rmSync(root, { recursive: true, force: true });
		root = "";
	});

	test("create answers a directory and the installed packages; prune removes the others", async () => {
		const h = handle();
		const made = await h.call("autoupdate.bundle.create", { runId: RUN });
		expect(made.dir).toContain(RUN);
		expect(made.packages.length).toBeGreaterThan(0);
		expect(made.packages.find((p) => p.name === "base-files")).toEqual({
			name: "base-files",
			version: "13.8",
		});
		await h.call("autoupdate.bundle.create", { runId: OTHER });
		expect(h.apt.bundles().sort()).toEqual([OTHER, RUN].sort());
		expect(await h.call("autoupdate.bundle.prune", { keep: [RUN] })).toEqual({
			removed: 1,
		});
		expect(h.apt.bundles()).toEqual([RUN]);
	});

	test("it refuses a second bundle with the same run id", async () => {
		const h = handle();
		await h.call("autoupdate.bundle.create", { runId: RUN });
		await expect(
			h.call("autoupdate.bundle.create", { runId: RUN }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("with a bundle root the mock makes the folders there", async () => {
		root = mkdtempSync(join(tmpdir(), "neo-mock-bundles-"));
		const h = handle({ apt: { runMs: 1000, bundleRoot: root } });
		const made = await h.call("autoupdate.bundle.create", { runId: RUN });
		expect(made.dir).toBe(join(root, RUN));
		expect(readdirSync(made.dir).sort()).toEqual([
			"apt-sources.tar.gz",
			"etc.tar.gz",
			"packages.tsv",
		]);
		await h.call("autoupdate.bundle.prune", { keep: [] });
		expect(existsSync(made.dir)).toBe(false);
	});
});

describe("the kernel states of the dev server (NEO_MOCK_APT)", () => {
	const lines = (state: string) =>
		parseKernelLines(mockAptCheckLog(state) ?? "");

	test("a security kernel that waits, one that is held, and a newer kernel of the main archive", () => {
		expect(lines("security-kernel").waiting).toMatchObject([
			{ meta: "linux-image-amd64", held: null },
		]);
		expect(lines("held-kernel").waiting[0]?.held).toContain("/boot has 20 MB");
		expect(lines("newer-kernel")).toMatchObject({
			waiting: [],
			manual: [{ from: "6.12.41-1", to: "6.12.57-1" }],
		});
		// Nothing else waits in any of them, and another name leaves the usual check.
		expect(mockAptCheckLog("newer-kernel")).not.toMatch(/^Inst /m);
		expect(mockAptCheckLog(undefined)).toBeUndefined();
		expect(mockAptCheckLog("nonsense")).toBeUndefined();
	});
});
