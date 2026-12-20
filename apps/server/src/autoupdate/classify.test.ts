import { type AptPackage, workloadReason } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { classifyHost, parseHeldBack, parseNeedrestart } from "./classify.js";

const pkg = (name: string, security = false): AptPackage => ({
	name,
	from: "1.0",
	to: "1.1",
	origin: security
		? "Debian-Security:13/stable-security"
		: "Debian:13.1/stable",
	security,
	sizeBytes: 1000,
	restarts: workloadReason(name),
});

const open = { scope: "all", allowRestart: false, allowReboot: false } as const;

const names = (list: AptPackage[]) => list.map((p) => p.name);

describe("parseHeldBack", () => {
	test("reads the neo-held-back lines of the upgrade script, once per package, and ignores everything else", () => {
		const log = [
			"Reading package lists...",
			"neo-held-back: libpam-systemd needs systemd",
			"neo-held-back: libnss-systemd needs libsystemd-shared,systemd",
			"neo-held-back: bad because it would remove a package",
			"some text neo-held-back: x needs y",
			"neo-held-back: Not-A-Name needs systemd",
			"neo-held-back: libpam-systemd needs systemd",
			"neo-nothing-installed",
		].join("\n");
		expect(parseHeldBack(log)).toEqual({
			parts: [
				{ name: "libpam-systemd", needs: ["systemd"], because: null },
				{
					name: "libnss-systemd",
					needs: ["libsystemd-shared", "systemd"],
					because: null,
				},
				{
					name: "bad",
					needs: [],
					because: "it would remove a package",
				},
			],
			nothingInstalled: true,
		});
	});

	test("a log without the lines holds nothing back", () => {
		expect(parseHeldBack("3 upgraded, 0 newly installed\n")).toEqual({
			parts: [],
			nothingInstalled: false,
		});
	});
});

describe("classifyHost", () => {
	test("scope security keeps only security packages; the others are held as `scope`", () => {
		const out = classifyHost(
			[pkg("curl", true), pkg("tzdata"), pkg("base-files")],
			{ ...open, scope: "security" },
		);
		expect(names(out.allowed)).toEqual(["curl"]);
		expect(out.held).toHaveLength(1);
		expect(out.held[0]).toMatchObject({ reason: "scope" });
		expect(out.held[0]?.what).toContain("2 packages");
		expect(out.held[0]?.detail).toContain("tzdata");
		expect(out.held[0]?.detail).toContain("base-files");
		expect(out.held[0]?.detail).toContain(
			"Not a security update; the scope is security only",
		);
	});

	test("scope all keeps everything in scope", () => {
		const out = classifyHost([pkg("curl", true), pkg("tzdata")], open);
		expect(names(out.allowed)).toEqual(["curl", "tzdata"]);
		expect(out.held).toEqual([]);
	});

	test("docker-ce is held as `restart` without allowRestart and allowed with it", () => {
		const without = classifyHost([pkg("docker-ce")], open);
		expect(without.allowed).toEqual([]);
		expect(without.held).toEqual([
			expect.objectContaining({ what: "docker-ce", reason: "restart" }),
		]);
		const withRestart = classifyHost([pkg("docker-ce")], {
			...open,
			allowRestart: true,
		});
		expect(names(withRestart.allowed)).toEqual(["docker-ce"]);
		expect(withRestart.held).toEqual([]);
		expect(names(withRestart.restart)).toEqual(["docker-ce"]);
		expect(withRestart.reboot).toEqual([]);
	});

	test("a kernel package is held whatever the settings: kernels stay a manual update (review-4 I-1)", () => {
		for (const name of [
			"linux-image-amd64",
			"linux-image-6.12.43-amd64",
			"linux-headers-amd64",
			"linux-headers-6.12.43-amd64",
			"linux-headers-6.12.43-common",
			"linux-modules-6.12.43-amd64",
		])
			for (const settings of [
				open,
				{ ...open, allowRestart: true },
				{ ...open, allowReboot: true },
				{ ...open, allowRestart: true, allowReboot: true },
			]) {
				const out = classifyHost([pkg(name)], settings);
				const why = `${name} ${JSON.stringify(settings)}`;
				expect(out.allowed, why).toEqual([]);
				expect(out.held, why).toEqual([
					expect.objectContaining({
						what: name,
						reason: "approval",
						detail: expect.stringMatching(/Kernel updates stay manual/),
					}),
				]);
				expect(out.reboot, why).toEqual([]);
				expect(out.restart, why).toEqual([]);
			}
	});

	test("a kernel next to other packages holds only itself; names that only start like a kernel's are not held", () => {
		const out = classifyHost(
			[pkg("linux-image-amd64"), pkg("curl"), pkg("linux-libc-dev")],
			{ ...open, allowReboot: true },
		);
		expect(names(out.allowed)).toEqual(["curl", "linux-libc-dev"]);
		expect(out.held).toEqual([
			expect.objectContaining({ what: "linux-image-amd64" }),
		]);
	});

	test("systemd needs both opt-ins", () => {
		for (const settings of [
			open,
			{ ...open, allowRestart: true },
			{ ...open, allowReboot: true },
		]) {
			const out = classifyHost([pkg("systemd")], settings);
			expect(out.allowed, JSON.stringify(settings)).toEqual([]);
			expect(out.held).toHaveLength(1);
		}
		const both = classifyHost([pkg("systemd"), pkg("systemd-sysv")], {
			...open,
			allowRestart: true,
			allowReboot: true,
		});
		expect(names(both.allowed)).toEqual(["systemd", "systemd-sysv"]);
		expect(names(both.restart)).toEqual(["systemd", "systemd-sysv"]);
		expect(names(both.reboot)).toEqual(["systemd", "systemd-sysv"]);
	});

	// I-H1: the packages of one source package depend on each other with (= version). A held systemd must take them with it,
	// or the simulation of the rest pulls systemd in and the run fails.
	const SYSTEMD_FAMILY = [
		"systemd",
		"systemd-sysv",
		"libsystemd0",
		"libsystemd-shared",
		"libpam-systemd",
		"libnss-systemd",
		"udev",
		"libudev1",
	];
	const security = (list: string[]) => list.map((n) => pkg(n, true));

	test("I-H1: the systemd family is held together with systemd, under the same conditions", () => {
		const all = [...SYSTEMD_FAMILY, "curl", "libssl3t64"];
		for (const settings of [
			open,
			{ ...open, allowRestart: true },
			{ ...open, allowReboot: true },
		]) {
			const out = classifyHost(security(all), settings);
			expect(names(out.allowed), JSON.stringify(settings)).toEqual([
				"curl",
				"libssl3t64",
			]);
			expect(out.held.map((h) => h.what).sort()).toEqual(
				[...SYSTEMD_FAMILY].sort(),
			);
		}
		const both = classifyHost(security(all), {
			...open,
			allowRestart: true,
			allowReboot: true,
		});
		expect(names(both.allowed)).toEqual(all);
		expect(both.held).toEqual([]);
	});

	test("I-H1: libc6 takes its exact-version siblings with it", () => {
		const out = classifyHost(
			security(["libc6", "libc6-i386", "libc6-dev", "curl"]),
			open,
		);
		expect(names(out.allowed)).toEqual(["curl"]);
		expect(out.held.map((h) => [h.what, h.reason])).toEqual([
			["libc6", "reboot"],
			["libc6-i386", "reboot"],
			["libc6-dev", "reboot"],
		]);
	});

	test("libc6 is reboot class", () => {
		expect(classifyHost([pkg("libc6")], open).held[0]).toMatchObject({
			what: "libc6",
			reason: "reboot",
		});
		expect(
			names(
				classifyHost([pkg("libc6")], { ...open, allowReboot: true }).allowed,
			),
		).toEqual(["libc6"]);
	});

	test("a plain curl is always allowed (in scope)", () => {
		const out = classifyHost([pkg("curl")], open);
		expect(names(out.allowed)).toEqual(["curl"]);
		expect(out.restart).toEqual([]);
		expect(out.reboot).toEqual([]);
	});

	test("the scope check comes before the classes: a held non-security docker-ce is held for the scope", () => {
		const out = classifyHost([pkg("docker-ce")], {
			...open,
			scope: "security",
			allowRestart: true,
		});
		expect(out.allowed).toEqual([]);
		expect(out.held[0]).toMatchObject({ reason: "scope" });
		expect(out.restart).toEqual([]);
	});

	test("the held detail names why, and stays within the limit", () => {
		const out = classifyHost(
			Array.from({ length: 400 }, (_, i) => pkg(`some-package-${i}`)),
			{ ...open, scope: "security" },
		);
		expect(out.held[0]?.detail.length).toBeLessThanOrEqual(500);
		expect(out.held[0]?.what.length).toBeLessThanOrEqual(300);
	});
});

