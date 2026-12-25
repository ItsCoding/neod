import type { HelperClient } from "@neo/host";
import {
	type AptKernelUpdate,
	type AptPackage,
	type AptRun,
	type HeldPart,
	type KernelHold,
	type KernelLines,
	kernelFlavour,
	kernelHoldText,
	kernelReleaseOf,
	type MachineState,
	newerKernelNote,
	parseKernelLines,
	type RunStep,
} from "@neo/shared";
import type { AptService } from "../updates/apt/service.js";
import {
	classifyHost,
	type HeldBackPart,
	parseHeldBack,
	parseNeedrestart,
} from "./classify.js";
import { MAX_DETAIL } from "./recorder.js";
import type { Pipeline, PipelineResult } from "./service.js";
import type { RunRow } from "./store.js";

// The run of the host (spec 3.5): check the packages, keep what the settings allow, save a bundle of /etc, the package list
// and the apt sources (and a copy of neo's database), install exactly that list, look for services that need a restart,
// and reboot when a reboot is needed and allowed. There is no automatic undo: a failed install says where the bundle is.

const CHECK_MS = 20 * 60_000;
const INSTALL_MS = 2 * 3_600_000;
const NEEDRESTART_MS = 10 * 60_000;
const RESTART_MS = 30 * 60_000;
const STOP_MS = 3 * 60_000;
/** After `reboot()` was accepted the host goes down within seconds; this long without it is a failed reboot. */
const REBOOT_WAIT_MS = 10 * 60_000;
const KEEP_BUNDLES = 5;
const MAX_SUMMARY = 300;

export interface HostPipelineDeps {
	apt: Pick<
		AptService,
		| "checkAndWait"
		| "upgradeList"
		| "needrestartList"
		| "restartServices"
		| "waitRun"
		| "run"
	>;
	helper: Pick<HelperClient, "call">;
	/** A copy of neo's database for this run (`<data dir>/auto-update/db/<run id>.db`, 0600). Keeps the newest five. */
	backupDb(runId: string): Promise<string>;
	/** The ids of the earlier host runs that took a bundle, newest first: their bundles stay. */
	priorBundles(): string[];
	machines: {
		running(): string[];
		power(
			name: string,
			action: "shutdown" | "forceOff" | "start",
		): Promise<void>;
	};
	/**
	 * Why a reboot cannot start now (an apt run, a backup, a restore, an image build ... is going), or null. Asked before any
	 * machine is stopped.
	 */
	rebootBlocker(): Promise<string | null>;
	waitStopped(
		name: string,
		timeoutMs: number,
		signal: AbortSignal,
	): Promise<boolean>;
	sleep(ms: number, signal: AbortSignal): Promise<void>;
	/** The existing reboot path (`AptService.reboot`); the pipeline audits first. */
	reboot(): Promise<void>;
	rebootRequired(): { required: boolean; packages: string[] };
	/**
	 * The encrypted state is configured: after a reboot the host is locked until the owner unlocks it, so the run never reboots by
	 * itself. Absent (a host without the lock): every decision is as it always was.
	 */
	stateLocked?(): boolean;
	/**
	 * The same question, asked from the source right now instead of from the last answer (the status of the host is polled once a
	 * minute, and an encryption can be armed by `neo-preboot` with no call to neod). Used for the decision to reboot and again right
	 * before the reboot itself. Absent: `stateLocked` decides.
	 */
	stateLockedFresh?(): Promise<boolean>;
	/** `/proc/sys/kernel/random/boot_id` (a new one at every boot), or null when it cannot be read. */
	bootId(): string | null;
	/** `uname -r` of the running kernel. */
	kernelRelease?(): string;
	/**
	 * A newer kernel in `/boot` that the last start did not use or that has no initramfs, or a `/boot` that cannot be read
	 * (`AptService.kernelHold`): the run then never reboots by itself, whatever asked for the reboot, and asks nobody to.
	 */
	kernelHold(): KernelHold | null;
	audit(action: string, target: string): void;
}

const cut = (text: string, max = MAX_SUMMARY): string =>
	text.length > max ? `${text.slice(0, max - 1)}…` : text;

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const plural = (n: number, one: string, many = `${one}s`): string =>
	`${n} ${n === 1 ? one : many}`;

/** "1 service waits" / "2 services still wait". */
const waits = (n: number, adverb = ""): string =>
	`${plural(n, "service")} ${adverb}${n === 1 ? "waits" : "wait"}`;

/** The summary of a run with the security kernel the root side holds, said with its sentence. */
const withHeldKernel = (summary: string, held: string | null): string =>
	held
		? `${summary.replace(/\.$/, "")}. A security kernel is held: ${held}`
		: summary;

