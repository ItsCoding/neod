import {
	type AptCheckResult,
	type AptKernelUpdate,
	type AptPackage,
	type AptRun,
	DEFAULT_AUTO_UPDATE,
	type HeldPart,
	type KernelHold,
	kernelHoldText,
	type MachineState,
	type RunStep,
	resolveSettings,
	type SafetyRef,
	workloadReason,
} from "@neo/shared";
import { describe, expect, test, vi } from "vitest";
import { startRig } from "../../test/start-rig.js";
import { underKernelHold } from "./attention.js";
import {
	createHostPipeline,
	createHostSettle,
	type HostPipelineDeps,
} from "./host-pipeline.js";
import type { PipelineResult, RunRecorder } from "./service.js";
import type { ItemRow, RunRow } from "./store.js";

const pkg = (name: string, security = true): AptPackage => ({
	name,
	from: "1.0",
	to: "1.1",
	origin: security
		? "Debian-Security:13/stable-security"
		: "Debian:13.1/stable",
	security,
	sizeBytes: 100,
	restarts: workloadReason(name),
});

const NEEDRESTART_NONE = "NEEDRESTART-VER: 3.8\nNEEDRESTART-KSTA: 1\n";
const RUN_ID = "6f1c1d0e-5b7a-4c1e-9d55-0a1b2c3d4e5f";
const BUNDLE_DIR = `/var/lib/neo-apt/auto-update/${RUN_ID}`;

interface Opts {
	packages?: AptPackage[];
	/** The security kernels the check names. */
	kernels?: AptKernelUpdate[];
	/** `uname -r` of the host. */
	kernelRelease?: string;
	/** Why the host must not reboot by itself because of `/boot`. */
	kernelHold?: KernelHold | null;
	/** The answers of one hold after the other (the last one repeats). */
	kernelHolds?: (KernelHold | null)[];
	/** The newer kernels of the main archive the check names. */
	manualKernels?: AptCheckResult["manualKernels"];
	/** The encrypted state is configured. */
	stateLocked?: boolean;
	overrides?: Parameters<typeof resolveSettings>[2];
	installState?: "succeeded" | "failed";
	installSummary?: string;
	/** The log of the install run (what the script printed). */
	installLog?: string;
	needrestart?: string;
	/** What needrestart lists after the restart ran (default: nothing, the restart worked). */
	needrestartAfter?: string;
	needrestartThrows?: Error;
	/** The look at needrestart after the restart fails. */
	needrestartAfterThrows?: Error;
	restartState?: "succeeded" | "failed";
	rebootRequired?: boolean;
	running?: string[];
	/** The machines that do not stop in time (they are still shutting down when the run gives up on them). */
	stubborn?: string[];
	/** Of the stubborn machines: the ones that do finish shutting down a little later (after the run was cancelled). */
	lateStop?: string[];
	/** The run is cancelled while it waits for the machines to stop. */
	abortDuringStop?: boolean;
	/** Powering these off fails. */
	forceOffFails?: string[];
	/** So many looks find Debian's own package run at work. */
	packageRuns?: number;
	/** The answers of `rebootBlocker`, one per call (the last one repeats); default: never blocked. */
	rebootBlockers?: (string | null)[];
	/** The run is cancelled while `rebootBlocker` answers the n-th time (1-based). */
	abortOnBlocker?: number;
	bundleThrows?: Error;
	checkThrows?: Error;
	rebootThrows?: Error;
	/** Why a reboot cannot start now (an apt run or a backup is going). */
	rebootBlocked?: string;
	/** The boot id of the host (`/proc/sys/kernel/random/boot_id`). */
	bootId?: string;
	/** Machines that cannot be started again. */
	startFails?: string[];
	prior?: string[];
	recheckThrows?: Error;
	/** Reading the log of the install run fails. */
	logThrows?: Error;
}

function rig(o: Opts = {}) {
	const calls: string[] = [];
	const steps: {
		name: string;
		state: RunStep["state"];
		detail: string | null;
	}[] = [];
	const held: HeldPart[] = [];
	const safety: SafetyRef[] = [];
	const abort = new AbortController();
	const rec: RunRecorder = {
		async step(name, fn) {
			const s = {
				name,
				state: "running" as RunStep["state"],
				detail: null as string | null,
			};
			steps.push(s);
			try {
				const r = await fn({
					detail: (t) => {
						s.detail = t;
					},
					job: () => {},
				});
				s.state = "done";
				return r;
			} catch (e) {
				s.state = "failed";
				s.detail = e instanceof Error ? e.message : String(e);
				throw e;
			}
		},
		skip: (name, detail) => steps.push({ name, state: "skipped", detail }),
		leave: (name, detail) => steps.push({ name, state: "running", detail }),
		log: () => {},
		held: (p) => held.push(p),
		safety: (r) => {
			if (r) safety.push(r);
		},
	};
	const live = new Set(o.running ?? []);
	let blockerCalls = 0;
	let packageLooks = 0;
	const packages = o.packages ?? [pkg("curl"), pkg("tzdata", false)];
	const check: AptCheckResult = {
		checkedAt: 1,
		packages,
		keptBack: [],
		downloadBytes: null,
		...(o.kernels ? { kernels: o.kernels } : {}),
		...(o.manualKernels ? { manualKernels: o.manualKernels } : {}),
	};
	let holdCalls = 0;
	let checks = 0;
	let listings = 0;
	let runCounter = 0;
	const runs = new Map<string, AptRun>();
	const run = (kind: AptRun["kind"], state: AptRun["state"], summary = "") => {
		runCounter += 1;
		const r: AptRun = {
			id: `run${runCounter}`,
			kind,
			state,
			startedAt: 1,
			endedAt: 2,
			exitStatus: null,
			actor: null,
			summary,
		};
		runs.set(r.id, r);
		return r;
	};
	const deps: HostPipelineDeps = {
		apt: {
			checkAndWait: async () => {
				checks += 1;
				calls.push("check");
				if (checks > 1 && o.recheckThrows) throw o.recheckThrows;
				if (o.checkThrows) throw o.checkThrows;
				return check;
			},
			upgradeList: async (_actor, names, more) => {
				calls.push(
					`install ${names.join(",")}${more?.securityKernel ? " +kernel" : ""}`,
				);
				return run(
					"upgrade-list",
					o.installState ?? "succeeded",
					o.installSummary ?? "2 packages upgraded",
				);
			},
			needrestartList: async () => {
				calls.push("needrestart");
				listings += 1;
				if (listings > 1) {
					if (o.needrestartAfterThrows) throw o.needrestartAfterThrows;
					return o.needrestartAfter ?? NEEDRESTART_NONE;
				}
				if (o.needrestartThrows) throw o.needrestartThrows;
				return o.needrestart ?? NEEDRESTART_NONE;
			},
			restartServices: async () => {
				calls.push("restart-services");
				return run(
					"restart-services",
					o.restartState ?? "succeeded",
					"Services restarted",
				);
			},
			waitRun: async (id) => runs.get(id) as AptRun,
			run: async (id) => {
				const r = runs.get(id) as AptRun;
				if (o.logThrows && r.kind === "upgrade-list") throw o.logThrows;
				return {
					...r,
					log: r.kind === "upgrade-list" ? (o.installLog ?? "") : "",
				};
			},
		},
		helper: {
			call: (async (op: string, args: unknown) => {
				if (op === "autoupdate.bundle.create") {
					calls.push("bundle");
					if (o.bundleThrows) throw o.bundleThrows;
					return {
						dir: BUNDLE_DIR,
						packages: [
							{ name: "curl", version: "1.0" },
							{ name: "tzdata", version: "1.0" },
							{ name: "bash", version: "5.2" },
						],
					};
				}
				if (op === "autoupdate.bundle.prune") {
					calls.push(`prune ${(args as { keep: string[] }).keep.length}`);
					return { removed: 0 };
				}
				throw new Error(`unexpected helper op ${op}`);
			}) as never,
		},
		backupDb: async (id) => {
			calls.push("db-copy");
			return `/var/lib/neo/auto-update/db/${id}.db`;
		},
		priorBundles: () => o.prior ?? [],
		machines: {
			running: () => [...live],
			power: async (name, action) => {
				calls.push(`power ${action} ${name}`);
				if (action === "start") {
					if ((o.startFails ?? []).includes(name))
						throw new Error("cannot start");
					live.add(name);
				} else if (action === "forceOff") {
					if ((o.forceOffFails ?? []).includes(name))
						throw new Error("cannot power off");
					live.delete(name);
				} else if (!(o.stubborn ?? []).includes(name)) live.delete(name);
			},
		},
		packageRun: async () => {
			packageLooks += 1;
			return packageLooks <= (o.packageRuns ?? 0)
				? "Debian is installing its daily updates"
				: null;
		},
		rebootBlocker: async () => {
			calls.push("reboot-blocker");
			blockerCalls += 1;
			if (o.abortOnBlocker === blockerCalls) abort.abort();
			if (o.rebootBlockers)
				return (
					o.rebootBlockers[
						Math.min(blockerCalls, o.rebootBlockers.length) - 1
					] ?? null
				);
			return o.rebootBlocked ?? null;
		},
		waitStopped: async (name, _timeoutMs, signal) => {
			calls.push(`wait-stopped ${name}`);
			const own = signal === abort.signal;
			if (own && o.abortDuringStop) abort.abort();
			// a late stopper is gone when someone other than the run's own wait looks again
			if (!own && (o.lateStop ?? []).includes(name)) live.delete(name);
			return !live.has(name);
		},
		sleep: async () => {
			calls.push("sleep");
		},
		reboot: async () => {
			calls.push("reboot");
			if (o.rebootThrows) throw o.rebootThrows;
		},
		rebootRequired: () => ({
			required: o.rebootRequired ?? false,
			packages: [],
		}),
		bootId: () => o.bootId ?? null,
		kernelRelease: () => o.kernelRelease ?? "6.12.38+deb13-amd64",
		kernelHold: () => {
			holdCalls += 1;
			const holds = o.kernelHolds;
			return holds
				? (holds[Math.min(holdCalls, holds.length) - 1] ?? null)
				: (o.kernelHold ?? null);
		},
		...(o.stateLocked ? { stateLocked: () => true } : {}),
		audit: (action, target) => calls.push(`audit ${action} ${target}`),
	};
	const pipeline = createHostPipeline(deps);
	const item = { id: "i1", kind: "host", ref: "host", name: "Host" } as ItemRow;
	const settings = (over: Parameters<typeof resolveSettings>[2] = {}) =>
		resolveSettings(
			"host",
			DEFAULT_AUTO_UPDATE,
			{ mode: "auto", ...over },
			{ autoSupported: true },
		);
	const go = (): Promise<PipelineResult> =>
		pipeline({
			item,
			settings: settings(o.overrides),
			runId: RUN_ID,
			rec,
			signal: abort.signal,
		});
	return { go, calls, steps, held, safety, abort, deps };
}