describe("parseNeedrestart", () => {
	test("a host without needrestart", () => {
		expect(parseNeedrestart("NEEDRESTART-MISSING\n")).toEqual({
			missing: true,
			services: [],
			kernel: false,
		});
	});

	test("two services", () => {
		const log = `NEEDRESTART-VER: 3.8
NEEDRESTART-KCUR: 6.12.41-amd64
NEEDRESTART-KSTA: 1
NEEDRESTART-SVC: nginx.service
NEEDRESTART-SVC: cron.service
NEEDRESTART-SVC: nginx.service
`;
		expect(parseNeedrestart(log)).toEqual({
			missing: false,
			services: ["nginx.service", "cron.service"],
			kernel: false,
		});
	});

	test("a kernel update that is pending (state 2 or 3)", () => {
		expect(
			parseNeedrestart("NEEDRESTART-VER: 3.8\nNEEDRESTART-KSTA: 3\n").kernel,
		).toBe(true);
		expect(
			parseNeedrestart("NEEDRESTART-VER: 3.8\nNEEDRESTART-KSTA: 2\n").kernel,
		).toBe(true);
		expect(
			parseNeedrestart("NEEDRESTART-VER: 3.8\nNEEDRESTART-KSTA: 1\n").kernel,
		).toBe(false);
		expect(
			parseNeedrestart("NEEDRESTART-VER: 3.8\nNEEDRESTART-KSTA: 0\n").kernel,
		).toBe(false);
	});

	test("an empty log", () => {
		expect(parseNeedrestart("")).toEqual({
			missing: false,
			services: [],
			kernel: false,
		});
	});

	test("a line that is not a service name is dropped (the log is text of another program)", () => {
		const out = parseNeedrestart(
			"NEEDRESTART-SVC: ok.service\nNEEDRESTART-SVC: rm -rf /\nNEEDRESTART-SVC: ../x.service\nNEEDRESTART-SVC: \nNEEDRESTART-SVC: a b.service\n",
		);
		expect(out.services).toEqual(["ok.service"]);
	});
});