/** What the held part of a kernel says when the root script gave no reason: that is not a held kernel. */
const KERNEL_NOT_OFFERED =
	"The security kernel was not installed: apt no longer offered it. The next run looks again.";

const KERNEL_META = /^linux-image-(cloud-|rt-)?(amd64|arm64)(-16k)?$/;

/** How the part of a package that the install only kept back begins: it has the name and reason of a held kernel's part. */
const KEPT_BACK = /^(Held back:|Needs the same version of )/;

/** The held kernel's sentence, read back from the parts of a run (a run that was left open has no other trace of it). */
const heldKernelOf = (parts: HeldPart[]): string | null =>
	parts.find(
		(p) =>
			p.reason === "other" &&
			KERNEL_META.test(p.what) &&
			p.detail !== KERNEL_NOT_OFFERED &&
			!KEPT_BACK.test(p.detail),
	)?.detail ?? null;

/**
 * The security kernels of a check apart from the other packages. A kernel that Debian ships under the same name (an image
 * updated in place) is in both lists and counts once, as a kernel.
 */
function splitKernels(
	all: AptPackage[],
	kernels: AptKernelUpdate[] = [],
): { packages: AptPackage[]; kernels: AptKernelUpdate[]; total: number } {
	const names = new Set(kernels.flatMap((k) => [k.meta, k.image]));
	const packages = all.filter((p) => !names.has(p.name));
	return { packages, kernels, total: packages.length + kernels.length };
}

/** The services of neo itself: needrestart is configured to leave them alone, and a run never restarts them either. */
const isNeoService = (name: string): boolean => /^neo[-.@]/.test(name);