describe("the host pipeline", () => {
	test("no updates waiting: nothing, and nothing is saved or installed", async () => {
		const t = rig({ packages: [] });
		const out = await t.go();
		expect(out.outcome).toBe("nothing");
		expect(t.calls).toEqual(["check"]);
		expect(t.safety).toEqual([]);
	});

	test("everything held: held with the parts, no bundle, no install", async () => {
		const t = rig({
			packages: [pkg("docker-ce"), pkg("linux-image-amd64")],
		});
		const out = await t.go();
		expect(out.outcome).toBe("held");
		expect(t.held.map((h) => [h.what, h.reason])).toEqual([
			["docker-ce", "restart"],
			["linux-image-amd64", "approval"],
		]);
		expect(t.calls).toEqual(["check"]);
		expect(t.safety).toEqual([]);
		expect(out.hold).toBeUndefined();
	});

	test("updates that are only outside the scope are `nothing`, not a waiting part", async () => {
		const t = rig({
			packages: [pkg("tzdata", false), pkg("base-files", false)],
		});
		const out = await t.go();
		expect(out.outcome).toBe("nothing");
		expect(out.summary).toMatch(/2 .*outside the scope/);
		expect(t.held).toEqual([]);
		expect(t.calls).toEqual(["check"]);
	});

	test("success without a restart or a reboot: updated, the bundle is the safety copy, the versions are in the detail", async () => {
		const t = rig();
		const out = await t.go();
		expect(out).toMatchObject({ outcome: "updated" });
		expect(out.rebootWaiting).toBeUndefined();
		expect(t.safety).toEqual([
			{
				kind: "host-bundle",
				dir: BUNDLE_DIR,
				dbCopy: `/var/lib/neo/auto-update/db/${RUN_ID}.db`,
			},
		]);
		// only the allowed packages are installed (the scope is security)
		expect(t.calls).toEqual([
			"check",
			"bundle",
			"db-copy",
			"prune 1",
			"install curl",
			"needrestart",
			"check",
		]);
		const bundle = t.steps.find((s) => s.name === "Bundle");
		expect(bundle?.detail).toContain("curl 1.0");
		expect(bundle?.detail).not.toContain("bash 5.2");
		expect(bundle?.detail).not.toContain("tzdata");
		expect(t.held).toEqual([]);
	});

	test("the newest four earlier bundles stay with the new one", async () => {
		const t = rig({ prior: ["a", "b", "c", "d", "e", "f"] });
		await t.go();
		expect(t.calls).toContain("prune 5");
	});

	test("a bundle that cannot be made stops the run before anything is installed", async () => {
		const t = rig({ bundleThrows: new Error("disk full") });
		const out = await t.go();
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(out.summary).toContain("disk full");
		expect(out.summary).toMatch(/nothing was installed/i);
		expect(t.calls.some((c) => c.startsWith("install"))).toBe(false);
	});

	test("a failed install: failed, the bundle is named, a downgrade is manual, and the run stops", async () => {
		const t = rig({
			installState: "failed",
			installSummary: "neo-refused: the update would remove a package",
		});
		const out = await t.go();
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(out.summary).toContain(
			"neo-refused: the update would remove a package",
		);
		expect(out.summary).toContain(BUNDLE_DIR);
		expect(out.summary).toContain("A downgrade is manual");
		expect(out.summary.length).toBeLessThanOrEqual(300);
		expect(t.calls).not.toContain("needrestart");
		expect(t.calls).not.toContain("reboot");
		expect(t.steps.find((s) => s.name === "Install")?.state).toBe("failed");
	});

	test("I-H1: a package the script held back is a held part with the reason of the package it needs, and the summary counts only what was installed", async () => {
		const t = rig({
			packages: [
				pkg("curl", true),
				pkg("libnss-mymachines2", true),
				pkg("docker-ce", true),
			],
			installLog:
				"Reading package lists...\nneo-held-back: libnss-mymachines2 needs docker-ce\n4 upgraded\nneo-held-back: libnss-mymachines2 needs docker-ce\n",
		});
		const out = await t.go();
		expect(out.outcome).toBe("updated");
		expect(t.calls).toContain("install curl,libnss-mymachines2");
		expect(out.summary).toMatch(/^1 update installed/);
		expect(out.summary).toMatch(/1 held back/);
		expect(t.held).toEqual([
			expect.objectContaining({ what: "docker-ce", reason: "restart" }),
			{
				what: "libnss-mymachines2",
				reason: "restart",
				detail: expect.stringMatching(/Needs .*docker-ce.*restart services/),
			},
		]);
		expect(t.steps.find((s) => s.name === "Install")?.detail).toMatch(
			/1 package held back/,
		);
	});

	test("I-H1: a package that needs something this run knows nothing about is held as `other`", async () => {
		const t = rig({
			packages: [pkg("curl", true), pkg("libfoo", true)],
			installLog: "neo-held-back: libfoo needs foo-core\n",
		});
		await t.go();
		expect(t.held).toEqual([
			{
				what: "libfoo",
				reason: "other",
				detail: expect.stringContaining("foo-core"),
			},
		]);
	});

	test("I-H1: when every package was held back nothing was installed: held, no restart look, no reboot", async () => {
		const t = rig({
			packages: [pkg("libfoo", true)],
			installLog:
				"neo-held-back: libfoo needs foo-core\nneo-nothing-installed\n",
		});
		const out = await t.go();
		expect(out.outcome).toBe("held");
		expect(out.summary).toMatch(/nothing was installed/i);
		expect(t.calls).not.toContain("needrestart");
		expect(t.calls).not.toContain("reboot");
		expect(t.held).toHaveLength(1);
	});

	test("I-N3: a package held back because it would install a new package is held as `other` with a text that says to install it by hand", async () => {
		const t = rig({
			packages: [pkg("curl", true), pkg("libfoo", true)],
			overrides: { allowReboot: true },
			installLog:
				"neo-held-back: libfoo because it would install a new package\n",
		});
		const out = await t.go();
		expect(out.outcome).toBe("updated");
		expect(out.summary).toMatch(/1 update installed/);
		expect(t.held).toEqual([
			{
				what: "libfoo",
				reason: "other",
				detail: expect.stringMatching(
					/new package.*kernel.*install it by hand/is,
				),
			},
		]);
	});

	test("M-N1: when everything was held back the summary says so without naming one reason for all", async () => {
		const t = rig({
			packages: [pkg("libfoo", true)],
			overrides: { allowReboot: true },
			installLog:
				"neo-held-back: libfoo because it would install a new package\nneo-nothing-installed\n",
		});
		const out = await t.go();
		expect(out.outcome).toBe("held");
		expect(out.summary).toBe("Nothing was installed: 1 update was held back");
		expect(out.summary).not.toMatch(/permission/);
	});

	test("M-N2: an install log that cannot be read does not let the summary claim that everything was installed", async () => {
		const t = rig({ logThrows: new Error("log is gone") });
		const out = await t.go();
		expect(out.outcome).toBe("updated");
		expect(out.summary).toMatch(/which packages were held back was not read/);
		expect(t.steps.find((s) => s.name === "Install")?.detail).toMatch(
			/not read/,
		);
	});

	test("M-R3: with an unread install log a listed kernel package is not taken as installed: no needless reboot, and the summary says what was not read", async () => {
		const t = rig({
			packages: [pkg("curl", true), pkg("linux-image-amd64", true)],
			overrides: { allowReboot: true },
			running: ["haos"],
			logThrows: new Error("log is gone"),
			rebootRequired: false,
		});
		const out = await t.go();
		expect(t.calls).not.toContain("reboot");
		expect(t.calls.some((c) => c.startsWith("power"))).toBe(false);
		expect(t.steps.some((s) => s.name === "Stop machines")).toBe(false);
		expect(out.outcome).toBe("updated");
		expect(out.rebootWaiting).toBeUndefined();
		expect(out.summary).toMatch(/which packages were held back was not read/);
	});

	test("M-R3: with an unread install log a reboot the host itself asks for (reboot-required) still happens", async () => {
		const t = rig({
			packages: [pkg("curl", true), pkg("linux-image-amd64", true)],
			overrides: { allowReboot: true },
			logThrows: new Error("log is gone"),
			rebootRequired: true,
		});
		await t.go();
		expect(t.calls).toContain("reboot");
	});

	test("a check that fails is an error of the run", async () => {
		const t = rig({ checkThrows: new Error("Failed to fetch") });
		await expect(t.go()).rejects.toThrow("Failed to fetch");
	});

	test("needrestart lists services: with allowRestart they are restarted", async () => {
		const t = rig({
			needrestart: `${NEEDRESTART_NONE}NEEDRESTART-SVC: nginx.service\n`,
			overrides: { allowRestart: true },
		});
		const out = await t.go();
		expect(out.outcome).toBe("updated");
		expect(t.calls).toContain("restart-services");
		expect(t.held).toEqual([]);
	});

	test("C-1: after the restart needrestart is asked again, and the summary says what was restarted", async () => {
		const t = rig({
			needrestart: `${NEEDRESTART_NONE}NEEDRESTART-SVC: nginx.service\nNEEDRESTART-SVC: cron.service\n`,
			overrides: { allowRestart: true },
		});
		const out = await t.go();
		const i = t.calls.indexOf("restart-services");
		expect(t.calls.slice(i - 1, i + 2)).toEqual([
			"needrestart",
			"restart-services",
			"needrestart",
		]);
		expect(out.outcome).toBe("updated");
		expect(out.summary).toMatch(/2 services restarted/);
		expect(out.summary).not.toMatch(/still/i);
		expect(t.held).toEqual([]);
		expect(t.steps.find((s) => s.name === "Restart services")?.detail).toMatch(
			/2 services restarted: nginx.service, cron.service/,
		);
	});

	test("C-1/M-H1: a service needrestart leaves alone (its own override rules) stays listed and is a held part; the summary does not claim it was restarted", async () => {
		const t = rig({
			needrestart: `${NEEDRESTART_NONE}NEEDRESTART-SVC: nginx.service\nNEEDRESTART-SVC: dbus.service\nNEEDRESTART-SVC: docker.service\n`,
			needrestartAfter: `${NEEDRESTART_NONE}NEEDRESTART-SVC: dbus.service\nNEEDRESTART-SVC: docker.service\n`,
			overrides: { allowRestart: true },
		});
		const out = await t.go();
		expect(out.outcome).toBe("updated");
		expect(out.summary).toMatch(/1 service restarted/);
		expect(out.summary).toMatch(/2 services still wait/);
		expect(t.held).toEqual([
			expect.objectContaining({
				what: "Services",
				reason: "restart",
				detail: expect.stringMatching(
					/needrestart does not restart these by itself: dbus.service, docker.service/,
				),
			}),
		]);
		expect(t.held[0]?.detail).not.toContain("nginx");
	});

	test("C-1: a look after the restart that fails is said, not hidden", async () => {
		const t = rig({
			needrestart: `${NEEDRESTART_NONE}NEEDRESTART-SVC: nginx.service\n`,
			needrestartAfterThrows: new Error("unit failed"),
			overrides: { allowRestart: true },
		});
		const out = await t.go();
		expect(out.outcome).toBe("updated");
		expect(out.summary).toMatch(/not checked/i);
		expect(out.summary).not.toMatch(/1 service restarted/);
	});

	test("M-H2: when a service of neod is listed nothing is restarted, and the part says the others were left too", async () => {
		const t = rig({
			needrestart: `${NEEDRESTART_NONE}NEEDRESTART-SVC: nginx.service\nNEEDRESTART-SVC: neo-helper.service\n`,
			overrides: { allowRestart: true },
		});
		const out = await t.go();
		expect(t.calls).not.toContain("restart-services");
		expect(t.held[0]?.detail).toMatch(
			/nginx.service.*not restarted because neod's own services are listed/s,
		);
		expect(out.summary).toMatch(/2 services wait/);
	});

	test("needrestart lists services: without allowRestart they are a held part", async () => {
		const t = rig({
			needrestart: `${NEEDRESTART_NONE}NEEDRESTART-SVC: nginx.service\nNEEDRESTART-SVC: cron.service\n`,
		});
		const out = await t.go();
		expect(out.outcome).toBe("updated");
		expect(t.calls).not.toContain("restart-services");
		expect(t.held).toEqual([
			expect.objectContaining({
				reason: "restart",
				detail: expect.stringContaining(
					"Services wait for a restart: nginx.service, cron.service",
				),
			}),
		]);
	});

	test("a service of neod itself is never restarted by a run, even with allowRestart", async () => {
		const t = rig({
			needrestart: `${NEEDRESTART_NONE}NEEDRESTART-SVC: nginx.service\nNEEDRESTART-SVC: neo-helper.service\n`,
			overrides: { allowRestart: true },
		});
		await t.go();
		expect(t.calls).not.toContain("restart-services");
		expect(t.held[0]?.detail).toContain("neo-helper.service");
		expect(t.held[0]?.detail).toMatch(/neo/);
	});

	test("a restart that fails after the install is a failed run that says the packages were installed", async () => {
		const t = rig({
			needrestart: `${NEEDRESTART_NONE}NEEDRESTART-SVC: nginx.service\n`,
			overrides: { allowRestart: true },
			restartState: "failed",
		});
		const out = await t.go();
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(out.summary).toMatch(/installed/);
		expect(t.calls).not.toContain("reboot");
	});

	test("needrestart missing: only the package rules apply, and the step says so", async () => {
		const t = rig({ needrestart: "NEEDRESTART-MISSING\n" });
		const out = await t.go();
		expect(out.outcome).toBe("updated");
		expect(t.steps.find((s) => s.name === "Services")?.detail).toMatch(
			/needrestart is not installed; only the package rules apply/,
		);
		expect(t.calls).not.toContain("restart-services");
	});

	test("needrestart that cannot run: failed, with the packages already installed", async () => {
		const t = rig({ needrestartThrows: new Error("unit failed") });
		const out = await t.go();
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(out.summary).toMatch(/installed/);
	});

	test("a reboot is needed and not allowed: updated with rebootWaiting and a held part", async () => {
		const t = rig({ rebootRequired: true });
		const out = await t.go();
		expect(out).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(t.held).toEqual([
			expect.objectContaining({ reason: "reboot", what: "Reboot" }),
		]);
		expect(t.calls).not.toContain("reboot");
		expect(t.calls.some((c) => c.startsWith("power"))).toBe(false);
	});

	describe("with the state lock configured (encrypted state)", () => {
		test("a needed and allowed reboot never happens: no machine is stopped, no reboot call, a held Reboot part and a waiting reboot", async () => {
			const t = rig({
				rebootRequired: true,
				overrides: { allowReboot: true },
				running: ["dev-debian-01", "haos"],
			});
			t.deps.stateLocked = () => true;
			const out = await t.go();
			expect(out).toMatchObject({ outcome: "updated", rebootWaiting: true });
			expect(out.leaveOpen).toBeUndefined();
			expect(t.calls).not.toContain("reboot");
			expect(t.calls.some((c) => c.startsWith("power"))).toBe(false);
			expect(t.calls).not.toContain("reboot-blocker");
			expect(
				t.calls.some((c) => c.startsWith("audit autoupdate.host.reboot")),
			).toBe(false);
			expect(t.held).toEqual([
				expect.objectContaining({ reason: "reboot", what: "Reboot" }),
			]);
			expect(t.held[0]?.detail).toMatch(/unlock/);
		});

		test("M-e: an encryption armed while the machines stop holds the reboot back; the state is read fresh right before it and the machines start again", async () => {
			const t = rig({
				rebootRequired: true,
				overrides: { allowReboot: true },
				running: ["haos"],
			});
			// nothing is armed when the run decides, the request arrives while the machine goes down
			let asked = 0;
			t.deps.stateLockedFresh = async () => {
				asked += 1;
				return asked >= 2;
			};
			// the poll-based answer is stale (nothing armed): only the fresh read can know
			t.deps.stateLocked = () => false;
			const out = await t.go();
			expect(asked).toBe(2);
			expect(out).toMatchObject({ outcome: "updated", rebootWaiting: true });
			expect(t.calls).not.toContain("reboot");
			expect(
				t.calls.some((c) => c.startsWith("audit autoupdate.host.reboot")),
			).toBe(false);
			expect(t.calls).toContain("power start haos");
			expect(t.held[0]?.detail).toMatch(/armed|locked/);
		});

		test("M-e: a fresh read that throws after the machines stopped holds the reboot back and starts them again (M4 fix 2, Minor 2)", async () => {
			const t = rig({
				rebootRequired: true,
				overrides: { allowReboot: true },
				running: ["haos"],
			});
			let asked = 0;
			t.deps.stateLockedFresh = async () => {
				asked += 1;
				if (asked >= 2) throw new Error("the helper did not answer");
				return false;
			};
			const out = await t.go();
			expect(asked).toBe(2);
			expect(out).toMatchObject({ outcome: "updated", rebootWaiting: true });
			expect(t.calls).not.toContain("reboot");
			expect(
				t.calls.some((c) => c.startsWith("audit autoupdate.host.reboot")),
			).toBe(false);
			expect(t.calls).toContain("power start haos");
			expect(t.held[0]?.detail).toMatch(/could not be read|locked/);
		});

		test("M-e: the fresh answer is used instead of the last one at the first decision too", async () => {
			const t = rig({
				rebootRequired: true,
				overrides: { allowReboot: true },
				running: ["haos"],
			});
			t.deps.stateLocked = () => false;
			t.deps.stateLockedFresh = async () => true;
			const out = await t.go();
			expect(out).toMatchObject({ outcome: "updated", rebootWaiting: true });
			expect(t.calls).not.toContain("reboot");
			expect(t.calls.some((c) => c.startsWith("power"))).toBe(false);
		});

		test("when no reboot is needed the run ends as it always did, lock or no lock", async () => {
			const t = rig({ rebootRequired: false });
			t.deps.stateLocked = () => true;
			expect(await t.go()).toMatchObject({ outcome: "updated" });
			expect((await t.go()).rebootWaiting).toBeUndefined();
			expect(t.held).toEqual([]);
		});

		test("without the lock the decisions are the same as without the dependency, case by case", async () => {
			const cases = [
				{ rebootRequired: false },
				{ rebootRequired: true },
				{ rebootRequired: true, overrides: { allowReboot: true } },
				{
					rebootRequired: true,
					overrides: { allowReboot: true },
					running: ["haos"],
				},
				{
					rebootRequired: true,
					overrides: { allowReboot: true },
					rebootBlocked: "A job is running",
				},
			];
			for (const c of cases) {
				const plain = rig(c);
				plain.deps.sleep = async () => {
					plain.abort.abort();
				};
				const absent = await plain.go();
				const off = rig(c);
				off.deps.sleep = async () => {
					off.abort.abort();
				};
				off.deps.stateLocked = () => false;
				const present = await off.go();
				expect(present, JSON.stringify(c)).toEqual(absent);
				expect(off.calls, JSON.stringify(c)).toEqual(plain.calls);
				expect(off.held, JSON.stringify(c)).toEqual(plain.held);
			}
		});
	});

	test("a kernel package is held whatever the settings (kernels stay manual), and a pending kernel in needrestart waits for the reboot", async () => {
		const kernel = rig({
			packages: [pkg("linux-image-amd64")],
			overrides: { allowReboot: false, hostScope: "all" },
		});
		expect((await kernel.go()).outcome).toBe("held");

		// review-4 I-1: with reboots allowed the kernel is still held: nothing installed, no reboot
		const installed = rig({
			packages: [pkg("linux-image-amd64")],
			overrides: { allowReboot: true, allowRestart: true },
			rebootRequired: false,
			running: [],
		});
		const out = await installed.go();
		expect(out.outcome).toBe("held");
		expect(installed.held).toEqual([
			expect.objectContaining({
				what: "linux-image-amd64",
				reason: "approval",
			}),
		]);
		expect(installed.calls.some((c) => c.startsWith("install"))).toBe(false);
		expect(installed.calls).not.toContain("reboot");
		expect(installed.calls.some((c) => c.startsWith("power"))).toBe(false);

		const pending = rig({
			needrestart: "NEEDRESTART-VER: 3.8\nNEEDRESTART-KSTA: 3\n",
		});
		expect(await pending.go()).toMatchObject({
			outcome: "updated",
			rebootWaiting: true,
		});
	});

	test("reboot allowed: running machines are shut down, a stubborn one is forced off after 3 minutes, the audit comes before the reboot, and the run is left open", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["dev-debian-01", "haos"],
			stubborn: ["haos"],
		});
		// neo is stopped by the reboot: its jobs are aborted
		t.deps.sleep = async () => {
			t.abort.abort();
		};
		const out = await t.go();
		const after = (name: string) => t.calls.indexOf(name);
		expect(t.calls).toEqual(
			expect.arrayContaining([
				"power shutdown dev-debian-01",
				"power shutdown haos",
				"wait-stopped dev-debian-01",
				"wait-stopped haos",
				"power forceOff haos",
				"audit autoupdate.host.reboot host",
				"reboot",
			]),
		);
		expect(t.calls).not.toContain("power forceOff dev-debian-01");
		expect(after("power forceOff haos")).toBeGreaterThan(
			after("wait-stopped haos"),
		);
		expect(after("audit autoupdate.host.reboot host")).toBeLessThan(
			after("reboot"),
		);
		expect(after("power forceOff haos")).toBeLessThan(
			after("audit autoupdate.host.reboot host"),
		);
		const stopStep = t.steps.find((s) => s.name === "Stop machines");
		expect(stopStep?.detail).toMatch(/haos/);
		expect(stopStep?.detail).toMatch(/forced off/);
		// the last step is the running Reboot, and the run stays open until neo stops
		expect(t.steps.at(-1)).toMatchObject({ name: "Reboot", state: "running" });
		expect(out.leaveOpen).toBe(true);
	});

	test("the run is left open only when neod is stopped; if the host does not go down it fails", async () => {
		const aborting = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
		});
		aborting.deps.sleep = async () => {
			aborting.abort.abort();
		};
		expect((await aborting.go()).leaveOpen).toBe(true);

		const still = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
		});
		const out = await still.go();
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(out.summary).toMatch(/reboot did not happen/i);
		expect(out.leaveOpen).toBeUndefined();
	});

	test("a reboot that the helper refuses is a failed run, and says the packages were installed", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			rebootThrows: new Error("An update run is in progress"),
		});
		const out = await t.go();
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(out.summary).toMatch(/installed/);
	});

	test("I-H2: a reboot that cannot start now is found out before any machine is stopped; the run is a waiting reboot with the reason", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["haos", "dev-debian-01"],
			rebootBlocked: "A backup of a machine is running",
		});
		const out = await t.go();
		expect(out).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(out.summary).toMatch(/reboot did not start/i);
		expect(out.summary).toContain("A backup of a machine is running");
		expect(t.calls.some((c) => c.startsWith("power"))).toBe(false);
		expect(t.calls).not.toContain("reboot");
		expect(t.steps.some((s) => s.name === "Stop machines")).toBe(false);
		expect(t.held).toEqual([
			expect.objectContaining({
				what: "Reboot",
				reason: "other",
				detail: expect.stringContaining("A backup of a machine is running"),
			}),
		]);
	});

	test("I-H2: a reboot that the helper refuses after the machines were stopped starts them again and says so", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["haos", "dev-debian-01"],
			rebootThrows: new Error("An update run is in progress"),
		});
		const out = await t.go();
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(t.calls).toEqual(
			expect.arrayContaining(["power start haos", "power start dev-debian-01"]),
		);
		expect(t.calls.indexOf("power start haos")).toBeGreaterThan(
			t.calls.indexOf("reboot"),
		);
		expect(out.summary).toMatch(/installed/);
		expect(out.summary).toMatch(
			/started again: haos, dev-debian-01|started again: dev-debian-01, haos/,
		);
		expect(out.summary.length).toBeLessThanOrEqual(300);
	});

	test("I-H2: a reboot that did not happen within 10 minutes starts the machines again", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["haos"],
		});
		const out = await t.go();
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(out.summary).toMatch(/reboot did not happen/i);
		expect(out.summary).toMatch(/started again: haos/);
		expect(t.calls).toContain("power start haos");
	});

	test("I-H2: a machine that cannot be started again is named", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["haos", "dev-debian-01"],
			rebootThrows: new Error("busy"),
			startFails: ["haos"],
		});
		const out = await t.go();
		expect(out.summary).toMatch(/dev-debian-01/);
		expect(out.summary).toMatch(/haos could not be started again/);
		expect(t.calls).toContain("power start dev-debian-01");
	});

	test("I-H2: when neod stops with the host the machines stay stopped (the reboot is under way)", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["haos"],
		});
		t.deps.sleep = async () => {
			t.abort.abort();
		};
		const out = await t.go();
		expect(out.leaveOpen).toBe(true);
		expect(t.calls).not.toContain("power start haos");
	});

	test("I-N2: a cancel while the machines stop forces nothing off and never reboots; the machines that went down are started again", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["dev-debian-01", "haos"],
			stubborn: ["haos"],
			lateStop: ["haos"],
			abortDuringStop: true,
		});
		const out = await t.go();
		expect(t.calls).not.toContain("power forceOff haos");
		expect(t.calls).not.toContain("power forceOff dev-debian-01");
		expect(t.calls).not.toContain("reboot");
		expect(t.calls.some((c) => c.startsWith("audit"))).toBe(false);
		expect(t.calls).toEqual(
			expect.arrayContaining(["power start dev-debian-01", "power start haos"]),
		);
		expect(out.leaveOpen).toBeUndefined();
		expect(out).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(out.summary).toMatch(/cancelled/i);
		expect(out.summary).toMatch(/installed/);
		expect(out.summary).toMatch(/started again: dev-debian-01, haos/);
		expect(out.summary.length).toBeLessThanOrEqual(300);
		expect(t.steps.some((s) => s.name === "Reboot")).toBe(false);
		expect(t.held).toEqual([
			expect.objectContaining({ what: "Reboot", reason: "other" }),
		]);
	});

	test("I-N2: a machine that is still shutting down after the cancel is not started and not forced; the summary says it is still going down", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["dev-debian-01", "haos"],
			stubborn: ["haos"],
			abortDuringStop: true,
		});
		const out = await t.go();
		expect(t.calls).not.toContain("power forceOff haos");
		expect(t.calls).not.toContain("power start haos");
		expect(t.calls).toContain("power start dev-debian-01");
		expect(t.calls).not.toContain("reboot");
		expect(out.summary).toMatch(/haos/);
		expect(out.summary).toMatch(/still/i);
	});

	test("M-R1: the machines to be stopped are named in the step before the run waits for them, and a cancel keeps the names", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["dev-debian-01", "haos"],
			abortDuringStop: true,
		});
		let detailWhileWaiting: string | null | undefined;
		const original = t.deps.waitStopped;
		t.deps.waitStopped = async (name, ms, signal) => {
			detailWhileWaiting ??= t.steps.find(
				(s) => s.name === "Stop machines",
			)?.detail;
			return original(name, ms, signal);
		};
		await t.go();
		expect(detailWhileWaiting).toBe("Stopping: dev-debian-01, haos");
		expect(t.steps.find((s) => s.name === "Stop machines")?.detail).toBe(
			"Cancelled while the machines were stopping: dev-debian-01, haos",
		);
	});

	test("M-R1: after a cancel the machines that are already off are started before the run waits for the ones that still go down", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["dev-debian-01", "haos"],
			stubborn: ["haos"],
			abortDuringStop: true,
		});
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const original = t.deps.waitStopped;
		t.deps.waitStopped = async (name, ms, signal) => {
			// the wait of `startAgain` (a fresh signal) for the machine that is still going down
			if (signal !== t.abort.signal && name === "haos") await gate;
			return original(name, ms, signal);
		};
		const done = t.go();
		try {
			await vi.waitFor(() =>
				expect(t.calls).toContain("power start dev-debian-01"),
			);
		} finally {
			release();
			await done;
		}
	});

	test("I-N2: a cancel while no machine runs ends before the reboot as well", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			// the cancel comes while the pipeline asks whether a reboot may start (the second time, before the reboot)
			abortOnBlocker: 2,
		});
		const out = await t.go();
		expect(t.calls).not.toContain("reboot");
		expect(t.calls.some((c) => c.startsWith("audit"))).toBe(false);
		expect(out).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(out.summary).toMatch(/cancelled/i);
	});

	test("M-N4: the reboot blockers are asked again right before the reboot; a backup that started meanwhile starts the machines again", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["haos"],
			rebootBlockers: [
				null,
				"A job is running (vm.backup); a reboot would cut it off",
			],
		});
		const out = await t.go();
		expect(t.calls.filter((c) => c === "reboot-blocker")).toHaveLength(2);
		expect(t.calls).not.toContain("reboot");
		expect(t.calls).toContain("power start haos");
		expect(out).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(out.summary).toContain("vm.backup");
		expect(out.summary).toMatch(/started again: haos/);
		expect(t.held).toEqual([
			expect.objectContaining({
				what: "Reboot",
				reason: "other",
				detail: expect.stringContaining("vm.backup"),
			}),
		]);
	});

	test("Debian's own package run is waited for before any machine is stopped", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["haos"],
			packageRuns: 3,
		});
		await t.go();
		const stopped = t.calls.indexOf("power shutdown haos");
		expect(t.calls.slice(0, stopped).filter((c) => c === "sleep")).toHaveLength(
			3,
		);
		expect(t.calls).toContain("reboot");
	});

	test("one that does not end leaves the reboot waiting, with every machine on", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["haos"],
			packageRuns: 1_000_000,
		});
		const out = await t.go();
		expect(out).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(out.summary).toContain("Debian is installing its daily updates");
		expect(t.calls).not.toContain("power shutdown haos");
		expect(t.calls).not.toContain("reboot");
	});

	test("M-N7: when stopping the machines fails part-way, only the machines that are off are started, and the one still running is not reported as failed", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["dev-debian-01", "haos"],
			stubborn: ["haos"],
			forceOffFails: ["haos"],
		});
		const out = await t.go();
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(t.calls).toContain("power start dev-debian-01");
		expect(t.calls).not.toContain("power start haos");
		expect(out.summary).not.toMatch(/haos could not be started/);
		expect(t.calls).not.toContain("reboot");
	});

	test("the list is looked at again after the install; a failing recheck changes nothing", async () => {
		const t = rig({ recheckThrows: new Error("mirror down") });
		const out = await t.go();
		expect(out.outcome).toBe("updated");
		expect(t.calls.filter((c) => c === "check")).toHaveLength(2);
	});

	test("scope all installs the non-security packages too", async () => {
		const t = rig({ overrides: { hostScope: "all" } });
		await t.go();
		expect(t.calls).toContain("install curl,tzdata");
	});
});

