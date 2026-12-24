import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AptLogResult,
	type AptStatusResult,
	type AptUnit,
	type AptUnitView,
	AptUpgradeListArgs,
	BundleRunId,
	kernelReleaseOf,
	NeoError,
	parseKernelLines,
	rebootReason,
} from "@neo/shared";

// The apt units of the mock helper (`apt.*`, `system.reboot`): the same shapes and refusals as the real helper, a scripted run
// with a fixture log. A run lasts `runMs` of the mock clock, or until `finish` is called when `manual` is set.

/**
 * What neo-apt-check.service writes on a Debian 13 host with three updates, two of them from the security archive, and a
 * security kernel that `upgrade` keeps back.
 */
export const MOCK_APT_CHECK_LOG = `== update ==
Hit:1 http://deb.debian.org/debian trixie InRelease
Get:2 http://deb.debian.org/debian-security trixie-security InRelease [43.4 kB]
Fetched 43.4 kB in 1s (60.1 kB/s)
Reading package lists...
== simulate ==
NOTE: This is only a simulation!
      apt-get needs root privileges for real execution.
      Keep also in mind that locking is deactivated,
      so don't depend on the relevance to the real current situation!
Reading package lists...
Building dependency tree...
Reading state information...
Calculating upgrade...
The following packages have been kept back:
  linux-image-amd64
The following packages will be upgraded:
  base-files libssl3t64 openssh-server
3 upgraded, 0 newly installed, 0 to remove and 1 not upgraded.
Inst base-files [13.8] (13.8+deb13u1 Debian:13.1/stable [amd64])
Inst libssl3t64 [3.5.1-1] (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64])
Inst openssh-server [1:10.0p1-5] (1:10.0p1-7 Debian:13.1/stable, Debian-Security:13/stable-security [amd64])
Conf base-files (13.8+deb13u1 Debian:13.1/stable [amd64])
Conf libssl3t64 (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64])
Conf openssh-server (1:10.0p1-7 Debian:13.1/stable, Debian-Security:13/stable-security [amd64])
== uris ==
'http://deb.debian.org/debian/pool/main/b/base-files/base-files_13.8%2bdeb13u1_amd64.deb' base-files_13.8+deb13u1_amd64.deb 72560 SHA256:aa
'http://deb.debian.org/debian-security/pool/updates/main/o/openssl/libssl3t64_3.5.1-1%2bdeb13u1_amd64.deb' libssl3t64_3.5.1-1+deb13u1_amd64.deb 2349616 SHA256:bb
'http://deb.debian.org/debian/pool/main/o/openssh/openssh-server_1%3a10.0p1-7_amd64.deb' openssh-server_1%3a10.0p1-7_amd64.deb 604160 SHA256:cc
== kernel ==
neo-kernel-waiting: linux-image-amd64 6.12.41-1 6.12.43-1 linux-image-6.12.43+deb13-amd64
== end ==
`;

/** The check of a host where nothing but a kernel waits: `upgrade` keeps it back, so no package is listed. */
const kernelOnlyLog = (...lines: string[]): string => `== update ==
Reading package lists...
== simulate ==
Reading package lists...
Building dependency tree...
Reading state information...
Calculating upgrade...
The following packages have been kept back:
  linux-image-amd64
0 upgraded, 0 newly installed, 0 to remove and 1 not upgraded.
== uris ==
== kernel ==
${lines.join("\n")}
== end ==
`;

const SECURITY_KERNEL =
	"neo-kernel-waiting: linux-image-amd64 6.12.41-1 6.12.43-1 linux-image-6.12.43+deb13-amd64";

/**
 * The states of the kernel lines, for the screens of the dev server (`NEO_MOCK_APT`): a security kernel alone, one that is
 * held, and a newer kernel of Debian's main archive. Anything else: the usual check (`MOCK_APT_CHECK_LOG`).
 */
export function mockAptCheckLog(state: string | undefined): string | undefined {
	if (state === "security-kernel") return kernelOnlyLog(SECURITY_KERNEL);
	if (state === "held-kernel")
		return kernelOnlyLog(
			SECURITY_KERNEL,
			"neo-kernel-held: linux-image-amd64 /boot has 20 MB free and the new kernel needs about 150 MB. Make room first (sudo apt autoremove removes old kernels).",
		);
	if (state === "newer-kernel")
		return kernelOnlyLog(
			"neo-kernel-manual: linux-image-amd64 6.12.41-1 6.12.57-1",
		);
	return undefined;
}