export function createHostPipeline(d: HostPipelineDeps): Pipeline {
	return async ({ settings, runId, rec, signal }) => {
		const scope = settings.hostScope ?? "security";

		// 0. Check
		const check = await rec.step("Check", async (s) => {
			const result = await d.apt.checkAndWait(null, CHECK_MS, signal);
			const count = splitKernels(result.packages, result.kernels);
			s.detail(
				count.total === 0
					? "No updates are waiting"
					: `${plural(count.total, "update")} waiting`,
			);
			return result;
		});
		const { packages, kernels, total } = splitKernels(
			check.packages,
			check.kernels,
		);
		// a newer kernel of the main archive is never installed here, only named
		const newer = newerKernelNote(check.manualKernels);
		if (total === 0)
			return {
				outcome: "nothing",
				summary: newer
					? `No updates are waiting, but ${newer}`
					: "No updates are waiting",
			};
		// A kernel the root side holds, said in every summary of this run with its sentence.
		let heldKernel = kernels.find((k) => k.held !== null)?.held ?? null;
		const said = (summary: string): string =>
			withHeldKernel(summary, heldKernel);

		const classes = classifyHost(packages, {
			scope,
			allowRestart: settings.allowRestart,
			allowReboot: settings.allowReboot,
		});
		// What the scope leaves out is by design, not something that waits for the owner: it is told, not held.
		const outOfScope = classes.held.filter((h) => h.reason === "scope");
		const waiting = classes.held.filter((h) => h.reason !== "scope");
		const scopeCount =
			packages.length - classes.allowed.length - waiting.length;
		// A Debian security kernel comes in either scope, but only when this run may reboot: without that nothing of it is
		// installed, so no half of an update lies waiting on the disk.
		const kernelsNow: AptKernelUpdate[] = [];
		for (const kernel of kernels) {
			// A held one first: no permission would bring it.
			if (kernel.held !== null)
				waiting.push({
					what: kernel.meta,
					reason: "other",
					detail: cut(kernel.held, 500),
				});
			else if (!settings.allowReboot)
				waiting.push({
					what: kernel.meta,
					reason: "reboot",
					detail: cut(
						`A security kernel (${kernelReleaseOf(kernel.image)}) waits. It runs only after a reboot and auto-update may not reboot this host, so it was not installed.`,
						500,
					),
				});
			else kernelsNow.push(kernel);
		}
		for (const part of waiting) rec.held(part);
		const scopeNote =
			outOfScope.length > 0
				? ` (${plural(scopeCount, "update")} outside the scope)`
				: "";
		if (classes.allowed.length === 0 && kernelsNow.length === 0) {
			if (waiting.length === 0)
				return {
					outcome: "nothing",
					summary: cut(
						`Nothing to install: ${plural(packages.length, "update")} outside the scope`,
					),
				};
			// A kernel the root side refuses (no room, a hold, ...) is not a question of permission: its sentence says what it is.
			const asks = waiting.filter((h) => h.reason !== "other");
			return {
				outcome: "held",
				summary: cut(
					asks.length === 0
						? `Nothing was installed. ${waiting[0]?.detail}`
						: said(
								`${plural(asks.length, "update")} ${asks.length === 1 ? "waits" : "wait"} for your permission: ${asks
									.map((h) => h.what)
									.join(", ")}`,
							),
				),
			};
		}

		// 1. Bundle: the safety copy. Without it nothing is installed.
		const names = classes.allowed.map((p) => p.name);
		let bundleDir: string;
		try {
			bundleDir = await rec.step("Bundle", async (s) => {
				const made = await d.helper.call("autoupdate.bundle.create", { runId });
				const dbCopy = await d.backupDb(runId);
				try {
					await d.helper.call("autoupdate.bundle.prune", {
						keep: [runId, ...d.priorBundles().slice(0, KEEP_BUNDLES - 1)],
					});
				} catch (error) {
					rec.log(`Old bundles were not removed: ${messageOf(error)}`);
				}
				rec.safety({ kind: "host-bundle", dir: made.dir, dbCopy });
				const versions = new Map(made.packages.map((p) => [p.name, p.version]));
				const saved = [...names, ...kernelsNow.map((k) => k.meta)].map(
					(n) => `${n} ${versions.get(n) ?? "?"}`,
				);
				s.detail(`Saved versions: ${saved.join(", ")}`);
				return made.dir;
			});
		} catch (error) {
			return {
				outcome: "failed",
				summary: cut(
					said(
						`No safety copy could be made, so nothing was installed: ${messageOf(error)}`,
					),
				),
				level: "warn",
			};
		}

		// 2. Install exactly the allowed list. The script leaves out the packages that need the exact version of one outside
		// the list (a held systemd, for example) and says so in its log.
		let backParts: HeldBackPart[] = [];
		let nothingInstalled = false;
		let kernelsInstalled: KernelLines["installed"] = [];
		// false when the log of the install could not be read: which packages the script held back is then not known
		let logRead = true;
		// the run failed in the kernel, after the packages of the list were in
		let listIn = false;
		try {
			await rec.step("Install", async (s) => {
				s.detail(
					kernelsNow.length === 0
						? plural(names.length, "package")
						: names.length === 0
							? "The security kernel"
							: `${plural(names.length, "package")} and the security kernel`,
				);
				const started = await d.apt.upgradeList(
					null,
					names,
					...(kernelsNow.length > 0 ? [{ securityKernel: true }] : []),
				);
				s.job(started.id);
				const done = await d.apt.waitRun(started.id, INSTALL_MS, signal);
				if (done.state !== "succeeded") {
					// The script starts on the kernel only when the list is installed (or all of it was held back).
					if (names.length > 0)
						try {
							const { log } = await d.apt.run(started.id);
							listIn =
								/^neo-kernel-begin$/m.test(log) &&
								!/^neo-nothing-installed$/m.test(log);
						} catch (error) {
							rec.log(
								`The log of the install was not read: ${messageOf(error)}`,
							);
						}
					throw new Error(done.summary || "Installing the updates failed");
				}
				try {
					const { log } = await d.apt.run(started.id);
					const back = parseHeldBack(log);
					backParts = back.parts.filter((p) => names.includes(p.name));
					nothingInstalled = back.nothingInstalled;
					const kernelLines = parseKernelLines(log);
					kernelsInstalled = kernelsNow.length > 0 ? kernelLines.installed : [];
					// What the root script found when it looked again, at the moment of the install.
					for (const kernel of kernelsNow) {
						if (kernelsInstalled.some((k) => k.meta === kernel.meta)) continue;
						const why = kernelLines.held.find(
							(h) => h.meta === kernel.meta,
						)?.reason;
						heldKernel ??= why ?? null;
						rec.held({
							what: kernel.meta,
							reason: "other",
							detail: cut(why ?? KERNEL_NOT_OFFERED, 500),
						});
					}
				} catch (error) {
					rec.log(`The log of the install was not read: ${messageOf(error)}`);
					logRead = false;
				}
				s.detail(
					backParts.length > 0
						? `${plural(names.length - backParts.length, "package")} installed; ${plural(backParts.length, "package")} held back`
						: `${done.summary || plural(names.length, "package")}${logRead ? "" : " (which packages were held back was not read)"}`,
				);
			});
		} catch (error) {
			return {
				outcome: "failed",
				summary: cut(
					said(
						`${listIn ? "The other updates were installed. " : ""}${messageOf(error).slice(0, 140)}. The saved copy is in ${bundleDir}. A downgrade is manual.`,
					),
				),
				level: "warn",
			};
		}
		// The packages that need a package outside the list wait with it: the part says why, with the reason of the one they need.
		for (const part of backParts) {
			const waitingFor = part.needs
				.map((n) => classes.held.find((h) => h.what === n))
				.find((h) => h?.reason === "reboot" || h?.reason === "restart");
			rec.held({
				what: cut(part.name, 300),
				reason: waitingFor
					? (waitingFor.reason as "reboot" | "restart")
					: "other",
				detail: cut(
					part.because !== null
						? /new package/.test(part.because)
							? "Held back: it needs a new package that is not on this host yet (a new kernel image, for example). Auto-update installs no new package but a Debian security kernel: install it by hand."
							: `Held back: ${part.because}`
						: `Needs the same version of ${part.needs.join(", ")}, which this run does not install${
								waitingFor
									? ` (${waitingFor.reason === "reboot" ? "it waits for a permission to reboot" : "it waits for a permission to restart services"})`
									: ""
							}`,
					500,
				),
			});
		}
		const installedNames = names.filter(
			(n) => !backParts.some((p) => p.name === n),
		);
		const nothingOfList =
			(logRead && installedNames.length === 0) || nothingInstalled;
		const listCount = nothingOfList ? 0 : installedNames.length;
		if (nothingOfList && kernelsInstalled.length === 0) {
			const count = backParts.length + kernelsNow.length;
			return {
				outcome: "held",
				summary: cut(
					said(
						`Nothing was installed: ${plural(count, "update")} ${count === 1 ? "was" : "were"} held back`,
					),
				),
			};
		}
		const kernelRelease = kernelsInstalled
			.map((k) => kernelReleaseOf(k.image))
			.join(", ");
		const what =
			kernelsInstalled.length === 0
				? plural(listCount, "update")
				: listCount === 0
					? `The security kernel ${kernelRelease}`
					: `${plural(listCount, "update")} and the security kernel ${kernelRelease}`;
		const backNote =
			backParts.length > 0 ? `, ${backParts.length} held back` : "";
		const logNote = logRead
			? ""
			: ", which packages were held back was not read";
		// What the run can truthfully say about the services; it grows in step 3 and goes into every summary after it.
		let serviceNote = "";
		// A kernel alone and no log: there is no count to give.
		const unreadKernel = !logRead && names.length === 0;
		const installed = (extra = ""): string =>
			said(
				unreadKernel
					? `Whether the security kernel was installed was not read${serviceNote}${extra}`
					: `${what} installed${scopeNote}${backNote}${logNote}${serviceNote}${extra}`,
			);
		const installedButFailed = (
			what: string,
			error: unknown,
			note = "",
		): PipelineResult => ({
			outcome: "failed",
			summary: cut(
				said(
					`The updates were installed, but ${what}: ${messageOf(error).slice(0, note ? 70 : 120)}${note ? `. ${note}` : ""}`,
				),
			),
			level: "warn",
		});

		// 3. Services that need a restart
		let kernelPending = false;
		try {
			const parsed = await rec.step("Services", async (s) => {
				const log = await d.apt.needrestartList(NEEDRESTART_MS, signal);
				const result = parseNeedrestart(log);
				s.detail(
					result.missing
						? "needrestart is not installed; only the package rules apply"
						: result.services.length === 0
							? "No service needs a restart"
							: `${plural(result.services.length, "service")} need a restart: ${result.services.join(", ")}`,
				);
				return result;
			});
			kernelPending = parsed.kernel;
			if (parsed.services.length > 0) {
				const own = parsed.services.filter(isNeoService);
				if (!settings.allowRestart || own.length > 0) {
					rec.held({
						what: "Services",
						reason: "restart",
						detail: cut(
							`Services wait for a restart: ${parsed.services.join(", ")}${
								own.length > 0
									? `. neod's own services are never restarted by auto-update${
											settings.allowRestart
												? ", so the other services were not restarted because neod's own services are listed"
												: ""
										}.`
									: ""
							}`,
							500,
						),
					});
					serviceNote = `, ${waits(parsed.services.length)} for a restart`;
				} else {
					try {
						await rec.step("Restart services", async (s) => {
							const started = await d.apt.restartServices(null);
							s.job(started.id);
							const done: AptRun = await d.apt.waitRun(
								started.id,
								RESTART_MS,
								signal,
							);
							if (done.state !== "succeeded")
								throw new Error(
									done.summary || "Restarting the services failed",
								);
							// needrestart has rules of its own for what it leaves alone (dbus, docker, libvirt ...): ask again.
							let remaining: string[];
							try {
								remaining = parseNeedrestart(
									await d.apt.needrestartList(NEEDRESTART_MS, signal),
								).services;
							} catch (error) {
								rec.log(
									`needrestart was not asked again after the restart: ${messageOf(error)}`,
								);
								s.detail(
									`${plural(parsed.services.length, "service")} sent to needrestart; the result was not checked`,
								);
								serviceNote =
									", whether the services restarted was not checked";
								return;
							}
							const restarted = parsed.services.filter(
								(n) => !remaining.includes(n),
							);
							s.detail(
								restarted.length > 0
									? `${plural(restarted.length, "service")} restarted: ${restarted.join(", ")}`
									: "No service was restarted",
							);
							serviceNote =
								restarted.length > 0
									? `, ${plural(restarted.length, "service")} restarted`
									: "";
							if (remaining.length > 0) {
								rec.held({
									what: "Services",
									reason: "restart",
									detail: cut(
										`needrestart does not restart these by itself: ${remaining.join(", ")}`,
										500,
									),
								});
								serviceNote += `, ${waits(remaining.length, "still ")} for a restart`;
							}
						});
					} catch (error) {
						return installedButFailed("restarting services failed", error);
					}
				}
			}
		} catch (error) {
			return installedButFailed(
				"looking for services to restart failed",
				error,
			);
		}

		// The list of the last check is out of date now: look again (best effort; it must also be over before a reboot).
		try {
			await d.apt.checkAndWait(null, CHECK_MS, signal);
		} catch (error) {
			rec.log(`The check after the install failed: ${messageOf(error)}`);
		}

		// 4. Reboot
		// When the log of the install was not read, the script may have held a kernel back: the class of the listed packages
		// says nothing then, and only what the host itself reports (reboot-required, needrestart) starts a reboot.
		const rebootClass = logRead
			? classes.reboot.filter((p) => installedNames.includes(p.name))
			: [];
		const needed =
			d.rebootRequired().required ||
			rebootClass.length > 0 ||
			kernelPending ||
			kernelsInstalled.length > 0;
		if (!needed) return { outcome: "updated", summary: cut(installed()) };

		/** The run ends without a reboot and without asking for one: why, and what happened to the machines. */
		const holds = (hold: KernelHold, note = ""): PipelineResult => {
			const { why, newest } = hold;
			rec.held({
				what: "Kernel",
				reason: "other",
				detail: cut(
					`${kernelHoldText(hold).detail}${note ? ` ${note}` : ""}`,
					500,
				),
			});
			const because =
				why === "unreadable"
					? "no reboot: /boot cannot be read"
					: why === "incomplete"
						? `do not reboot: kernel ${newest} has no initramfs`
						: `no reboot: the last start did not use kernel ${newest}`;
			return {
				outcome: "updated",
				summary: cut(installed(`, ${because}${note ? `. ${note}` : ""}`)),
				level: "warn",
			};
		};
		// Before every way out that asks for a reboot: whatever wants one (a library, needrestart, the flag, a kernel of this
		// run), it would start the first kernel of the boot menu. One that the last start did not use may be why the owner had to
		// choose the older one, and one without its initramfs does not start at all. Not by itself, and nobody is asked to.
		const hold = d.kernelHold();
		if (hold) return holds(hold);

		if (!settings.allowReboot) {
			rec.held({
				what: "Reboot",
				reason: "reboot",
				detail: cut(
					`A reboot is needed to finish the update${
						rebootClass.length > 0
							? ` (${rebootClass.map((p) => p.name).join(", ")})`
							: ""
					}. Auto-update may not reboot this host.`,
					500,
				),
			});
			return {
				outcome: "updated",
				summary: cut(installed(", a reboot is waiting")),
				rebootWaiting: true,
			};
		}

		// With the encrypted state the host is locked after a reboot until the owner unlocks it: the run never reboots by itself,
		// whatever the setting says. It ends the way a run that may not reboot ends, and Home offers the Reboot button.
		const locked = async (): Promise<boolean> =>
			d.stateLockedFresh
				? await d.stateLockedFresh()
				: (d.stateLocked?.() ?? false);
		if (await locked()) {
			rec.held({
				what: "Reboot",
				reason: "reboot",
				detail: cut(
					`A reboot is needed to finish the update. The encrypted state needs you to unlock it after a reboot, so auto-update does not reboot this host by itself. Reboot when you can unlock it.`,
					500,
				),
			});
			return {
				outcome: "updated",
				summary: cut(
					installed(", a reboot is waiting for you (unlock needed)"),
				),
				rebootWaiting: true,
			};
		}

		// A reboot that cannot start (an apt run, a backup, a build) is found out before any machine is stopped.
		/** The reboot waits for the owner: the reason, and what happened to the machines. */
		const rebootWaits = (blocker: string, note = ""): PipelineResult => {
			rec.held({
				what: "Reboot",
				reason: "other",
				detail: cut(
					`A reboot is needed and allowed, but it could not start now: ${blocker}. Reboot the host when that is over.${note ? ` ${note}` : ""}`,
					500,
				),
			});
			return {
				outcome: "updated",
				summary: cut(
					installed(
						`, the reboot did not start (${blocker}), it is waiting${note ? `. ${note}` : ""}`,
					),
				),
				rebootWaiting: true,
			};
		};
		const blocker = await d.rebootBlocker();
		if (blocker !== null) return rebootWaits(blocker);

		// Running machines stop cleanly first; one that does not stop in time is powered off (never after a cancel). Every path from
		// here on that does not end in a reboot starts them again.
		const stoppedByRun: string[] = [];
		const startAgain = async (): Promise<string> => {
			if (stoppedByRun.length === 0) return "";
			const started: string[] = [];
			const failed: string[] = [];
			const going: string[] = [];
			let on: string[] | null;
			try {
				on = d.machines.running();
			} catch {
				on = null;
			}
			const startOne = async (name: string): Promise<void> => {
				try {
					await d.machines.power(name, "start");
					started.push(name);
				} catch (error) {
					rec.log(`Starting ${name} again failed: ${messageOf(error)}`);
					failed.push(name);
				}
			};
			// The machines that are off come first: neo may stop while the others are waited for (up to three minutes).
			for (const name of stoppedByRun)
				if (!on?.includes(name)) await startOne(name);
			// A machine that was asked to shut down and is not off yet (the run was cancelled while it went down) is neither started
			// (it is running) nor forced: it gets the time it needs, and is left alone when that is not enough.
			const stillOn = stoppedByRun.filter((name) => on?.includes(name));
			const off = await Promise.all(
				stillOn.map((name) =>
					d
						.waitStopped(name, STOP_MS, new AbortController().signal)
						.catch(() => false),
				),
			);
			for (const [i, name] of stillOn.entries()) {
				if (off[i]) await startOne(name);
				else going.push(name);
			}
			return [
				started.length > 0
					? `The machines were started again: ${started.join(", ")}.`
					: "",
				failed.length > 0
					? `${failed.join(", ")} could not be started again.`
					: "",
				going.length > 0
					? `${going.join(", ")} ${going.length === 1 ? "is" : "are"} still shutting down and left alone.`
					: "",
			]
				.filter(Boolean)
				.join(" ");
		};
		/** The run was cancelled before the host went down: nothing is forced off, nothing reboots, the machines come back. */
		const cancelled = async (): Promise<PipelineResult> => {
			const note = await startAgain();
			rec.held({
				what: "Reboot",
				reason: "other",
				detail: cut(
					`The run was cancelled before the reboot. A reboot is still needed to finish the update.${note ? ` ${note}` : ""}`,
					500,
				),
			});
			return {
				outcome: "updated",
				summary: cut(
					installed(
						`, cancelled before the reboot, it is waiting${note ? `. ${note}` : ""}`,
					),
				),
				level: "warn",
				rebootWaiting: true,
			};
		};
		try {
			await rec.step("Stop machines", async (s) => {
				const running = d.machines.running();
				if (running.length === 0) {
					s.detail("No machine is running");
					return;
				}
				stoppedByRun.push(...running);
				// the names are in the run before anything waits: a neo that stops now still tells the next start whom to start
				s.detail(`Stopping: ${running.join(", ")}`);
				await Promise.all(
					running.map((name) =>
						d.machines.power(name, "shutdown").catch((error) => {
							rec.log(`Shutting down ${name} failed: ${messageOf(error)}`);
						}),
					),
				);
				const stopped = await Promise.all(
					running.map((name) => d.waitStopped(name, STOP_MS, signal)),
				);
				// A cancel makes the wait return at once: a machine that is still going down is not one that did not stop in time.
				if (signal.aborted) {
					s.detail(
						`Cancelled while the machines were stopping: ${running.join(", ")}`,
					);
					return;
				}
				const forced = running.filter((_, i) => !stopped[i]);
				for (const name of forced) await d.machines.power(name, "forceOff");
				// the names are read again if the reboot does not happen (`createHostSettle`)
				s.detail(
					forced.length === 0
						? `${plural(running.length, "machine")} stopped: ${running.join(", ")}`
						: `${plural(running.length, "machine")} stopped: ${running.join(", ")}; ${forced.join(", ")} forced off after 3 minutes`,
				);
			});
		} catch (error) {
			return installedButFailed(
				"the machines could not be stopped",
				error,
				await startAgain(),
			);
		}
		if (signal.aborted) return await cancelled();

		// The machines took up to three minutes to stop: a backup or a build may have started meanwhile, and would be cut off.
		const blockerNow = await d.rebootBlocker();
		if (signal.aborted) return await cancelled();
		// so may a kernel installed by hand, half done perhaps: the hold is asked again too
		const holdNow = d.kernelHold();
		if (holdNow) return holds(holdNow, await startAgain());
		if (blockerNow !== null) return rebootWaits(blockerNow, await startAgain());
		// The machines took minutes to stop: an encryption of the system disk may have been armed meanwhile (the state is read fresh,
		// not from the last poll). The reboot is the last thing that can still be held back.
		// A read that throws is no answer: the machines are off by now, so it counts as locked (fail closed, no reboot) and they start again.
		let lockedNow = true;
		try {
			lockedNow = await locked();
		} catch {
			lockedNow = true;
		}
		if (lockedNow)
			return rebootWaits(
				"the host would wait for a password or an unfinished step after the reboot (an encryption of the system disk was armed, the state is locked, or it could not be read)",
				await startAgain(),
			);

		d.audit("autoupdate.host.reboot", "host");
		// The boot is named in the step: the next start compares it with its own (a clock that was corrected after the boot
		// cannot tell a reboot from none).
		const bootBefore = d.bootId();
		// The kernel this run brought, of the flavour that runs now: the next start says whether it really runs.
		const flavour = kernelFlavour(d.kernelRelease?.() ?? "");
		const releases = kernelsInstalled.map((k) => kernelReleaseOf(k.image));
		const expected =
			releases.find((r) => kernelFlavour(r) === flavour) ?? releases[0];
		rec.leave(
			"Reboot",
			`Waiting for the host to restart${bootBefore ? ` (boot ${bootBefore})` : ""}${expected ? ` (kernel ${expected})` : ""}`,
		);
		try {
			await d.reboot();
		} catch (error) {
			return installedButFailed(
				"the reboot could not be started",
				error,
				await startAgain(),
			);
		}
		// neo stops with the host: the run stays open, and the next start settles it (`createHostSettle`).
		await d.sleep(REBOOT_WAIT_MS, signal);
		if (signal.aborted)
			return {
				outcome: "updated",
				summary: "The host is restarting",
				leaveOpen: true,
			};
		const note = await startAgain();
		return {
			outcome: "failed",
			summary: cut(said(`The reboot did not happen${note ? `. ${note}` : ""}`)),
			level: "warn",
		};
	};
}

