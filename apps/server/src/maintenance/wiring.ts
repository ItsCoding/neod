import type { DockerDriver, TerminalDriver } from "@neo/host";
import type {
	AptRun,
	AptStatusView,
	AssistantModel,
	AttentionItem,
	ExposureTier,
	Machine,
	MachineDetail,
	NeoUpdateState,
} from "@neo/shared";
import type { Usage } from "../assistant/usage.js";
import { writeAudit } from "../auth/audit.js";
import { hostZone } from "../backups/time.js";
import { createAnalyzer } from "../changelogs/analyze.js";
import { type ImageDeps, ociLabels } from "../changelogs/images.js";
import {
	type Changelogs,
	type ChangelogsDeps,
	createChangelogs,
} from "../changelogs/service.js";
import { type StackSource, stackSetups } from "../changelogs/setup.js";
import { createReportStore } from "../changelogs/store.js";
import type { Db } from "../db/open.js";
import { repoKey } from "../docker/update-check.js";
import { createChangelogRunJob } from "../jobs/kinds/changelog-run.js";
import {
	createVmAptUpgradeJob,
	type VmAptUpgradeDeps,
} from "../jobs/kinds/vm-apt-upgrade.js";
import type { JobService } from "../jobs/service.js";
import { VULN_JOB_KINDS } from "../vulns/queue.js";
import { createVulns, type Vulns } from "../vulns/service.js";
import { imageIdOf } from "../vulns/targets.js";
import { createVulnViews, type VulnViews } from "../vulns/view.js";
import { exposureOf, loadExposureFacts } from "./exposure.js";
import { createOverview, type Overview } from "./overview.js";
import { createRemoteExec } from "./remote-exec.js";
import { createSudoPasswords, type SudoPasswords } from "./sudo.js";
import { createVmCollector, type VmCollector } from "./vm-collect.js";
import { createVmStore } from "./vm-store.js";

/** Calls of one kind from one place are let through at most this often (Check all, a VM's check). */
export const CHECK_GAP_MS = 30_000;

export interface MaintenanceOptions {
	db: Db;
	clock: () => number;
	jobs: JobService;
	/** What reaches the VMs: the terminal driver, or on the mock host a pretend Debian VM (never a command on this machine). */
	terminal: Pick<TerminalDriver, "runScript" | "spawnRemote">;
	/** Absent without the `machines` feature: no VM rows. */
	machines?: {
		list(): Machine[];
		get(name: string): Promise<MachineDetail>;
	};
	/** Whether neo has terminal access to the machine (an enrolment). */
	isEnrolled: (machineId: string) => boolean;
	apt: {
		status(): Promise<AptStatusView>;
		check(actor: string | null): Promise<AptRun>;
	};
	/** Absent without the `docker` feature: no image rows. */
	docker?: {
		driver: Pick<DockerDriver, "containers" | "images">;
		/** Whether the reference needs a registry login (such images are not checked before they are pulled). */
		needsLogin?: (ref: string) => boolean;
		updates: {
			status(ref: string): {
				checkedAt: number;
				available: boolean;
				remoteDigest: string | null;
				error: string | null;
			} | null;
			usedRefs(): Promise<string[]>;
			checkAll(opts?: { manual?: boolean }): Promise<void>;
			/** The checks that ended jobs asked for are stored (`ImageUpdates.idle`). */
			idle?(): Promise<void>;
		};
	};
	neo?: { state(): Promise<NeoUpdateState> };
	/** Paths of the vulnerability scanner (`NEO_TRIVY_BIN`, `NEO_TRIVY_CACHE`, `NEO_TMP`); unset ones take the installer's. */
	vulns?: {
		bin?: string | undefined;
		cacheDir?: string | undefined;
		tmpDir?: string | undefined;
		hostRoot?: string | undefined;
		/** Replaces the scanner (tests). */
		trivy?: Vulns extends { trivy: infer T } ? T : never;
		schedule?: { tickMs?: number; firstDelayMs?: number; zone?: string };
	};
	hostname: () => string;
	onError: (what: string, error: unknown) => void;
	/** Timer settings of the VM collector (tests). */
	collector?: { intervalMs?: number; firstDelayMs?: number };
	/** Settings of the upgrade job's follower (tests). */
	upgrade?: Pick<VmAptUpgradeDeps, "pollMs" | "drainMs" | "maxMs">;
	/** The changelog reports (M3). Absent: no `changelogs` service and no `changelog.run` job. */
	changelogs?: ChangelogOptions;
	/** The catch-up gates of the schedules after neo started (`catchup.ts`); absent: the schedules run as soon as they are due. */
	catchUp?: { vulns?: () => boolean; changelogs?: () => boolean };
}

