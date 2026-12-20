import { type DockerDriver, execFileResult, type HostExec } from "@neo/host";
import {
	type Machine,
	NeoError,
	VULN_DB_OLD_DAYS,
	VULN_DB_TOO_OLD_DAYS,
	type VulnDbStatus,
	type VulnTargetKind,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import { createVulnDbUpdateJob } from "../jobs/kinds/vuln-db-update.js";
import { createVulnImageCheckJob } from "../jobs/kinds/vuln-image-check.js";
import { createVulnScanJob } from "../jobs/kinds/vuln-scan.js";
import type { JobService } from "../jobs/service.js";
import type { VmStore } from "../maintenance/vm-store.js";
import { createVulnQueue, type VulnQueue, type VulnSubmit } from "./queue.js";
import { readHostRootfsInput } from "./rootfs.js";
import { createVulnSchedule, type VulnSchedule } from "./schedule.js";
import { createVulnStore, type VulnStore } from "./store.js";
import {
	listTargets,
	rootfsInputOf,
	type ScanTarget,
	type TargetSources,
} from "./targets.js";
import { createTrivy, NOT_INSTALLED, type Trivy } from "./trivy.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const STATUS_TTL_MS = 60_000;

export interface VulnsOptions {
	db: Db;
	clock: () => number;
	jobs: JobService;
	vmStore: VmStore;
	machines: () => Machine[];
	/** Absent without the `docker` feature: no image targets. */
	docker?: {
		driver: Pick<DockerDriver, "images">;
		updates: { usedRefs(): Promise<string[]> };
		/** Whether the reference needs a registry login (those images are not checked before they are pulled). */
		needsLogin: (ref: string) => boolean;
	};
	onError: (what: string, error: unknown) => void;
	/** Paths of the scanner (`NEO_TRIVY_BIN`, `NEO_TRIVY_CACHE`, `NEO_TMP`) and of the host's package files (tests). */
	config?: {
		bin?: string;
		cacheDir?: string;
		tmpDir?: string;
		hostRoot?: string;
	};
	/** Replaces the scanner (tests). */
	trivy?: Trivy;
	exec?: HostExec;
	schedule?: {
		tickMs?: number;
		firstDelayMs?: number;
		zone?: string;
		/** False: not yet (the catch-up gate after neo started). Default: always. */
		gate?: () => boolean;
	};
}

export interface Vulns {
	store: VulnStore;
	trivy: Trivy;
	queue: VulnQueue;
	schedule: VulnSchedule;
	/** What a full scan covers now. */
	targets(): Promise<ScanTarget[]>;
	/** The database's age and what it means (cached for a minute). */
	dbStatus(): Promise<VulnDbStatus>;
	/** The last answer of `dbStatus` without waiting (null before the first); asks again in the background when it is stale. */
	dbStatusNow(): VulnDbStatus | null;
	/** Asks for a scan of every target, or of the named ones; waits behind a running scanner job. */
	scan(
		targets: "all" | Array<{ kind: VulnTargetKind; ref: string }>,
	): Promise<VulnSubmit>;
	/** Asks for "Check new image". */
	checkImage(ref: string, digest: string): Promise<VulnSubmit>;
	/** The host's apt upgrade has just succeeded: scan the host again. */
	hostUpgraded(): void;
	start(): void;
	stop(): void;
}

export function createVulns(o: VulnsOptions): Vulns {
	const { clock } = o;
	const tmpDir = o.config?.tmpDir ?? "/var/lib/neo/tmp";
	const store = createVulnStore(o.db);
	const trivy =
		o.trivy ??
		createTrivy({
			exec: o.exec ?? execFileResult,
			...(o.config?.bin ? { bin: o.config.bin } : {}),
			...(o.config?.cacheDir ? { cacheDir: o.config.cacheDir } : {}),
			tmpDir,
			inheritEnv: process.env,
		});
	const queue = createVulnQueue({ jobs: o.jobs, onError: o.onError });
	const schedule = createVulnSchedule({
		clock,
		store,
		trivy,
		queue,
		onError: o.onError,
		...o.schedule,
	});

	const sources: TargetSources = {
		machines: o.machines,
		vmStore: o.vmStore,
		...(o.docker
			? {
					docker: {
						usedRefs: () => o.docker?.updates.usedRefs() ?? Promise.resolve([]),
						images: () => o.docker?.driver.images() ?? Promise.resolve([]),
					},
				}
			: {}),
		hostInput: () => readHostRootfsInput(o.config?.hostRoot ?? "/"),
	};
	const targets = () => listTargets(sources);

	// ---- the database's age ----
	let cached: { at: number; value: VulnDbStatus } | null = null;
	const invalidate = () => {
		cached = null;
	};
	let inflight: Promise<VulnDbStatus> | null = null;
	const dbStatus = (): Promise<VulnDbStatus> => {
		if (cached && clock() - cached.at < STATUS_TTL_MS)
			return Promise.resolve(cached.value);
		inflight ??= readDbStatus().finally(() => {
			inflight = null;
		});
		return inflight;
	};
	async function readDbStatus(): Promise<VulnDbStatus> {
		const now = clock();
		let value: VulnDbStatus;
		try {
			const v = await trivy.version();
			if (v.dbDate === null)
				value = {
					state: "missing",
					dbDate: null,
					ageDays: null,
					message: "The vulnerability database has not been downloaded yet",
				};
			else {
				const days = Math.max(0, Math.floor((now - v.dbDate) / DAY_MS));
				const state =
					days > VULN_DB_TOO_OLD_DAYS
						? "too-old"
						: days > VULN_DB_OLD_DAYS
							? "old"
							: "ok";
				value = {
					state,
					dbDate: v.dbDate,
					ageDays: days,
					message:
						state === "ok"
							? null
							: `The vulnerability database is ${days} days old${state === "too-old" ? "; scans are paused until it is updated" : ""}`,
				};
			}
		} catch (error) {
			const text = error instanceof Error ? error.message : String(error);
			value =
				text === NOT_INSTALLED
					? {
							state: "not-installed",
							dbDate: null,
							ageDays: null,
							message: NOT_INSTALLED,
						}
					: {
							state: "error",
							dbDate: null,
							ageDays: null,
							message: text.slice(0, 300),
						};
		}
		cached = { at: now, value };
		return value;
	}

	// ---- the jobs: all of them run inside the server ----
	o.jobs.register(
		createVulnScanJob(() => ({
			trivy,
			store,
			clock,
			targets,
			rootfsInput: (t) => rootfsInputOf(sources, t),
			tmpDir,
		})) as never,
	);
	o.jobs.register(
		createVulnDbUpdateJob(() => ({ trivy, onUpdated: invalidate })) as never,
	);
	o.jobs.register(
		createVulnImageCheckJob(() => ({
			trivy,
			store,
			clock,
			needsLogin: (ref) => o.docker?.needsLogin(ref) ?? false,
			localDigest: async (ref) => {
				if (!o.docker) return null;
				const images = await o.docker.driver.images();
				const target = (await targets()).find(
					(t) => t.kind === "image" && t.ref === ref,
				);
				const image = images.find((i) => i.id === target?.imageId);
				return image?.id ?? null;
			},
		})) as never,
	);

	let stopSettled: (() => void) | null = null;
	return {
		store,
		trivy,
		queue,
		schedule,
		targets,
		dbStatus,
		dbStatusNow() {
			if (!cached || clock() - cached.at >= STATUS_TTL_MS)
				void dbStatus().catch(() => undefined);
			return cached?.value ?? null;
		},
		scan(targetsToScan) {
			return queue.submit({
				kind: "vuln.scan",
				params: { targets: targetsToScan },
				key:
					targetsToScan === "all"
						? "scan-all"
						: `scan:${targetsToScan.map((t) => `${t.kind}:${t.ref}`).join(",")}`,
			});
		},
		checkImage(ref, digest) {
			if (!o.docker)
				throw new NeoError("UNAVAILABLE", "Docker is not available here");
			return queue.submit({
				kind: "vuln.image.check",
				params: { ref, digest },
				key: `image-check:${ref}:${digest}`,
			});
		},
		hostUpgraded() {
			void schedule.scanTarget("host", "host");
		},
		start() {
			schedule.start();
			if (stopSettled) return;
			// after an install or an update the target is scanned again; a database update changes the status
			stopSettled = o.jobs.onSettled((view, params) => {
				const p = (params ?? {}) as Record<string, unknown>;
				if (view.kind === "vuln.db.update") invalidate();
				if (view.state !== "succeeded") return;
				if (
					view.kind === "maintenance.vm.upgrade" &&
					typeof p.machineId === "string"
				)
					void schedule.scanTarget("vm", p.machineId);
				else if (view.kind === "image.update" && typeof p.ref === "string")
					void schedule.scanTarget("image", p.ref);
			});
		},
		stop() {
			schedule.stop();
			queue.stop();
			stopSettled?.();
			stopSettled = null;
		},
	};
}