export interface HostSettleDeps {
	/** When the host booted (epoch milliseconds). */
	bootedAt(): number;
	setSteps(runId: string, steps: RunStep[]): void;
	clock(): number;
	/** The boot id now (see `HostPipelineDeps.bootId`). */
	bootId(): string | null;
	/** `uname -r` of the running kernel. */
	kernelRelease?(): string;
	/** The state of a machine now (null when it is not known: it is then treated as off). */
	machineState(name: string): MachineState | null;
	/** Starts these machines (a host that did not reboot, all of them off); answers the ones that started. */
	startMachines(names: string[]): Promise<string[]>;
	/** Resumes these machines (paused or suspended after a neo restart); answers the ones that run again. */
	resumeMachines(names: string[]): Promise<string[]>;
}

const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The machines the `Stop machines` step stopped: its detail reads `Stopping: a, b` while they go down, `N machines stopped: a,
 * b[; c forced off ...]` when they are down, and `Cancelled while the machines were stopping: a, b` after a cancel.
 */
function stoppedMachines(steps: RunStep[]): { names: string[]; cut: boolean } {
	const step = steps.find((s) => s.name === "Stop machines");
	const detail = step?.detail ?? "";
	// The recorder keeps 500 characters: the last name of a detail that long may be the start of another name (`web-2` read as
	// `web`), and starting that machine would be wrong. It is left out, and the owner is told.
	const cut = detail.length >= MAX_DETAIL;
	const m = /stopp(?:ed|ing): ([^;]*)/i.exec(detail);
	const names = (m?.[1] ?? "")
		.split(", ")
		.map((n) => n.trim())
		.filter((n) => MACHINE_NAME.test(n));
	return { names: cut ? names.slice(0, -1) : names, cut };
}