/** What the changelog reports need from the rest of the server. */
export interface ChangelogOptions {
	/** The Anthropic key of the Assistant, read for each call. */
	apiKey(): string | undefined;
	/** The Assistant's current model setting. */
	model(): AssistantModel;
	usage: Pick<Usage, "recordMaintenance" | "sourceMonthMicros">;
	/** The fake Anthropic's address and `fetch` (tests). */
	baseURL?: string;
	fetch?: typeof fetch;
	maxRetries?: number;
	/** Replaces `fetch` for GitHub (tests). */
	github?: { fetch?: typeof fetch };
	/** Reads the labels of an image in its registry. Absent: image groups cannot be read. */
	remoteLabels?: ImageDeps["remoteLabels"];
	/** Where the compose files and secret names of stacks come from (for image reports). */
	stacks?: StackSource;
	hostServices?: ChangelogsDeps["hostServices"];
	zone?: () => string;
	scheduleTickMs?: number;
}

export interface Maintenance {
	overview: Overview;
	/** The changelog reports; absent when `MaintenanceOptions.changelogs` is. */
	changelogs?: Changelogs;
	/** Trivy: the scan jobs, the findings and the schedule (Maintenance M2). */
	vulns: Vulns;
	/** The findings as the Vulnerabilities tab reads them: grouped by exposure, with the fix state. */
	vulnViews: VulnViews;
	/** What the registry says about an image reference (the digest "Check new image" scans), or null. */
	imageUpdate(
		ref: string,
	): { available: boolean; remoteDigest: string | null } | null;
	/** Whether the image reference needs a registry login. */
	imageNeedsLogin(ref: string): boolean;
	vmCollector: VmCollector;
	/** One short command in a VM over its enrolled ssh account (auto-update: sudo check, boot id, reboot). Absent without a terminal driver that can reach VMs. */
	exec?: ReturnType<typeof createRemoteExec>;
	/** The sudo passwords of runs that were just started (memory only). */
	sudo: SudoPasswords;
	machineName(machineId: string): string | null;
	/** The machine was deleted: what is stored about its updates goes. */
	machineDeleted(machineId: string): void;
	/**
	 * Lets a call through when the last one with this key was more than `CHECK_GAP_MS` ago, and counts it as made. The
	 * routers use it to keep Check all and a VM's check from being pressed in a row.
	 */
	allow(key: string): boolean;
	/** Starts the host check, the VM collection and the image check; returns once they have started. */
	checkAll(actor: string | null): Promise<void>;
	/** What the header shows: whether a Check all is still going, and when data was last brought up to date. */
	status(): Promise<{ checking: boolean; checkedAt: number | null }>;
	/** The newest runs of a VM upgrade, newest first. */
	vmUpgrades(machineId: string): ReturnType<JobService["list"]>;
	/** The number of targets with security updates waiting, for the Dock badge. */
	securityTargets(): Promise<number>;
	start(): void;
	stop(): void;
	attention(): AttentionItem[];
}