describe("settleOpenRun of the host", () => {
	const step = (state: RunStep["state"], startedAt: number): RunStep => ({
		name: "Reboot",
		state,
		startedAt,
		endedAt: null,
		detail: "Waiting for the host to restart",
		jobId: null,
	});
	const rowWith = (steps: RunStep[]) =>
		({ id: "r1", steps, held: [], startedAt: 1_000 }) as unknown as RunRow;
	function settle(bootedAt: number) {
		const written: { id: string; steps: RunStep[] }[] = [];
		const fn = createHostSettle({
			resumeMachines: async () => [],
			bootedAt: () => bootedAt,
			setSteps: (id, steps) => written.push({ id, steps }),
			clock: () => 9_999,
			machineState: () => "stopped",
			startMachines: async (names) => names,
			bootId: () => null,
		});
		return { fn, written };
	}

	const BOOT_A = "0f1e2d3c-4b5a-4968-8776-655443322110";
	const BOOT_B = "aaaaaaaa-4b5a-4968-8776-655443322110";
	const stepWithBoot = (startedAt: number): RunStep => ({
		...step("running", startedAt),
		detail: `Waiting for the host to restart (boot ${BOOT_A})`,
	});
	const settleWith = (bootedAt: number, bootId: string | null) =>
		createHostSettle({
			resumeMachines: async () => [],
			bootedAt: () => bootedAt,
			setSteps: () => {},
			clock: () => 9_999,
			machineState: () => "stopped",
			startMachines: async (names) => names,
			bootId: () => bootId,
		});

	test("M-H4: the boot id decides, not the clock: the same boot with a clock that jumped forward is no reboot", async () => {
		// bootedAt (now - uptime) reads later than the step, but the boot id is the one of before the Reboot step
		const out = await settleWith(5_000, BOOT_A)(rowWith([stepWithBoot(4_000)]));
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect((out as { summary: string }).summary).toMatch(
			/reboot did not happen/i,
		);
	});

	test("M-H4: a new boot id is a reboot, even when the clock says the host booted before the step", async () => {
		const out = await settleWith(3_000, BOOT_B)(rowWith([stepWithBoot(4_000)]));
		expect(out).toMatchObject({ outcome: "updated" });
	});

	test("M-H4: without a boot id (an old run, or a host that cannot tell) the clock is the fallback", async () => {
		expect(
			await settleWith(5_000, null)(rowWith([stepWithBoot(4_000)])),
		).toMatchObject({ outcome: "updated" });
		expect(
			await settleWith(5_000, BOOT_B)(rowWith([step("running", 4_000)])),
		).toMatchObject({ outcome: "updated" });
		expect(
			await settleWith(3_000, BOOT_B)(rowWith([step("running", 4_000)])),
		).toMatchObject({ outcome: "failed" });
	});

	test("M-H4: the Reboot step of a run names the boot it started in", async () => {
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			bootId: BOOT_A,
		});
		await t.go();
		expect(t.steps.at(-1)?.detail).toContain(`(boot ${BOOT_A})`);
	});

	test("I-H2: without a reboot the machines that the run stopped are started again at the next start", async () => {
		const started: string[] = [];
		const written: { id: string; steps: RunStep[] }[] = [];
		const fn = createHostSettle({
			resumeMachines: async () => [],
			bootedAt: () => 3_000,
			setSteps: (id, steps) => written.push({ id, steps }),
			clock: () => 9_999,
			bootId: () => null,
			machineState: () => "stopped",
			startMachines: async (names) => {
				started.push(...names);
				return names;
			},
		});
		const stop: RunStep = {
			name: "Stop machines",
			state: "done",
			startedAt: 1,
			endedAt: 2,
			detail: "2 machines stopped: dev-debian-01, haos; haos forced off",
			jobId: null,
		};
		const out = await fn(rowWith([stop, step("running", 4_000)]));
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(started).toEqual(["dev-debian-01", "haos"]);
		expect((out as { summary: string }).summary).toMatch(
			/started again: dev-debian-01, haos/,
		);
	});

	test("review-4 M-1: the settle starts only the machines that are off; a running one is no failure, one still going down is named", async () => {
		const started: string[] = [];
		const states: Record<string, MachineState> = {
			"dev-debian-01": "running",
			haos: "stopped",
			win: "stopping",
		};
		const fn = createHostSettle({
			resumeMachines: async () => [],
			bootedAt: () => 3_000,
			setSteps: () => {},
			clock: () => 9_999,
			bootId: () => null,
			machineState: (name) => states[name] ?? null,
			startMachines: async (names) => {
				started.push(...names);
				return names;
			},
		});
		const stop: RunStep = {
			name: "Stop machines",
			state: "failed",
			startedAt: 1,
			endedAt: 2,
			detail: "Stopping: dev-debian-01, haos, win",
			jobId: null,
		};
		const out = await fn(rowWith([stop]));
		expect(started).toEqual(["haos"]);
		const summary = (out as { summary: string }).summary;
		expect(summary).toMatch(/started again: haos\./);
		expect(summary).not.toMatch(/dev-debian-01/);
		expect(summary).not.toMatch(/could not be started/);
		expect(summary).toMatch(
			/win is still shutting down; start it when it is off/,
		);
	});

	test("review-4 M-1: when every named machine already runs again nothing is started and nothing is called a failure", async () => {
		const started: string[] = [];
		const fn = createHostSettle({
			resumeMachines: async () => [],
			bootedAt: () => 3_000,
			setSteps: () => {},
			clock: () => 9_999,
			bootId: () => null,
			machineState: () => "running",
			startMachines: async (names) => {
				started.push(...names);
				return names;
			},
		});
		const stop: RunStep = {
			name: "Stop machines",
			state: "failed",
			startedAt: 1,
			endedAt: 2,
			detail: "Stopping: dev-debian-01, haos",
			jobId: null,
		};
		const out = await fn(rowWith([stop]));
		expect(started).toEqual([]);
		expect((out as { summary: string }).summary).toBe(
			"Interrupted: neod restarted, and the reboot did not happen.",
		);
	});

	test("M-N6: a list of machines that the recorder cut mid-name starts only the complete names and tells the owner to check the rest", async () => {
		const names = Array.from(
			{ length: 16 },
			(_, i) =>
				`virtual-machine-with-a-long-name-${String(i).padStart(2, "0")}`,
		);
		// what the recorder keeps of the detail (500 characters)
		const detail = `16 machines stopped: ${names.join(", ")}`.slice(0, 500);
		const readable = detail
			.slice("16 machines stopped: ".length)
			.split(", ")
			.slice(0, -1);
		expect(readable.length).toBeLessThan(16);
		const started: string[] = [];
		const fn = createHostSettle({
			resumeMachines: async () => [],
			bootedAt: () => 3_000,
			setSteps: () => {},
			clock: () => 9_999,
			bootId: () => null,
			machineState: () => "stopped",
			startMachines: async (n) => {
				started.push(...n);
				return n;
			},
		});
		const stop: RunStep = {
			name: "Stop machines",
			state: "done",
			startedAt: 1,
			endedAt: 2,
			detail,
			jobId: null,
		};
		const out = await fn(rowWith([stop, step("running", 4_000)]));
		expect(started).toEqual(readable);
		expect((out as { summary: string }).summary).toMatch(
			/more machines may have been stopped/i,
		);
	});

	test("M-H5: at a tick (neod did not stop) a reboot that is under way is waited for, and one that did not come within 10 minutes is settled", async () => {
		const started: string[] = [];
		const written: RunStep[][] = [];
		let now = 4_000 + 2 * 60_000;
		const fn = createHostSettle({
			resumeMachines: async () => [],
			bootedAt: () => 3_000,
			setSteps: (_id, steps) => written.push(steps),
			clock: () => now,
			bootId: () => null,
			machineState: () => "stopped",
			startMachines: async (names) => {
				started.push(...names);
				return names;
			},
		});
		const stop: RunStep = {
			name: "Stop machines",
			state: "done",
			startedAt: 1,
			endedAt: 2,
			detail: "1 machine stopped: haos",
			jobId: null,
		};
		const row = rowWith([stop, step("running", 4_000)]);
		// two minutes after the Reboot step began: the host may still be going down
		expect(await fn(row, { live: true })).toBe("wait");
		expect(written).toEqual([]);
		expect(started).toEqual([]);
		// eleven minutes: the reboot did not come
		now = 4_000 + 11 * 60_000;
		const out = await fn(row, { live: true });
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(started).toEqual(["haos"]);
		expect(written).toHaveLength(1);
		// at neo's start nothing is waited for: the host that was rebooted has a new neo
		now = 4_000 + 2 * 60_000;
		started.length = 0;
		expect(await fn(row, { live: false })).toMatchObject({ outcome: "failed" });
		expect(started).toEqual(["haos"]);
	});

	describe("M-R1: a run whose last step is Stop machines (neod stopped while the machines went down, or before the reboot step began)", () => {
		const stopStep = (state: RunStep["state"], detail: string): RunStep => ({
			name: "Stop machines",
			state,
			startedAt: 1,
			endedAt: state === "running" ? null : 2,
			detail,
			jobId: null,
		});
		function settleStop() {
			const started: string[] = [];
			const written: RunStep[][] = [];
			const fn = createHostSettle({
				resumeMachines: async () => [],
				bootedAt: () => 3_000,
				setSteps: (_id, steps) => written.push(steps),
				clock: () => 9_999,
				bootId: () => null,
				machineState: () => "stopped",
				startMachines: async (names) => {
					started.push(...names);
					return names;
				},
			});
			return { fn, started, written };
		}

		test("a step that was still stopping: the named machines are started, the step is closed, and the summary says so", async () => {
			const t = settleStop();
			const out = await t.fn(
				rowWith([stopStep("running", "Stopping: dev-debian-01, haos")]),
			);
			expect(t.started).toEqual(["dev-debian-01", "haos"]);
			expect(out).toMatchObject({
				outcome: "failed",
				level: "warn",
				// the reboot is still needed: the owner sees it (the Home item "needs a reboot")
				rebootWaiting: true,
			});
			const summary = (out as { summary: string }).summary;
			expect(summary).toMatch(/reboot did not happen/i);
			expect(summary).toMatch(/started again: dev-debian-01, haos/);
			expect(t.written[0]?.at(-1)).toMatchObject({
				name: "Stop machines",
				state: "failed",
			});
		});

		test("review-5 m-1 / review-6 m-6: a paused machine is resumed and named; a suspended one is named with what to do (resume does not wake it), and neither is started", async () => {
			const started: string[] = [];
			const resumed: string[] = [];
			const states: Record<string, MachineState> = {
				a: "paused",
				b: "suspended",
				c: "stopped",
				d: "running",
			};
			const fn = createHostSettle({
				bootedAt: () => 3_000,
				setSteps: () => {},
				clock: () => 9_999,
				bootId: () => null,
				machineState: (name) => states[name] ?? null,
				startMachines: async (names) => {
					started.push(...names);
					return names;
				},
				resumeMachines: async (names) => {
					resumed.push(...names);
					return names;
				},
			});
			const out = await fn(
				rowWith([stopStep("done", "4 machines stopped: a, b, c, d")]),
			);
			expect(started).toEqual(["c"]);
			// `resume` only applies to a paused machine (the machine service refuses it for a suspended one)
			expect(resumed).toEqual(["a"]);
			const summary = (out as { summary: string }).summary;
			expect(summary).toMatch(/resumed: a/);
			expect(summary).toMatch(/b is suspended; wake it/);
			expect(summary).not.toMatch(/could not be resumed/);
			expect(summary).toMatch(/started again: c/);
			expect(summary).not.toMatch(/\bd\b/);
		});

		test("a step that was done (neod stopped before the Reboot step began): the machines are started", async () => {
			const t = settleStop();
			const out = await t.fn(
				rowWith([
					stopStep(
						"done",
						"1 machine stopped: haos; haos forced off after 3 minutes",
					),
				]),
			);
			expect(t.started).toEqual(["haos"]);
			expect(out).toMatchObject({ rebootWaiting: true });
			expect((out as { summary: string }).summary).toMatch(
				/started again: haos/,
			);
		});

		test("a list the recorder cut mid-name starts only the complete names and tells the owner to check the rest", async () => {
			const names = Array.from(
				{ length: 16 },
				(_, i) =>
					`virtual-machine-with-a-long-name-${String(i).padStart(2, "0")}`,
			);
			const detail = `Stopping: ${names.join(", ")}`.slice(0, 500);
			const t = settleStop();
			const out = await t.fn(rowWith([stopStep("running", detail)]));
			expect(t.started.length).toBeGreaterThan(0);
			expect(t.started.length).toBeLessThan(16);
			expect(t.started).toEqual(names.slice(0, t.started.length));
			expect((out as { summary: string }).summary).toMatch(
				/more machines may have been stopped/i,
			);
		});

		test("no machine was running: nothing to start, and the run still says the reboot is waiting", async () => {
			const t = settleStop();
			const out = await t.fn(
				rowWith([stopStep("done", "No machine is running")]),
			);
			expect(out).toMatchObject({
				outcome: "failed",
				level: "warn",
				rebootWaiting: true,
			});
			expect((out as { summary: string }).summary).toMatch(
				/reboot did not happen/i,
			);
			expect(t.started).toEqual([]);
		});
	});

	test("I-H2: after a reboot the machines are left to the host", async () => {
		const started: string[] = [];
		const fn = createHostSettle({
			resumeMachines: async () => [],
			bootedAt: () => 5_000,
			setSteps: () => {},
			clock: () => 9_999,
			bootId: () => null,
			machineState: () => "stopped",
			startMachines: async (names) => {
				started.push(...names);
				return names;
			},
		});
		const stop: RunStep = {
			name: "Stop machines",
			state: "done",
			startedAt: 1,
			endedAt: 2,
			detail: "1 machine stopped: haos",
			jobId: null,
		};
		await fn(rowWith([stop, step("running", 4_000)]));
		expect(started).toEqual([]);
	});

	test("after a reboot (the boot is later than the step) the run is updated and the step is done", async () => {
		const s = settle(5_000);
		const out = await s.fn(rowWith([step("running", 4_000)]));
		expect(out).toMatchObject({ outcome: "updated" });
		expect((out as { summary: string }).summary).toMatch(/restarted/);
		expect(s.written[0]?.steps.at(-1)).toMatchObject({
			name: "Reboot",
			state: "done",
			detail: "The host restarted",
		});
	});

	test("without a reboot (the host has been up since before the step) the run failed", async () => {
		const s = settle(3_000);
		const out = await s.fn(rowWith([step("running", 4_000)]));
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect((out as { summary: string }).summary).toMatch(
			/reboot did not happen/i,
		);
		expect(s.written[0]?.steps.at(-1)).toMatchObject({
			state: "failed",
			detail: "The reboot did not happen",
		});
	});

	test("a run whose last step is not a running Reboot is left to the default (interrupted)", async () => {
		const s = settle(5_000);
		expect(
			await s.fn(
				rowWith([
					{
						name: "Install",
						state: "running",
						startedAt: 1,
						endedAt: null,
						detail: null,
						jobId: null,
					},
				]),
			),
		).toBeNull();
		expect(await s.fn(rowWith([]))).toBeNull();
		expect(await s.fn(rowWith([step("done", 4_000)]))).toBeNull();
		expect(s.written).toEqual([]);
	});
});