/**
 * Closes a host run that was left open by a reboot. The host has booted after the `Reboot` step began: the update is done.
 * Otherwise the reboot did not happen. Any other open run is left to the default (interrupted).
 */
export function createHostSettle(
	d: HostSettleDeps,
): (
	run: RunRow,
	ctx?: { live: boolean },
) => Promise<PipelineResult | null | "wait"> {
	return async (run, ctx = { live: false }) => {
		const steps = run.steps;
		const last = steps.at(-1);
		const said = (summary: string): string =>
			cut(withHeldKernel(summary, heldKernelOf(run.held)));
		/** Starts the machines the run turned off, and says what came of it ("" when none was named and the list is whole). */
		const startStopped = async (): Promise<string> => {
			const { names, cut: listCut } = stoppedMachines(steps);
			const cutNote =
				"More machines may have been stopped than can be read back: check that none is off.";
			if (names.length === 0) return listCut ? cutNote : "";
			// Only a machine that is off is started: one that already runs again (the cancelled run started it) is no failure, and
			// one that is still going down (or crashed) cannot be started yet.
			const stateOf = (name: string): MachineState | null => {
				try {
					return d.machineState(name);
				} catch {
					return null;
				}
			};
			const off = names.filter((n) => {
				const s = stateOf(n);
				return s === null || s === "stopped";
			});
			const notOff = names.filter((n) => {
				const s = stateOf(n);
				return s === "stopping" || s === "crashed";
			});
			// A machine that is paused was running when the run stopped it: it is resumed, and named. `resume` does not wake a
			// suspended one (power management: the machine service refuses it), so that one is named with what to do.
			const frozen = names.filter((n) => stateOf(n) === "paused");
			const asleep = names.filter((n) => stateOf(n) === "suspended");
			const started =
				off.length > 0
					? await d.startMachines(off).catch(() => [] as string[])
					: [];
			const failed = off.filter((n) => !started.includes(n));
			const resumed =
				frozen.length > 0
					? await d.resumeMachines(frozen).catch(() => [] as string[])
					: [];
			const notResumed = frozen.filter((n) => !resumed.includes(n));
			return [
				listCut ? cutNote : "",
				started.length > 0
					? `The machines were started again: ${started.join(", ")}.`
					: "",
				failed.length > 0
					? `${failed.join(", ")} could not be started again.`
					: "",
				resumed.length > 0
					? `The machines were resumed: ${resumed.join(", ")}.`
					: "",
				notResumed.length > 0
					? `${notResumed.join(", ")} could not be resumed; check ${notResumed.length === 1 ? "it" : "them"}.`
					: "",
				...asleep.map(
					(n) => `${n} is suspended; wake it (resuming does not apply).`,
				),
				...notOff.map((n) =>
					stateOf(n) === "crashed"
						? `${n} has crashed; switch it off, then start it.`
						: `${n} is still shutting down; start it when it is off.`,
				),
			]
				.filter(Boolean)
				.join(" ");
		};
		// neo stopped while the machines went down, or after they were down and before the reboot began: the machines the run
		// turned off are on again, and the run says the reboot did not happen.
		if (last?.name === "Stop machines") {
			const note = await startStopped();
			const now = d.clock();
			if (last.state === "running")
				d.setSteps(
					run.id,
					steps.map((s) =>
						s === last ? { ...s, state: "failed", endedAt: now } : s,
					),
				);
			return {
				outcome: "failed",
				summary: said(
					`Interrupted: neod restarted, and the reboot did not happen.${note ? ` ${note}` : ""}`,
				),
				level: "warn",
				// the update is installed and the reboot is still needed: the owner is told
				rebootWaiting: true,
			};
		}
		if (last?.name !== "Reboot" || last.state !== "running") return null;
		const now = d.clock();
		// The boot id the run saw at the Reboot step is the safest witness; the clock (now minus the uptime) is the fallback.
		const before = /\(boot ([0-9a-f-]{36})\)/.exec(last.detail ?? "")?.[1];
		const bootNow = d.bootId();
		const rebooted =
			before && bootNow ? before !== bootNow : d.bootedAt() > last.startedAt;
		// A tick sees the run open while neo is alive: the run was left open because its job was cancelled during the wait. The
		// host may still be going down (the helper took the reboot a moment ago): give it the time the pipeline itself waits.
		if (ctx.live && !rebooted && now - last.startedAt < REBOOT_WAIT_MS)
			return "wait";
		// The kernel the run installed (named in the step) against the one that runs now.
		const expected = /\(kernel ([0-9a-z.+~-]{1,80})\)/.exec(
			last.detail ?? "",
		)?.[1];
		const running = expected ? d.kernelRelease?.() : undefined;
		const oldKernel = running !== undefined && running !== expected;
		const restarted =
			running === undefined
				? "The host restarted"
				: oldKernel
					? `The host restarted, but it still runs kernel ${running}, not the new ${expected}`
					: `The host restarted and runs kernel ${running}`;
		const patched: RunStep[] = steps.map((s) =>
			s === last
				? {
						...s,
						state: rebooted ? "done" : "failed",
						endedAt: now,
						detail: rebooted ? restarted : "The reboot did not happen",
					}
				: s,
		);
		d.setSteps(run.id, patched);
		if (rebooted)
			return {
				outcome: "updated",
				summary: said(restarted),
				...(oldKernel ? { level: "warn" as const } : {}),
			};
		// The machines were stopped for a reboot that did not come: they run again.
		const note = await startStopped();
		return {
			outcome: "failed",
			summary: said(`The reboot did not happen${note ? `. ${note}` : ""}`),
			level: "warn",
		};
	};
}