export function createMaintenance(o: MaintenanceOptions): Maintenance {
	const { db, clock } = o;
	const sudo = createSudoPasswords();
	const store = createVmStore(db);
	const machinesNow = (): Machine[] => o.machines?.list() ?? [];
	const upgrades = (machineId: string) => {
		const name = machinesNow().find((m) => m.id === machineId)?.name;
		return name === undefined
			? []
			: o.jobs
					.list({ kind: "maintenance.vm.upgrade" })
					.filter((j) => j.target === name);
	};
	const vmCollector = createVmCollector({
		store,
		terminal: o.terminal,
		machines: machinesNow,
		isEnrolled: o.isEnrolled,
		clock,
		latestUpgrade: (machineId) => {
			const job = upgrades(machineId)[0];
			return job ? { jobId: job.id, state: job.state } : null;
		},
		onError: (error) => o.onError("vm collection", error),
		...o.collector,
	});

	// The VM upgrade runs inside the server: it needs the password in memory, the terminal driver with its keys and the collector.
	const terminal = o.terminal;
	if (terminal.spawnRemote) {
		const spawnRemote = terminal.spawnRemote.bind(terminal);
		o.jobs.register(
			createVmAptUpgradeJob(() => ({
				terminal: { spawnRemote },
				machines: machinesNow,
				coverage: (m) => vmCollector.coverage(m),
				sudo,
				collect: (id) => vmCollector.collect(id),
				audit: (action, target, detail) =>
					writeAudit(db, clock(), {
						actor: "maintenance",
						action,
						target,
						detail,
					}),
				...o.upgrade,
			})) as never,
		);
	}

	const facts = () =>
		loadExposureFacts({
			db,
			machines: machinesNow,
			isBridged: async (m) => {
				if (!o.machines) return false;
				const detail = await o.machines.get(m.name);
				return detail.nics.some((nic) => nic.source.kind === "bridge");
			},
			imageStacks: async () => {
				const out: Record<string, string[]> = {};
				if (!o.docker) return out;
				for (const c of await o.docker.driver.containers({ all: true })) {
					if (c.project === null) continue;
					const stacks = out[c.image] ?? [];
					if (!stacks.includes(c.project)) stacks.push(c.project);
					out[c.image] = stacks;
				}
				return out;
			},
		});

	const docker = o.docker;
	const overview = createOverview({
		apt: o.apt,
		...(docker
			? {
					images: docker.updates,
					localDigest: async (ref: string) => {
						const key = repoKey(ref);
						const digest = (await docker.driver.images())
							.flatMap((i) => i.repoDigests)
							.find((d) => repoKey(d) === key);
						return digest?.split("@")[1] ?? null;
					},
					localDigests: async (ref: string) => {
						const key = repoKey(ref);
						return (await docker.driver.images())
							.flatMap((i) => i.repoDigests)
							.filter((d) => repoKey(d) === key)
							.map((d) => d.split("@")[1] ?? "");
					},
					containerCounts: async () => {
						const counts: Record<string, number> = {};
						for (const c of await docker.driver.containers({ all: true }))
							if (c.project !== null)
								counts[c.image] = (counts[c.image] ?? 0) + 1;
						return counts;
					},
				}
			: {}),
		...(o.neo ? { neo: o.neo } : {}),
		machines: machinesNow,
		vms: vmCollector,
		exposureFacts: facts,
		hostname: o.hostname,
		onError: o.onError,
	});

	// The changelog reports (M3). Their job runs inside the server too: it needs the Anthropic key, the terminal driver and the
	// Maintenance services.
	let changelogs: Changelogs | undefined;
	if (o.changelogs) {
		const c = o.changelogs;
		changelogs = createChangelogs({
			db,
			clock,
			store: createReportStore(db),
			analyzer: createAnalyzer({
				apiKey: c.apiKey,
				model: c.model,
				usage: c.usage,
				...(c.baseURL !== undefined ? { baseURL: c.baseURL } : {}),
				...(c.fetch ? { fetch: c.fetch } : {}),
				...(c.maxRetries !== undefined ? { maxRetries: c.maxRetries } : {}),
			}),
			model: c.model,
			usage: c.usage,
			jobs: o.jobs,
			...(o.catchUp?.changelogs ? { scheduleGate: o.catchUp.changelogs } : {}),
			overviewRows: () => overview.rows(),
			terminal: o.terminal,
			machines: machinesNow,
			...(docker && c.remoteLabels
				? {
						images: {
							// The labels of the image a container runs under this reference are the image's own.
							async localLabels(ref: string) {
								const running = (
									await docker.driver.containers({ all: true })
								).find((x) => x.image === ref);
								return running ? ociLabels(running.labels) : null;
							},
							remoteLabels: c.remoteLabels,
						},
					}
				: {}),
			...(c.github ? { github: c.github } : {}),
			...(o.neo
				? {
						neoState: () =>
							(o.neo as { state(): Promise<NeoUpdateState> }).state(),
					}
				: {}),
			...(c.stacks
				? {
						stackSetup: (names: string[]) =>
							stackSetups(names, c.stacks as StackSource, facts),
					}
				: {}),
			...(c.hostServices ? { hostServices: c.hostServices } : {}),
			zone: c.zone ?? hostZone,
			onError: o.onError,
			...(c.scheduleTickMs !== undefined
				? { scheduleTickMs: c.scheduleTickMs }
				: {}),
		});
		const service = changelogs;
		o.jobs.register(
			createChangelogRunJob(() => ({
				run: (ctx) => service.run(ctx),
			})) as never,
		);
	}

	const vulns = createVulns({
		db,
		clock,
		jobs: o.jobs,
		vmStore: store,
		machines: machinesNow,
		...(docker
			? {
					docker: {
						driver: docker.driver,
						updates: docker.updates,
						needsLogin: docker.needsLogin ?? (() => false),
					},
				}
			: {}),
		onError: o.onError,
		config: {
			...(o.vulns?.bin ? { bin: o.vulns.bin } : {}),
			...(o.vulns?.cacheDir ? { cacheDir: o.vulns.cacheDir } : {}),
			...(o.vulns?.tmpDir ? { tmpDir: o.vulns.tmpDir } : {}),
			...(o.vulns?.hostRoot ? { hostRoot: o.vulns.hostRoot } : {}),
		},
		...(o.vulns?.trivy ? { trivy: o.vulns.trivy } : {}),
		...(o.vulns?.schedule || o.catchUp?.vulns
			? {
					schedule: {
						...(o.vulns?.schedule ?? {}),
						...(o.catchUp?.vulns ? { gate: o.catchUp.vulns } : {}),
					},
				}
			: {}),
	});

	const imageUpdate = (ref: string) => {
		const s = docker?.updates.status(ref) ?? null;
		return s ? { available: s.available, remoteDigest: s.remoteDigest } : null;
	};
	const vulnViews = createVulnViews({
		store: vulns.store,
		clock,
		dbStatus: () => vulns.dbStatus(),
		activeJob: () => {
			const job = o.jobs
				.list({ active: true })
				.find((j) => VULN_JOB_KINDS.includes(j.kind));
			return job ? { jobId: job.id, kind: job.kind } : null;
		},
		queued: () => vulns.queue.pending(),
		targetName: (kind, ref) =>
			kind === "host"
				? o.hostname()
				: kind === "vm"
					? (machinesNow().find((m) => m.id === ref)?.name ?? ref)
					: ref,
		exposures: async (targets) => {
			const out = new Map<string, ExposureTier>();
			let known: Awaited<ReturnType<typeof facts>>;
			try {
				known = await facts();
			} catch (error) {
				o.onError("vulnerability exposure", error);
				return out;
			}
			for (const t of targets)
				out.set(
					`${t.kind}:${t.ref}`,
					exposureOf(
						t.kind === "host" ? { kind: "host" } : { kind: t.kind, ref: t.ref },
						known,
					),
				);
			return out;
		},
		updatesOf: async (kind, ref) => {
			if (kind === "vm") return store.get(ref)?.updates ?? null;
			const status = await o.apt.status().catch(() => null);
			return status?.lastCheck?.packages ?? null;
		},
		imageUpdate,
		localImageId: async (ref) =>
			docker ? imageIdOf(ref, await docker.driver.images()) : null,
		needsLogin: (ref) => docker?.needsLogin?.(ref) ?? false,
		knownTargets: () => vulns.targets(),
	});

	// Home reads `attention()` without waiting; the vulnerability items come from the last look, refreshed at most once a minute.
	let criticalPublic: string[] = [];
	let criticalAt = Number.NEGATIVE_INFINITY;
	let criticalBusy = false;
	const refreshCritical = () => {
		if (criticalBusy) return;
		criticalBusy = true;
		criticalAt = clock();
		vulnViews
			.criticalPublicTargets()
			.then((names) => {
				criticalPublic = names;
			})
			.catch((error) => o.onError("vulnerability attention", error))
			.finally(() => {
				criticalBusy = false;
			});
	};

	const lastCall = new Map<string, number>();
	let checking = 0;
	let checkedAt: number | null = null;

	return {
		overview,
		...(changelogs ? { changelogs } : {}),
		vulns,
		vulnViews,
		imageUpdate,
		imageNeedsLogin: (ref) => docker?.needsLogin?.(ref) ?? false,
		vmCollector,
		...(o.terminal.spawnRemote
			? {
					exec: createRemoteExec({
						spawnRemote: o.terminal.spawnRemote.bind(o.terminal),
					}),
				}
			: {}),
		sudo,
		machineName: (id) => machinesNow().find((m) => m.id === id)?.name ?? null,
		machineDeleted: (id) => {
			store.delete(id);
			vulns.store.deleteTarget({ kind: "vm", ref: id });
		},
		allow(key) {
			const now = clock();
			const last = lastCall.get(key);
			if (last !== undefined && now - last < CHECK_GAP_MS) return false;
			lastCall.set(key, now);
			return true;
		},
		async checkAll(actor) {
			checking += 1;
			const work: Promise<unknown>[] = [];
			try {
				// A check that is already running is fine: the page shows its result when it ends.
				await o.apt.check(actor).catch(() => undefined);
				work.push(
					vmCollector.collectAll(),
					...(docker ? [docker.updates.checkAll({ manual: true })] : []),
				);
			} finally {
				void Promise.allSettled(work).then((results) => {
					for (const r of results)
						if (r.status === "rejected") o.onError("check all", r.reason);
					checking -= 1;
					checkedAt = clock();
				});
			}
		},
		async status() {
			if (checkedAt !== null) return { checking: checking > 0, checkedAt };
			const apt = await o.apt.status().catch(() => null);
			return {
				checking: checking > 0,
				checkedAt: apt?.lastCheck?.checkedAt ?? null,
			};
		},
		vmUpgrades: (machineId) => upgrades(machineId).slice(0, 10),
		async securityTargets() {
			const rows = await overview.rows();
			return rows.filter((r) => r.state === "security").length;
		},
		start() {
			vmCollector.start();
			vulns.start();
			refreshCritical();
			changelogs?.start();
		},
		stop() {
			vmCollector.stop();
			vulns.stop();
			changelogs?.stop();
			sudo.clear();
		},
		attention() {
			const items: AttentionItem[] = [];
			let packages = 0;
			const names: string[] = [];
			for (const m of machinesNow()) {
				const view = vmCollector.view(m);
				if (view.coverage !== "ok") continue;
				const n = view.updates.filter((u) => u.security).length;
				if (n === 0) continue;
				packages += n;
				names.push(m.name);
			}
			if (packages > 0)
				items.push({
					id: "maintenance-vm-security",
					level: "warn",
					title: `${packages} security update${packages === 1 ? "" : "s"} waiting in ${names.length === 1 ? "a VM" : "VMs"}`,
					detail:
						`${names.sort().join(", ")}. Open Maintenance to install them.`.slice(
							0,
							500,
						),
					href: "/maintenance",
				});
			if (changelogs) items.push(...changelogs.attention());
			// Trivy (M2): a critical finding with a fix on something that is public, and a database that has got old
			if (clock() - criticalAt > 60_000) refreshCritical();
			for (const name of criticalPublic)
				items.push({
					id: `maintenance-vuln-critical:${name}`.slice(0, 120),
					level: "error",
					title:
						`Critical vulnerability with a fix on a public app: ${name}`.slice(
							0,
							200,
						),
					detail:
						"Open Maintenance > Vulnerabilities to see it and install the fix.",
					href: "/maintenance/vulnerabilities",
				});
			const db = vulns.dbStatusNow();
			if (db && (db.state === "old" || db.state === "too-old"))
				items.push({
					id: "maintenance-vuln-db-old",
					level: "warn",
					title: `Vulnerability database is ${db.ageDays} days old`,
					detail:
						"neod updates it at 02:30 every night. Check that this host can reach the internet.",
					href: "/maintenance/vulnerabilities",
				});
			return items;
		},
	};
}