const MOCK_UPGRADE_LOG = `Reading package lists...
Building dependency tree...
Calculating upgrade...
3 upgraded, 0 newly installed, 0 to remove and 1 not upgraded.
Need to get 3026336 B of archives.
Setting up base-files (13.8+deb13u1) ...
Setting up libssl3t64:amd64 (3.5.1-1+deb13u1) ...
Setting up openssh-server (1:10.0p1-7) ...
`;

/** What the mock host has installed (a few packages: the bundle lists them, `dpkg-query` style). */
const MOCK_INSTALLED = [
	{ name: "base-files", version: "13.8" },
	{ name: "curl", version: "8.14.1-1" },
	{ name: "libssl3t64", version: "3.5.1-1" },
	{ name: "linux-image-amd64", version: "6.12.41-1" },
	{ name: "openssh-server", version: "1:10.0p1-5" },
	{ name: "systemd", version: "257.7-1" },
];

export interface MockAptOptions {
	/** How long a run lasts on the mock clock (default 1500 ms). */
	runMs?: number;
	/** A run ends only when `finish` is called. */
	manual?: boolean;
	/** The log of the check (default: `MOCK_APT_CHECK_LOG`). */
	checkLog?: string;
	/** The host does not have needrestart (the unit prints `NEEDRESTART-MISSING`). */
	needrestartMissing?: boolean;
	/** Where `autoupdate.bundle.create` makes a folder per run (default: nothing is written, the bundles are only listed). */
	bundleRoot?: string;
}

export interface MockApt {
	call(op: string, args: unknown): unknown;
	/** Ends the running unit now, with a result (a test of the failure paths). */
	finish(unit: AptUnit, ok: boolean, log?: string): void;
	setCheckLog(text: string): void;
	/** Every unit start so far, `check`, `upgrade`, `simulate`, `security-on`, `security-off`, in order. */
	starts(): AptUnit[];
	rebootCalls(): number;
	/** Pretend a unit was running when "neo" restarted (it is `running` with this invocation). */
	forceRunning(unit: AptUnit): void;
	/** Whether the mock host has the security-updates file (the last security.set that succeeded). */
	securityEnabled(): boolean;
	/** The packages of `/run/reboot-required.pkgs` (an upgrade that succeeded leaves one). */
	rebootPackages(): string[];
	/** `uname -r`: the installed kernel once the host was rebooted, the old one before. */
	kernelRelease(): string;
	clearReboot(): void;
	/** The package lists that `apt.upgrade.list` installed, in order (a run that failed installed nothing). */
	installedLists(): string[][];
	/** The services that `apt.needrestart.restart` restarted so far. */
	restartedServices(): string[];
	/** The services that need a restart now (what `needrestart -r l` would list). */
	setServices(names: string[]): void;
	/** The run ids of the bundles that exist. */
	bundles(): string[];
}

interface Run {
	invocation: string;
	startedAt: number;
	endedAt: number | null;
	ok: boolean | null;
	log: string;
	/** The package list of an `upgrade-list` run. */
	list?: string[];
}

/** What `needrestart -r a` leaves alone: Debian's `override_rc` defaults (a few of them) and neo's own units. */
const NEEDRESTART_KEEPS =
	/^(neo|dbus|docker|libvirt|systemd-logind|getty@|user@)/;

const UNITS: AptUnit[] = [
	"check",
	"upgrade",
	"simulate",
	"security-on",
	"security-off",
	"upgrade-list",
	"needrestart",
	"restart-services",
];