// Debian security kernels (owner decision 2026-12-18): installed with the other security updates when the run may reboot.
describe("security kernels", () => {
	const OLD = "6.12.38+deb13-amd64";
	const NEW = "6.12.48+deb13-amd64";
	const kernel = (held: string | null = null): AptKernelUpdate => ({
		meta: "linux-image-amd64",
		from: "6.12.38-1",
		to: "6.12.48-1",
		image: `linux-image-${NEW}`,
		held,
	});
	const INSTALLED = `neo-kernel-begin\nneo-kernel-installed: linux-image-amd64 6.12.48-1 linux-image-${NEW}\n`;
	const NOT_USED: KernelHold = { why: "not-used", running: OLD, newest: NEW };
	const INCOMPLETE: KernelHold = {
		why: "incomplete",
		running: OLD,
		newest: NEW,
	};
	const UNREADABLE: KernelHold = {
		why: "unreadable",
		running: OLD,
		newest: null,
	};
	const rebooting = (o: Opts) => {
		const t = rig(o);
		t.deps.sleep = async () => {
			t.abort.abort();
		};
		return t;
	};

	test("with reboot allowed it is installed with the other updates, the host reboots, and the Reboot step names the kernel", async () => {
		const t = rebooting({
			packages: [pkg("curl")],
			kernels: [kernel()],
			overrides: { allowReboot: true },
			installLog: INSTALLED,
		});
		await t.go();
		expect(t.calls).toContain("install curl +kernel");
		expect(t.calls).toContain("reboot");
		expect(t.steps.find((s) => s.name === "Reboot")?.detail).toContain(
			`(kernel ${NEW})`,
		);
		expect(t.held).toEqual([]);
	});

	test("a kernel alone is enough for a run, also with scope all", async () => {
		for (const hostScope of ["security", "all"] as const) {
			const t = rebooting({
				packages: [],
				kernels: [kernel()],
				overrides: { allowReboot: true, hostScope },
				installLog: INSTALLED,
			});
			await t.go();
			expect(t.calls).toContain("bundle");
			expect(t.calls).toContain("install  +kernel");
			expect(t.calls).toContain("reboot");
		}
	});

	test("with the encrypted state it is installed and the reboot waits for the owner", async () => {
		const t = rig({
			packages: [],
			kernels: [kernel()],
			overrides: { allowReboot: true },
			installLog: INSTALLED,
		});
		t.deps.stateLocked = () => true;
		const out = await t.go();
		expect(out).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(out.summary).toContain(`The security kernel ${NEW} installed`);
		expect(t.calls).not.toContain("reboot");
	});

	test("without the permission to reboot nothing of it is installed, and the held part says why", async () => {
		const t = rig({
			packages: [pkg("curl")],
			kernels: [kernel()],
			overrides: { allowReboot: false, allowRestart: true },
			installLog: "",
		});
		const out = await t.go();
		expect(t.calls).toContain("install curl");
		expect(out.outcome).toBe("updated");
		expect(t.held).toEqual([
			{
				what: "linux-image-amd64",
				reason: "reboot",
				detail: expect.stringMatching(
					/security kernel \(6\.12\.48\+deb13-amd64\).*may not reboot.*not installed/,
				),
			},
		]);

		const alone = rig({ packages: [], kernels: [kernel()] });
		expect((await alone.go()).outcome).toBe("held");
		expect(alone.calls.some((c) => c.startsWith("install"))).toBe(false);
		expect(alone.calls).not.toContain("bundle");
	});

	test("a kernel the check found blocked is held with that sentence, and the other updates go on", async () => {
		const t = rig({
			packages: [pkg("curl")],
			kernels: [kernel("/boot has 20 MB free.")],
			overrides: { allowReboot: true },
		});
		await t.go();
		expect(t.calls).toContain("install curl");
		expect(t.calls).not.toContain("reboot");
		expect(t.held).toEqual([
			{
				what: "linux-image-amd64",
				reason: "other",
				detail: "/boot has 20 MB free.",
			},
		]);
	});

	test.each([true, false])(
		"a held kernel is said as held in the summary, also when the host may not reboot (allowed: %s)",
		async (allowReboot) => {
			const held = "/boot has 20 MB free.";
			const alone = await rig({
				packages: [],
				kernels: [kernel(held)],
				overrides: { allowReboot },
			}).go();
			expect(alone.summary).toBe(`Nothing was installed. ${held}`);

			const t = rig({
				packages: [pkg("curl")],
				kernels: [kernel(held)],
				overrides: { allowReboot },
			});
			const out = await t.go();
			expect(out.summary).toContain(`A security kernel is held: ${held}`);
			expect(t.held).toEqual([
				{ what: "linux-image-amd64", reason: "other", detail: held },
			]);

			// beside something that does wait for a permission, the kernel is not counted among those
			const both = await rig({
				packages: [pkg("docker-ce")],
				kernels: [kernel(held)],
				overrides: { allowReboot },
			}).go();
			expect(both.summary).toBe(
				`1 update waits for your permission: docker-ce. A security kernel is held: ${held}`,
			);
		},
	);

	test.each<[string, Opts]>([
		["the safety copy cannot be made", { bundleThrows: new Error("full.") }],
		["the install fails", { installState: "failed" }],
		["looking for services fails", { needrestartThrows: new Error("gone") }],
		[
			"the reboot cannot be started",
			{ rebootRequired: true, rebootThrows: new Error("no") },
		],
		["the reboot does not come", { rebootRequired: true }],
	])("a held kernel is said as held also when %s", async (_label, o) => {
		const held = "/boot has 20 MB free.";
		const out = await rig({
			packages: [pkg("curl")],
			kernels: [kernel(held)],
			overrides: { allowReboot: true },
			...o,
		}).go();
		expect(out.summary).toContain(`A security kernel is held: ${held}`);
		expect(out.summary).not.toContain("..");
	});

	test.each<[string, number, string]>([
		["after the reboot", 5_000, "The host restarted"],
		["when the reboot did not happen", 3_000, "The reboot did not happen"],
	])(
		"a held kernel is still said as held %s",
		async (_label, bootedAt, said) => {
			const held = "/boot has 20 MB free.";
			const settle = (parts: HeldPart[]) =>
				createHostSettle({
					resumeMachines: async () => [],
					bootedAt: () => bootedAt,
					setSteps: () => {},
					clock: () => 9_999_999,
					machineState: () => "stopped",
					startMachines: async (names) => names,
					bootId: () => null,
				})({
					id: "r1",
					steps: [
						{
							name: "Reboot",
							state: "running",
							startedAt: 4_000,
							endedAt: null,
							detail: "Waiting for the host to restart",
							jobId: null,
						},
					],
					held: parts,
				} as unknown as RunRow);
			const part = (detail: string): HeldPart => ({
				what: "linux-image-amd64",
				reason: "other",
				detail,
			});
			expect(await settle([part(held)])).toMatchObject({
				summary: `${said}. A security kernel is held: ${held}`,
			});
			// nor is a kernel package that the install only kept back, as the upgrade of any package
			for (const detail of [
				"Held back: it needs a new package that is not on this host yet (a new kernel image, for example). Auto-update installs no new package but a Debian security kernel: install it by hand.",
				"Needs the same version of linux-base, which this run does not install",
			])
				expect(await settle([part(detail)])).toMatchObject({ summary: said });
			expect(
				await settle([part("Held back: kept by apt"), part(held)]),
			).toMatchObject({
				summary: `${said}. A security kernel is held: ${held}`,
			});
			// a kernel apt no longer offered is not a held one
			expect(
				await settle([
					part(
						"The security kernel was not installed: apt no longer offered it. The next run looks again.",
					),
				]),
			).toMatchObject({ summary: said });
		},
	);

	test("when the only thing waiting is a blocked kernel the summary says why, not that a permission is missing", async () => {
		const t = rig({
			packages: [],
			kernels: [kernel("/boot has 20 MB free.")],
			overrides: { allowReboot: true },
		});
		const out = await t.go();
		expect(out).toMatchObject({
			outcome: "held",
			summary: "Nothing was installed. /boot has 20 MB free.",
		});
		expect(t.calls).not.toContain("bundle");
	});

	test("what the root script refuses at the install is held with its sentence; no reboot for it", async () => {
		const t = rig({
			packages: [],
			kernels: [kernel()],
			overrides: { allowReboot: true },
			installLog:
				"neo-kernel-begin\nneo-kernel-held: linux-image-amd64 linux-image-amd64 is on hold (apt-mark hold), so the new kernel is not installed.\n",
		});
		const out = await t.go();
		expect(out.outcome).toBe("held");
		expect(out.summary).toBe(
			"Nothing was installed: 1 update was held back. A security kernel is held: linux-image-amd64 is on hold (apt-mark hold), so the new kernel is not installed.",
		);
		expect(t.held[0]?.detail).toMatch(/on hold/);
		expect(t.calls).not.toContain("reboot");
	});

	test("a kernel the script did not speak of is not reported as installed", async () => {
		const t = rig({
			packages: [pkg("curl")],
			kernels: [kernel()],
			overrides: { allowReboot: true },
			installLog: "",
		});
		const out = await t.go();
		expect(out.summary).not.toMatch(/kernel/);
		expect(t.held[0]?.detail).toMatch(/not installed/);
		expect(t.calls).not.toContain("reboot");
	});

	test("an image updated in place (in the list and a kernel) goes the kernel way only", async () => {
		const t = rebooting({
			packages: [pkg("linux-image-amd64"), pkg(`linux-image-${NEW}`)],
			kernels: [kernel()],
			overrides: { allowReboot: true },
			installLog: INSTALLED,
		});
		await t.go();
		expect(t.calls).toContain("install  +kernel");
		expect(t.held).toEqual([]);
	});

	// The owner chose the older kernel in the boot menu; grub's default is still the newer one. Whatever asks for a reboot now
	// would start the newer one again, at night, so no automatic reboot follows until a still newer kernel is installed.
	test.each<[string, Opts]>([
		[
			"needrestart sees the newer kernel",
			{ needrestart: "NEEDRESTART-VER: 3.8\nNEEDRESTART-KSTA: 3\n" },
		],
		["a library wants a reboot", { packages: [pkg("libc6")] }],
		["the flag of a waiting restart is there", { rebootRequired: true }],
	])(
		"a kernel the last start did not use, and %s: the updates are installed, nothing reboots",
		async (_label, o) => {
			const opts: Opts = {
				overrides: { allowReboot: true },
				running: ["haos"],
				...o,
			};
			// without the hold this run reboots
			const free = rebooting(opts);
			await free.go();
			expect(free.calls).toContain("reboot");

			const t = rebooting({ ...opts, kernelHold: NOT_USED });
			const out = await t.go();
			expect(t.calls.some((c) => c.startsWith("install "))).toBe(true);
			expect(t.calls).not.toContain("reboot");
			expect(t.calls.some((c) => c.startsWith("power"))).toBe(false);
			expect(out).toMatchObject({ outcome: "updated", level: "warn" });
			expect(out.summary).toContain(
				`no reboot: the last start did not use kernel ${NEW}`,
			);
			expect(out.summary.length).toBeLessThanOrEqual(300);
		},
	);

	// Whatever else the settings say: a held kernel means the run neither reboots nor asks the owner to.
	test.each<[string, Opts, KernelHold, string]>(
		[
			["reboot allowed", { overrides: { allowReboot: true } }],
			["reboot not allowed", { overrides: { allowReboot: false } }],
			[
				"the encrypted state",
				{ overrides: { allowReboot: true }, stateLocked: true },
			],
		].flatMap(([label, o]) =>
			(
				[
					[NOT_USED, `the last start did not use kernel ${NEW}`],
					[INCOMPLETE, `do not reboot: kernel ${NEW} has no initramfs`],
					[UNREADABLE, "/boot cannot be read"],
				] as const
			).map(
				([hold, said]) =>
					[`${label}, ${hold.why}`, o as Opts, hold, said] as [
						string,
						Opts,
						KernelHold,
						string,
					],
			),
		),
	)(
		"a held kernel, %s: nothing asks for a reboot",
		async (_l, o, hold, said) => {
			const t = rebooting({ ...o, rebootRequired: true, kernelHold: hold });
			const out = await t.go();
			expect(t.calls).not.toContain("reboot");
			expect(out.rebootWaiting).toBeUndefined();
			expect(out.level).toBe("warn");
			expect(out.summary).toContain(said);
			expect(out.summary).not.toMatch(/reboot is waiting|unlock/);
			expect(t.held).toEqual([
				{
					what: "Kernel",
					reason: "other",
					detail: kernelHoldText(hold).detail,
				},
			]);
		},
	);

	// Stopping the machines takes up to three minutes: a kernel installed by hand meanwhile (half done perhaps) holds too.
	test("a hold that begins while the machines stop: no reboot, the machines are started again", async () => {
		const t = rebooting({
			packages: [pkg("libc6")],
			running: ["haos"],
			overrides: { allowReboot: true },
			kernelHolds: [null, INCOMPLETE],
		});
		const out = await t.go();
		expect(t.calls).toContain("power shutdown haos");
		expect(t.calls).not.toContain("reboot");
		expect(t.calls).toContain("power start haos");
		expect(out).toMatchObject({ outcome: "updated", level: "warn" });
		expect(out.rebootWaiting).toBeUndefined();
		expect(out.summary).toContain(
			`do not reboot: kernel ${NEW} has no initramfs. The machines were started again: haos.`,
		);
		expect(t.held).toEqual([
			{
				what: "Kernel",
				reason: "other",
				detail: `${kernelHoldText(INCOMPLETE).detail} The machines were started again: haos.`,
			},
		]);
	});

	test("nothing waits but a newer kernel of the main archive: the run says it and installs nothing", async () => {
		const t = rig({
			packages: [],
			manualKernels: [
				{ meta: "linux-image-amd64", from: "6.12.41-1", to: "6.12.57-1" },
			],
		});
		const out = await t.go();
		expect(out).toMatchObject({
			outcome: "nothing",
			summary:
				"No updates are waiting, but a newer kernel waits: sudo apt upgrade",
		});
		expect(t.calls).toEqual(["check"]);
	});

	// An earlier run may have said that a reboot waits; under a hold none of its words or parts may still ask for one.
	test.each<[string, Opts]>([
		["not allowed", {}],
		["encrypted", { overrides: { allowReboot: true }, stateLocked: true }],
		[
			"blocked",
			{
				overrides: { allowReboot: true },
				rebootBlocked:
					"A job is running (vm.backup); a reboot would cut it off",
			},
		],
		[
			"cancelled",
			{
				overrides: { allowReboot: true },
				running: ["haos"],
				abortDuringStop: true,
			},
		],
	])(
		"what a run said to ask for a reboot (%s) is left out under a hold",
		async (_label, o) => {
			const out = await rig({ ...o, rebootRequired: true }).go();
			const t = rig({ ...o, rebootRequired: true });
			await t.go();
			expect(out.rebootWaiting).toBe(true);
			expect(out.summary).toMatch(/waiting/);
			const shown = underKernelHold({
				summary: out.summary,
				held: t.held,
				rebootWaiting: true,
			} as RunRow);
			expect(shown.summary).not.toMatch(/waiting|reboot/);
			expect(shown.summary).toContain("installed");
			expect(shown.held).toEqual([]);
			expect(shown.rebootWaiting).toBe(false);
		},
	);

	test("a failed kernel install says that the other updates are in", async () => {
		const failed = (installLog: string, packages = [pkg("curl")]) =>
			rig({
				packages,
				kernels: [kernel()],
				overrides: { allowReboot: true },
				installState: "failed",
				installSummary: "neo-refused: the new kernel was not installed",
				installLog,
			}).go();
		expect(
			(await failed("1 upgraded, 0 newly installed\nneo-kernel-begin\n"))
				.summary,
		).toMatch(
			/^The other updates were installed\. neo-refused: the new kernel was not installed/,
		);
		// the list failed, nothing of it was installed, or there was none
		for (const out of [
			await failed("E: Failed to fetch\n"),
			await failed("neo-nothing-installed\nneo-kernel-begin\n"),
			await failed("neo-kernel-begin\n", []),
		])
			expect(out.summary).not.toContain("other updates");
	});

	test("a kernel alone: the Install step names it, and without the log nothing is counted", async () => {
		const t = rig({
			packages: [],
			kernels: [kernel()],
			overrides: { allowReboot: true },
			logThrows: new Error("log is gone"),
		});
		let whileInstalling: string | null | undefined;
		const wait = t.deps.apt.waitRun;
		t.deps.apt.waitRun = async (...args) => {
			whileInstalling ??= t.steps.find((s) => s.name === "Install")?.detail;
			return wait(...args);
		};
		const out = await t.go();
		expect(whileInstalling).toBe("The security kernel");
		expect(out.summary).toBe(
			"Whether the security kernel was installed was not read",
		);
	});

	test("after the reboot the run says which kernel runs, and warns when it is still the old one", async () => {
		const step: RunStep = {
			name: "Reboot",
			state: "running",
			startedAt: 4_000,
			endedAt: null,
			detail: `Waiting for the host to restart (kernel ${NEW})`,
			jobId: null,
		};
		const settle = (running: string) =>
			createHostSettle({
				resumeMachines: async () => [],
				bootedAt: () => 5_000,
				setSteps: () => {},
				clock: () => 9_999,
				machineState: () => "stopped",
				startMachines: async (names) => names,
				bootId: () => null,
				kernelRelease: () => running,
			})({ id: "r1", steps: [step], held: [] } as unknown as RunRow);
		expect(await settle(NEW)).toEqual({
			outcome: "updated",
			summary: `The host restarted and runs kernel ${NEW}`,
		});
		expect(await settle(OLD)).toEqual({
			outcome: "updated",
			summary: `The host restarted, but it still runs kernel ${OLD}, not the new ${NEW}`,
			level: "warn",
		});
	});
});

describe("a machine with a disc from a share is started again after the updates", () => {
	const again = async (disc: "closed" | "link") => {
		const host = await startRig("dev-debian-01", disc);
		const t = rig({
			rebootRequired: true,
			overrides: { allowReboot: true },
			running: ["dev-debian-01"],
			abortDuringStop: true,
		});
		const { power } = t.deps.machines;
		t.deps.machines.power = async (name, action) => {
			if (action === "start") await host.vm.power(name, action);
			await power(name, action);
		};
		try {
			return { out: await t.go(), host };
		} finally {
			await host.done();
		}
	};

	test.skipIf(process.getuid?.() === 0)(
		"a disc that cannot be looked at does not leave it off",
		async () => {
			const { out, host } = await again("closed");
			expect(host.starts()).toBe(1);
			expect(host.log).toHaveLength(1);
			expect(out.summary).toMatch(/started again: dev-debian-01/);
		},
	);

	test("a disc that is a link does, and the run says so", async () => {
		const { out, host } = await again("link");
		expect(host.starts()).toBe(0);
		expect(out.summary).not.toMatch(/started again: dev-debian-01/);
		expect(out.summary).toContain("dev-debian-01");
	});
});