export function createMockApt(
	opts: MockAptOptions,
	now: () => number,
): MockApt {
	const runMs = opts.runMs ?? 1500;
	let checkLog = opts.checkLog ?? MOCK_APT_CHECK_LOG;
	const runs = new Map<AptUnit, Run>();
	const started: AptUnit[] = [];
	let counter = 0;
	let reboots = 0;

	let securityOn = false;
	let rebootPackages: string[] = [];
	/** The release of the last kernel a run installed: it runs after a reboot. */
	let installedKernel: string | null = null;
	/** A check has ended well: the helper only upgrades what the last check listed. */
	let checkDone = false;
	const installed: string[][] = [];
	let services: string[] = [];
	const restarted: string[] = [];
	const bundles = new Map<string, string>();
	/** What a run that ended well leaves behind: the file of the security toggle, the reboot flag of an upgrade. */
	const markDone = (unit: AptUnit, ok: boolean, run?: Run) => {
		if (!ok) return;
		if (unit === "check") checkDone = true;
		if (unit === "security-on") securityOn = true;
		if (unit === "security-off") securityOn = false;
		if (unit === "upgrade") rebootPackages = ["linux-image-6.12.43-amd64"];
		if (unit === "upgrade-list" && run?.list) {
			installed.push([...run.list]);
			// A new kernel, systemd or libc6 leaves the reboot flag; a new libssl makes nginx need a restart.
			const images = parseKernelLines(run.log).installed.map((k) => k.image);
			if (images[0]) installedKernel = kernelReleaseOf(images[0]);
			for (const name of [...run.list, ...images]) {
				if (rebootReason(name) && !rebootPackages.includes(name))
					rebootPackages = [...rebootPackages, name];
				if (name.startsWith("libssl") && !services.includes("nginx.service"))
					services = [...services, "nginx.service"];
			}
		}
		if (unit === "restart-services") {
			// needrestart (without -b) keeps to its own override_rc rules: Debian's defaults and neo's conf.d/neo.conf
			const kept = services.filter((s) => NEEDRESTART_KEEPS.test(s));
			restarted.push(...services.filter((s) => !kept.includes(s)));
			services = kept;
		}
	};
	const settle = () => {
		if (opts.manual) return;
		for (const [unit, run] of runs.entries())
			if (run.ok === null && now() - run.startedAt >= runMs) {
				run.ok = true;
				run.endedAt = run.startedAt + runMs;
				markDone(unit, true, run);
			}
	};
	const logFor = (unit: AptUnit): string => {
		if (unit === "check") return checkLog;
		if (unit === "upgrade" || unit === "simulate") return MOCK_UPGRADE_LOG;
		if (unit === "security-on")
			return "Setting up unattended-upgrades (2.12) ...\n";
		if (unit === "upgrade-list") return MOCK_UPGRADE_LOG;
		if (unit === "needrestart") {
			if (opts.needrestartMissing) return "NEEDRESTART-MISSING\n";
			const kernel = rebootPackages.some((p) => p.startsWith("linux-image"));
			return [
				"NEEDRESTART-VER: 3.8",
				"NEEDRESTART-KCUR: 6.12.41-amd64",
				`NEEDRESTART-KSTA: ${kernel ? 3 : 1}`,
				...services.map((s) => `NEEDRESTART-SVC: ${s}`),
				"",
			].join("\n");
		}
		if (unit === "restart-services") return "Restarting services...\n";
		return "";
	};
	/** The names the last check lists (the `Inst` lines of its simulation). */
	const checkedNames = (): Set<string> =>
		new Set([...checkLog.matchAll(/^Inst (\S+)/gm)].map((m) => m[1] as string));
	const viewOf = (unit: AptUnit): AptUnitView => {
		const run = runs.get(unit);
		if (!run)
			return {
				state: "idle",
				invocation: null,
				startedAt: null,
				endedAt: null,
				exitStatus: null,
			};
		return {
			state: run.ok === null ? "running" : run.ok ? "succeeded" : "failed",
			invocation: run.invocation,
			startedAt: run.startedAt,
			endedAt: run.endedAt,
			exitStatus: run.ok === null ? null : run.ok ? 0 : 100,
		};
	};
	const status = (): AptStatusResult => {
		settle();
		return {
			units: Object.fromEntries(
				UNITS.map((u) => [u, viewOf(u)]),
			) as AptStatusResult["units"],
		};
	};
	const anyRunning = () => UNITS.some((u) => viewOf(u).state === "running");
	/** What the kernel step of the list script prints when the last check had a security kernel that can be installed. */
	const kernelLog = (): string =>
		[
			"neo-kernel-begin",
			...parseKernelLines(checkLog)
				.waiting.filter((k) => k.held === null)
				.map((k) => `neo-kernel-installed: ${k.meta} ${k.to} ${k.image}`),
			"",
		].join("\n");
	const start = (unit: AptUnit, list?: string[], securityKernel = false) => {
		settle();
		if (anyRunning())
			throw new NeoError("CONFLICT", "An update run is already in progress");
		counter += 1;
		started.push(unit);
		const run: Run = {
			invocation: counter.toString(16).padStart(32, "0"),
			startedAt: now(),
			endedAt: null,
			ok: null,
			log: securityKernel ? `${logFor(unit)}${kernelLog()}` : logFor(unit),
			...(list ? { list } : {}),
		};
		runs.set(unit, run);
		return { ok: true as const, invocation: run.invocation };
	};

	const bundleCreate = (runId: string) => {
		if (!BundleRunId.safeParse(runId).success)
			throw new NeoError("INVALID", "Not a run id");
		if (bundles.has(runId))
			throw new NeoError("CONFLICT", "That bundle exists already");
		const dir = join(opts.bundleRoot ?? "/var/lib/neo-apt/auto-update", runId);
		if (opts.bundleRoot) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			for (const file of ["etc.tar.gz", "apt-sources.tar.gz"])
				writeFileSync(join(dir, file), "mock");
			writeFileSync(
				join(dir, "packages.tsv"),
				`${MOCK_INSTALLED.map((p) => `${p.name}\t${p.version}\tamd64`).join("\n")}\n`,
			);
		}
		bundles.set(runId, dir);
		return { dir, packages: MOCK_INSTALLED.map((p) => ({ ...p })) };
	};

	const bundlePrune = (keep: string[]) => {
		let removed = 0;
		for (const [runId, dir] of [...bundles.entries()]) {
			if (keep.includes(runId)) continue;
			if (opts.bundleRoot && existsSync(dir))
				rmSync(dir, { recursive: true, force: true });
			bundles.delete(runId);
			removed += 1;
		}
		return { removed };
	};

	return {
		call(op, args) {
			if (op === "apt.check") return start("check");
			if (op === "apt.upgrade")
				return start(
					(args as { mode: string }).mode === "apply" ? "upgrade" : "simulate",
				);
			if (op === "apt.security.set")
				return start(
					(args as { enabled: boolean }).enabled
						? "security-on"
						: "security-off",
				);
			if (op === "apt.upgrade.list") {
				const parsed = AptUpgradeListArgs.safeParse(args);
				if (!parsed.success)
					throw new NeoError("INVALID", "Not a list of package names");
				settle();
				if (!checkDone)
					throw new NeoError("INVALID", "Check for updates first");
				const known = checkedNames();
				const unknown = parsed.data.packages.find((n) => !known.has(n));
				if (unknown !== undefined)
					throw new NeoError("INVALID", `${unknown} is not in the last check`);
				return start(
					"upgrade-list",
					parsed.data.packages,
					parsed.data.securityKernel,
				);
			}
			if (op === "apt.needrestart.list") return start("needrestart");
			if (op === "apt.needrestart.restart") return start("restart-services");
			if (op === "autoupdate.bundle.create")
				return bundleCreate((args as { runId: string }).runId);
			if (op === "autoupdate.bundle.prune")
				return bundlePrune((args as { keep: string[] }).keep);
			if (op === "apt.status") return status();
			if (op === "apt.log") {
				status();
				const unit = (args as { unit: AptUnit }).unit;
				const run = runs.get(unit);
				return {
					text: run?.ok === null && !opts.manual ? "" : (run?.log ?? ""),
					truncated: false,
				} satisfies AptLogResult;
			}
			if (op === "system.reboot") {
				settle();
				if (anyRunning())
					throw new NeoError(
						"CONFLICT",
						"An update run is already in progress",
					);
				reboots += 1;
				return { ok: true as const };
			}
			throw new Error(`not an apt operation: ${op}`);
		},
		finish(unit, ok, log) {
			const run = runs.get(unit);
			if (!run) throw new Error(`mock apt: ${unit} never started`);
			run.ok = ok;
			run.endedAt = now();
			if (log !== undefined) run.log = log;
			markDone(unit, ok, run);
		},
		installedLists() {
			settle();
			return installed.map((l) => [...l]);
		},
		restartedServices() {
			settle();
			return [...restarted];
		},
		setServices(names) {
			services = [...names];
		},
		bundles: () => [...bundles.keys()],
		securityEnabled: () => securityOn,
		rebootPackages() {
			settle();
			return [...rebootPackages];
		},
		clearReboot() {
			rebootPackages = [];
		},
		setCheckLog(text) {
			checkLog = text;
		},
		starts: () => [...started],
		kernelRelease: () =>
			reboots > 0 && installedKernel ? installedKernel : "6.12.41+deb13-amd64",
		rebootCalls: () => reboots,
		forceRunning(unit) {
			counter += 1;
			runs.set(unit, {
				invocation: counter.toString(16).padStart(32, "0"),
				startedAt: now(),
				endedAt: null,
				ok: null,
				log: logFor(unit),
			});
		},
	};
}
