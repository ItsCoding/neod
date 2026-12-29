import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import type { DockerDriver } from "@neo/host";
import {
	ANONYMOUS_VOLUME,
	type AttentionItem,
	type BackupSubject,
	type BackupTarget,
	bindKey,
	bindSnapshotPath,
	bindTag,
	type DockerBackupRun,
	DockerBackupSchedule,
	type DockerBackupSettings,
	type DockerBackupSettingsPatch,
	type DockerRestoreInput,
	type DockerVolume,
	DumpEngine,
	itemTag,
	type MountId,
	NeoError,
	type RepositoryState,
	type RestorePoint,
	type RestorePointView,
	RetentionPolicy,
	ServiceName,
	StackBackupConfig,
	type StackBackupVolume,
	type StackName,
	StackVolumePlace,
	stackDataVolumeHash,
	stackItemId,
	UNREAD_DEPLOYED,
	VolumeName,
} from "@neo/shared";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { backupStack, dockerBackupRun } from "../../db/schema.js";
import {
	PRE_UPDATE_TAG,
	type VolumeBackupParams,
} from "../../jobs/kinds/volume-backup.js";
import type { VolumeRestoreParams } from "../../jobs/kinds/volume-restore.js";
import type { JobService } from "../../jobs/service.js";
import { readStorageSettings } from "../../machines/storage-settings.js";
import type { SecretStore } from "../../secrets/store.js";
import { NAS_ROOT } from "../../stacks/analyze.js";
import {
	firstSilent,
	mustAnswer,
	silentForBuild,
	UNREAD_COMPOSE,
} from "../../stacks/answers.js";
import type { StackData } from "../../stacks/data/service.js";
import { modelBinds, readModelBinds } from "../../stacks/files-protect.js";
import { isInside, type StackLayout } from "../../stacks/layout.js";
import type { StackRow } from "../../stacks/store.js";
import type { StorageService } from "../../storage/service.js";
import { keptByChoice, removeNotesOfSnapshots, runOfTags } from "../cleanup.js";
import { type DumpFailed, parseDumpFailures } from "../dumps/dump.js";
import type { DumpRestoreParams } from "../dumps/jobs.js";
import { dumpTag } from "../dumps/scripts.js";
import {
	type DumpLast,
	type DumpStore,
	DumpsService,
} from "../dumps/service.js";
import type { DumpTransport } from "../dumps/transport.js";
import { ItemStore, ownScheduleOf } from "../items/store.js";
import { BackupNotes } from "../notes.js";
import type { SubjectKind } from "../scheduler.js";
import {
	copyRoomProblem,
	roomProblem,
	type SpaceDeps,
	snapshotBytes,
} from "../space.js";
import { lastPlanned, nextPlanned, zonedParts } from "../time.js";
import { SNAPSHOT_ID, type VmResticPort, vmTag } from "../vm-restic.js";
import { type BindEnv, bindProblem, checkBind, storedBinds } from "./binds.js";
import { stackBackupProjectDir, stackBackupVolumes } from "./eligibility.js";
import {
	type ResticSetup,
	resticFailure,
	resticMakeFolder,
	resticRun,
	resticSnapshots,
	stackTag,
} from "./restic.js";
import {
	PASSWORD_SECRET,
	readDockerBackup,
	type StoredDockerBackup,
	stackBackupOn,
	writeDockerBackup,
} from "./settings.js";
import {
	copyVolumeName,
	gonePlaces,
	goneSentence,
	heldUnnamed,
	lackingUnnamed,
	placeId,
	placeKey,
	placeWords,
	planVolumeRestore,
	stackLiveVolumes,
	stackUses,
	storedUnnamed,
	type UnnamedSwitch,
	VolumePlaceError,
	type VolumeRestorePlan,
} from "./unnamed.js";

/** What Docker backups take from 2c's StorageService. */
export type BackupStorage = Pick<
	StorageService,
	"list" | "pathOf" | "ensureMounted" | "confinedDir" | "registerUser"
>;

const BackupParts = z.object({
	volumes: z.array(z.string()),
	project: z.boolean(),
	binds: z.array(z.string()),
	/** The places whose unnamed volumes it holds, with the volume each had then; absent in the parts of an older release. */
	places: z.array(StackVolumePlace.extend({ name: VolumeName })).default([]),
});
export type BackupParts = z.infer<typeof BackupParts>;
const StoredLast = BackupParts.extend({ at: z.number() });

/**
 * A part a backup is meant to take, and the words the owner sees for it; `id` is what `BackupParts` records (volume name, `project`,
 * bind key, or the place of an unnamed volume that no container has now).
 */
interface ExpectedPart {
	kind: "volume" | "project" | "bind" | "gone";
	id: string;
	label: string;
	/** A volume without a name of its own: a backup that does not say what it took cannot hold it. */
	unnamed?: boolean;
}

/** A stack's volumes as they are now: what a backup takes, and which containers have them. */
interface StackVolumes {
	config: StackBackupConfig;
	uses: ReturnType<typeof stackUses>;
	switches: UnnamedSwitch[];
	all: DockerVolume[];
}
/** How long the expected parts of a stack are trusted before they are worked out again (a volume can go without any change of the stack). */
const PARTS_TTL_MS = 60_000;
/** Where Docker keeps volumes on this computer (a volume that is not on the NAS). */
const DOCKER_ROOT = "/var/lib/docker";

/** One thing of a stack that an auto-update's safety copy can cover. */
export interface StackMount {
	id: MountId | `bind:${string}`;
	label: string;
	backupable: boolean;
	inSelection: boolean;
	/** The unnamed volumes of one place: the names they have now. */
	volumes?: string[];
}

/** One bind mount of a stack as the owner sees it (B8). */
export interface BindCandidate {
	source: string;
	/** Its name inside the stack's snapshots (`/data/_bind/<key>`). */
	key: string;
	enabled: boolean;
	/** Why a backup may not take it; null when it may. */
	problem: string | null;
	/** One file, not a folder. */
	file: boolean;
	/** A folder of a NAS share. */
	nas: boolean;
}

export interface DockerBackupDeps {
	db: Db;
	secrets: SecretStore;
	clock: () => number;
	/** The host's time zone: schedules, retention and the names of copies use it. */
	zone: () => string;
	jobs: Pick<JobService, "start" | "get" | "list">;
	storage: BackupStorage;
	stacks: {
		list(): StackRow[];
		byName(name: string): StackRow | null;
		byId(id: string): StackRow | null;
		layoutOf(row: StackRow): StackLayout;
		/** Throws where the services are not known (see `StackService.knownServices`). */
		services(
			name: string,
			o?: { patient?: boolean },
		): Promise<
			{
				name: string;
				image: string | null;
				/** The mounts of the service, to tell bind mounts that a backup cannot read (auto-update). */
				mounts?: { kind: string; source: string | null }[];
			}[]
		>;
		/** A deploy, an action or a delete of the stack is running. */
		busy(name: string): boolean;
	};
	volumes: () => Promise<DockerVolume[]>;
	/** Where neod has put the apps' data (`stacks/data/service.ts`). */
	data?: Pick<
		StackData,
		"targetOf" | "movedFolders" | "leftFolders" | "readyFor"
	>;
	/** The containers say which unnamed volumes a stack has, and where. */
	docker: Pick<DockerDriver, "runOnce" | "containers">;
	/**
	 * What database dumps need besides restic (B5): the host's containers to find the databases of a stack, and how a script is run
	 * in one. Without it no database is found and no dump is offered.
	 */
	dumps?: {
		containers: DockerDriver["containers"];
		transport: DumpTransport;
	};
	/** `NEO_RESTIC_IMAGE` (`repo@sha256:<digest>`), written by the installer. */
	image: () => string | undefined;
	/** The stack's own storage gates (a NAS folder it needs): a message when one is not ready. */
	gate?: (row: StackRow) => Promise<string | null>;
	/** restic's cache folder. */
	cacheDir: string;
	/** Where the stacks' project folders live (`NEO_STACKS_ROOT`): a bind mount may not reach into another stack's folder. */
	projectsRoot?: string;
	/** Tests: the places a stack's bind mount is backed up from, instead of the shared list. */
	bindRoots?: readonly string[];
	/** A private folder for the env file of the runs the server makes itself (`init`, listing snapshots). */
	scratchDir: string;
	/** Tests: the size of the file system of a folder, for the room a copy needs (the host's own disk is not theirs to judge). */
	statfs?: SpaceDeps["statfs"];
	onError?: (what: string, error: unknown) => void;
}

export const DB_IMAGE = /\b(postgres(ql)?|mysql|mariadb|mongo(db)?|redis)\b/i;
/** The stored dump switches and last results (inside `backup_stack.config`, beside the typed configuration). */
const StoredDumps = z.array(
	z.object({ service: ServiceName, engine: DumpEngine, enabled: z.boolean() }),
);
const DumpLastMap = z.record(
	z.string(),
	z.object({
		at: z.number().nullable(),
		bytes: z.number().nullable(),
		error: z.string().nullable(),
	}),
);
/** Without a transport no database can be reached: detection finds none and the dump scripts never run. */
const NO_TRANSPORT: DumpTransport = {
	async exec() {
		throw new NeoError("UNAVAILABLE", "Database dumps are not available here");
	},
};
/** The snapshots of a stack as `snapshotsWithTag` lists them. */
type StackSnapshots = Awaited<
	ReturnType<DockerBackupService["snapshotsWithTag"]>
>;
const WEEK_MS = 7 * 24 * 3_600_000;
/** The repository check and init run in the server, so they get a bound (the docker CLI has no wall timeout for `run`). */
const INIT_TIMEOUT_MS = 5 * 60_000;
/**
 * How long a VM `forget` waits for the repository lock. The unlock before it may take 30 s and, when it is given up, its reaping (`docker stop -t 15`,
 * `rm -f`, a second `rm -f`, each bounded to 30 s) up to about 110 s more; 30 + 110 + this must stay below INIT_TIMEOUT_MS, which ends the run
 * (review 9, m11).
 */
const VM_FORGET_LOCK_WAIT = "2m";
/** The most of one snapshot file `vmDump` reads: a manifest is a few KB. */
const DUMP_MAX_BYTES = 1024 * 1024;
/** A password for the repository: 32 random bytes, base64url. */
const newPassword = (): string => randomBytes(32).toString("base64url");
const sameTarget = (a: BackupTarget | null, b: BackupTarget | null): boolean =>
	a?.mount === b?.mount && a?.folder === b?.folder;

const pad = (n: number) => String(n).padStart(2, "0");

/** A part's words as an item carries them (`BackupItemView.missing` holds 300 characters a part). */
const shown = (label: string): string => label.slice(0, 300);

/** Each container's hold of the unnamed volumes among `volumes`: what a backup records about where they were. */
function unnamedOf(
	volumes: readonly StackBackupVolume[],
	uses: ReturnType<typeof stackUses>,
): VolumeBackupParams["unnamed"] {
	return volumes.flatMap((v) =>
		v.mount
			? (uses.get(v.name) ?? []).map((u) => ({
					name: v.name,
					service: u.service,
					path: u.path,
					number: u.number,
					label: v.label ?? placeWords(u),
				}))
			: [],
	);
}

/** `yyyymmdd-HHMM` of an instant in the host zone: names a copy and the folder that keeps the old content. */
export function stampOf(ms: number, zone: string): string {
	const p = zonedParts(ms, zone);
	return `${p.y}${pad(p.mo)}${pad(p.d)}-${pad(p.h)}${pad(p.mi)}`;
}

/**
 * Docker volume and stack-folder backups (4.4). The repository (one for all stacks) is a folder on a NAS share, restic
 * runs in a root container, and a backup, a restore and the weekly upkeep are jobs. The scheduler is 2c's: this class
 * only says which stacks are due (`subjectKind`).
 */
const NOT_ANSWERING =
	"It does not answer (is the server of that share reachable?)";

export class DockerBackupService {
	/** The databases of the stacks and the dumps taken of them (B5). */
	readonly dumps: DumpsService;
	/** Called with the stack's id after snapshots of the stack were forgotten outside a backup run (the items layer measures its space again). */
	onForgot?: (stackId: string) => void;

	constructor(private readonly d: DockerBackupDeps) {
		this.dumps = new DumpsService({
			containers: d.dumps?.containers ?? (async () => []),
			transport: d.dumps?.transport ?? NO_TRANSPORT,
			services: async (stack) =>
				(await d.stacks.services(stack)).map((s) => ({
					name: s.name,
					image: s.image,
				})),
			store: this.dumpStore,
			clock: d.clock,
		});
	}

	// ---- database dumps (B5): the switches and the last results live in the stack's backup row ----

	private readonly dumpStore: DumpStore = {
		read: (stackId) => {
			const raw = this.configOf(stackId);
			const dumps = StoredDumps.safeParse(raw.dumps);
			const last = DumpLastMap.safeParse(raw.dumpLast);
			return {
				dumps: dumps.success ? dumps.data : [],
				last: last.success ? last.data : {},
			};
		},
		writeDumps: (stackId, dumps) => this.patchConfig(stackId, { dumps }),
	};

	/** The whole stored JSON of a stack's backup row (the typed parts and the extras that this file and the items layer keep). */
	private configOf(stackId: string): Record<string, unknown> {
		const row = this.d.db
			.select()
			.from(backupStack)
			.where(eq(backupStack.stackId, stackId))
			.get();
		return (row?.config ?? {}) as Record<string, unknown>;
	}

	/** Sets or (with `undefined`) removes keys of the stored JSON, keeping the rest. */
	private patchConfig(stackId: string, patch: Record<string, unknown>): void {
		const next: Record<string, unknown> = { ...this.configOf(stackId) };
		for (const [key, value] of Object.entries(patch))
			if (value === undefined) delete next[key];
			else next[key] = value;
		this.d.db
			.insert(backupStack)
			.values({ stackId, config: next, updatedAt: this.d.clock() })
			.onConflictDoUpdate({
				target: backupStack.stackId,
				set: { config: next, updatedAt: this.d.clock() },
			})
			.run();
	}

	/** Remembers what a finished backup did to each dump: its size and time, or the sentence that says why it failed. */
	private recordDumps(
		stackId: string,
		at: number,
		outcome: {
			done: { service: string; bytes: number }[];
			failed: { service: string; message: string }[];
		},
	): void {
		if (outcome.done.length === 0 && outcome.failed.length === 0) return;
		const { last } = this.dumpStore.read(stackId);
		const next: Record<string, DumpLast> = { ...last };
		for (const d of outcome.done)
			next[d.service] = { at, bytes: d.bytes, error: null };
		for (const f of outcome.failed)
			next[f.service] = {
				at: next[f.service]?.at ?? null,
				bytes: next[f.service]?.bytes ?? null,
				error: f.message.slice(0, 500),
			};
		this.patchConfig(stackId, { dumpLast: next });
	}

	// ---- settings ----

	private stored(): StoredDockerBackup {
		return readDockerBackup(this.d.db);
	}

	async settings(): Promise<DockerBackupSettings> {
		const s = this.stored();
		let path: string | null = null;
		if (s.target) {
			try {
				path = this.d.storage.pathOf(s.target.mount, s.target.folder);
			} catch {
				path = null;
			}
		}
		return {
			enabled: s.enabled,
			target: s.target,
			schedule: s.schedule,
			retention: s.retention,
			passwordSet:
				this.d.secrets.available && this.d.secrets.has(PASSWORD_SECRET),
			repository: { initialised: s.initialised, path, sizeBytes: null },
		};
	}

	async update(
		patch: DockerBackupSettingsPatch,
	): Promise<DockerBackupSettings> {
		const before = this.stored();
		const next: StoredDockerBackup = structuredClone(before);
		if (
			patch.target !== undefined &&
			!sameTarget(patch.target, before.target)
		) {
			if (patch.target !== null) await this.assertBackupShare(patch.target);
			next.target = patch.target;
			// another place is another repository: it must be made (or adopted) first
			next.initialised = false;
		}
		if (patch.retention)
			next.retention = RetentionPolicy.parse({
				...before.retention,
				...patch.retention,
			});
		if (patch.schedule)
			next.schedule = DockerBackupSchedule.parse({
				...before.schedule,
				...patch.schedule,
			});
		if (patch.enabled !== undefined) next.enabled = patch.enabled;
		const active = (s: StoredDockerBackup) => s.enabled && s.schedule.enabled;
		if (active(next) && !(next.target && next.initialised))
			throw new NeoError(
				"INVALID",
				"Choose a share and create the repository before backups are switched on",
			);
		if (
			active(next) !== active(before) ||
			next.schedule.at !== before.schedule.at ||
			next.schedule.days.join() !== before.schedule.days.join()
		)
			next.savedAt = this.d.clock();
		writeDockerBackup(this.d.db, next, this.d.clock());
		return this.settings();
	}

	private async assertBackupShare(target: BackupTarget): Promise<void> {
		const share = (await this.d.storage.list()).find(
			(m) => m.spec.name === target.mount,
		);
		if (!share)
			throw new NeoError("NOT_FOUND", `There is no NAS share ${target.mount}`);
		if (!share.purposes.includes("backups"))
			throw new NeoError(
				"INVALID",
				`The share ${target.mount} is not set up for backups; add the purpose "backups" to it in Disk > NAS shares`,
			);
		if (share.spec.readOnly)
			throw new NeoError("INVALID", `The share ${target.mount} is read only`);
	}

	private requireImage(): string {
		const image = this.d.image();
		if (!image)
			throw new NeoError(
				"UNAVAILABLE",
				"The restic image is not installed on this host (NEO_RESTIC_IMAGE is empty); run the installer again",
			);
		return image;
	}

	/** The folder of the repository: the share must be there, the folder is made where it is missing and proven to be inside the share. */
	private async repoDir(
		target: BackupTarget,
		create: boolean,
	): Promise<string> {
		try {
			await this.d.storage.ensureMounted(target.mount);
		} catch (error) {
			// the words stacks use for storage that is away (3.18): the UI and the run list show them as they are
			if (error instanceof NeoError && error.code === "UNAVAILABLE")
				throw new NeoError("UNAVAILABLE", `nas-down: ${error.message}`);
			throw error;
		}
		if (create) {
			// Not a mkdir of neo's own: its mount namespace may hold the share read-only (see resticMakeFolder).
			const made = await resticMakeFolder(
				{ docker: this.d.docker, image: this.requireImage() },
				await this.d.storage.confinedDir(target.mount, ""),
				target.folder,
				AbortSignal.timeout(INIT_TIMEOUT_MS),
			);
			if (made.code !== 0)
				throw new NeoError(
					"UNAVAILABLE",
					`The backup folder could not be made on the share ${target.mount}: ${made.lines.at(-1) ?? `exit code ${made.code}`}`,
				);
		}
		return this.d.storage.confinedDir(target.mount, target.folder);
	}

	private setup(repoDir: string, password: string): ResticSetup {
		return {
			docker: this.d.docker,
			image: this.requireImage(),
			repoDir,
			cacheDir: this.d.cacheDir,
			scratchDir: this.d.scratchDir,
			password,
		};
	}

	private password(): string {
		const secret = this.d.secrets.get(PASSWORD_SECRET);
		if (!secret)
			throw new NeoError("INVALID", "The repository has no password yet");
		return secret.reveal();
	}

	/**
	 * Makes the repository (or adopts one that the password opens) and returns the password. The password is generated
	 * once; the Settings page shows it here and tells the owner to keep it somewhere else: without it the backups cannot
	 * be read after the NUC is lost.
	 */
	async initRepository(): Promise<{ password: string }> {
		const s = this.stored();
		if (!s.target)
			throw new NeoError(
				"INVALID",
				"Choose a share and a folder for the backups first",
			);
		this.requireImage();
		const existing = this.d.secrets.has(PASSWORD_SECRET);
		const password = existing ? this.password() : newPassword();
		if (!existing) this.d.secrets.put(PASSWORD_SECRET, password);
		try {
			await this.assertBackupShare(s.target);
			const repoDir = await this.repoDir(s.target, true);
			const setup = this.setup(repoDir, password);
			// Runs in the server (a quick round trip to the NAS, not a backup); `docker run` has no wall timeout of its own, so this bounds it.
			const signal = AbortSignal.timeout(INIT_TIMEOUT_MS);
			const probe = await resticRun(setup, ["cat", "config"], {
				readOnlyRepo: true,
				signal,
			});
			if (probe.code !== 0) {
				const why = resticFailure(probe.lines, probe.code);
				if (!why.startsWith("There is no restic repository"))
					throw new NeoError("INVALID", why);
				const made = await resticRun(setup, ["init"], { signal });
				if (made.code !== 0)
					throw new NeoError(
						"UNAVAILABLE",
						resticFailure(made.lines, made.code),
					);
			}
		} catch (error) {
			// a password nobody has seen is not kept: the next try starts clean
			if (!existing) this.d.secrets.delete(PASSWORD_SECRET);
			throw error;
		}
		// the first weekly upkeep comes a week after the repository is made, not right after the first backup (N6)
		const now = this.d.clock();
		writeDockerBackup(
			this.d.db,
			{ ...s, initialised: true, lastMaintained: now },
			now,
		);
		return { password };
	}

	revealPassword(): { password: string } {
		return { password: this.password() };
	}

	// ---- the same repository for VM backups and disk exports (state encryption, E2) ----

	/** Where the VM backups and exports go: this repository, when it is made and its share is there. */
	vmRepository: VmResticPort["repo"] = async () => {
		const s = this.stored();
		// `configured`: the owner set the repository up (a target, initialised); what is wrong now may pass (a share that is down).
		const configured = Boolean(s.target && s.initialised);
		const gone = (reason: string) => ({
			ok: false as const,
			reason,
			configured,
		});
		if (
			!s.target ||
			!s.initialised ||
			!this.d.secrets.available ||
			!this.d.secrets.has(PASSWORD_SECRET)
		)
			return gone(
				"Set up the backup repository first (Settings > Backups > Docker backups): VM backups and exports are saved there, encrypted",
			);
		const image = this.d.image();
		if (!image) return gone("The restic image is not installed on this host");
		try {
			return {
				ok: true as const,
				repoDir: await this.repoDir(s.target, false),
				image,
				mount: s.target.mount,
			};
		} catch (error) {
			return gone(
				error instanceof Error ? error.message : "The share is not reachable",
			);
		}
	};

	/** The password, for a VM job that cannot open the vault itself (it is handed over in a file of the job). */
	vmPassword: VmResticPort["password"] = async () => this.password();

	/**
	 * `restic forget` of snapshots the VM backups no longer keep (the weekly upkeep prunes). A snapshot that is already gone
	 * (an earlier forget finished late, or someone removed it) counts as forgotten: it is left out and the rest goes on, so the
	 * row of such a snapshot can be removed. The lock wait stays below the 5 minutes this call gives up after (the container
	 * is removed then, see `resticRun`).
	 */
	vmForget: VmResticPort["forget"] = async (ids, repo) => {
		if (ids.length === 0) return;
		if (!ids.every((id) => SNAPSHOT_ID.test(id)))
			throw new NeoError("INVALID", "That is not a snapshot id");
		const setup = this.setup(repo.repoDir, this.password());
		const forget = (these: string[]) =>
			resticRun(setup, ["forget", ...these], {
				signal: AbortSignal.timeout(INIT_TIMEOUT_MS),
				retryLock: VM_FORGET_LOCK_WAIT,
			});
		let out = await forget(ids);
		if (out.code !== 0 && /no matching ID/i.test(out.lines.join("\n"))) {
			// a list that cannot be read throws: a snapshot is only counted as gone when a whole list does not hold it
			const have = await resticSnapshots(setup, [], {
				signal: AbortSignal.timeout(INIT_TIMEOUT_MS),
			});
			const left = ids.filter((id) =>
				have.some((s) => s.id.startsWith(id) || id.startsWith(s.id)),
			);
			if (left.length === 0) return;
			out = await forget(left);
		}
		if (out.code !== 0)
			throw new NeoError("UNAVAILABLE", resticFailure(out.lines, out.code));
	};

	/** The snapshots of one machine's VM backups (tag `vm:<uuid>`). */
	vmSnapshots: VmResticPort["snapshots"] = async (uuid, repo) => {
		const snapshots = await resticSnapshots(
			this.setup(repo.repoDir, this.password()),
			["--tag", vmTag(uuid)],
			{ signal: AbortSignal.timeout(INIT_TIMEOUT_MS) },
		);
		return snapshots.map(({ id, time, tags }) => ({ id, time, tags }));
	};

	/** The text of a small file of a snapshot. */
	vmDump: VmResticPort["dump"] = async (id, path, repo) => {
		if (!SNAPSHOT_ID.test(id))
			throw new NeoError("INVALID", "That is not a snapshot id");
		const out = await resticRun(
			this.setup(repo.repoDir, this.password()),
			["dump", id, path],
			{
				readOnlyRepo: true,
				signal: AbortSignal.timeout(INIT_TIMEOUT_MS),
				// the file is the data: whole lines up to a byte cap, not the log lines of a command
				raw: { maxBytes: DUMP_MAX_BYTES },
			},
		);
		if (out.code !== 0)
			throw new NeoError("UNAVAILABLE", resticFailure(out.lines, out.code));
		if (out.truncated)
			throw new NeoError(
				"INVALID",
				"That file of the snapshot is too large to read here",
			);
		return out.text ?? "";
	};

	// ---- what a stack backs up ----

	private storedConfig(stackId: string): StackBackupConfig | null {
		const row = this.d.db
			.select()
			.from(backupStack)
			.where(eq(backupStack.stackId, stackId))
			.get();
		const parsed = StackBackupConfig.safeParse(row?.config);
		return parsed.success ? parsed.data : null;
	}

	requireStack(name: string): StackRow {
		const row = this.d.stacks.byName(name);
		if (!row) throw new NeoError("NOT_FOUND", `No stack named ${name}`);
		return row;
	}

	async stackConfig(name: string): Promise<StackBackupConfig> {
		return (await this.stackVolumes(this.requireStack(name))).config;
	}

	/**
	 * A stack's services. `read` is false where the compose file could not be read: the empty list then says nothing about the
	 * stack, and nothing may be forgotten or left out because of it. A folder that does not answer throws.
	 */
	private async servicesOf(stack: string, o: { patient?: boolean } = {}) {
		try {
			return { services: await this.d.stacks.services(stack, o), read: true };
		} catch (error) {
			if (error instanceof NeoError && error.code === "UNAVAILABLE")
				throw error;
			return { services: [], read: false };
		}
	}

	/**
	 * Before a run or a restore reads a stack's folder: one that does not answer is not one that is not there, so it fails
	 * here, after the wait a sleeping disk may need, instead of taking less.
	 */
	private async folderAnswers(row: StackRow): Promise<void> {
		const layout = this.d.stacks.layoutOf(row);
		await mustAnswer([layout.projectDir, layout.composeFile], {
			patient: true,
		});
	}

	/** The switches follow the app's data to its new volumes; one that was a folder has the switch of the stack's folder. */
	dataMoved(
		stackId: string,
		items: readonly { from: string | null; to: string }[],
	): void {
		const stored = this.storedConfig(stackId);
		if (!stored) return;
		const volumes = stored.volumes.map((v) => {
			const to = items.find((i) => i.from === v.name)?.to;
			return to ? { ...v, name: to } : v;
		});
		for (const { from, to } of items)
			if (from === null && !stored.projectDir)
				volumes.push({ name: to, enabled: false, nfs: false });
		this.patchConfig(stackId, { volumes });
	}

	/** Why the stack's folder does not go back in place from this backup, or null: it holds files of a folder that lies elsewhere now. */
	projectProblem(row: StackRow, tags: readonly string[]): string | null {
		const lost = this.d.data
			?.movedFolders(row)
			.find(
				({ hash }) =>
					!tags.some((t) => t.startsWith("volume:") && t.includes(`.${hash}.`)),
			);
		return lost
			? `This backup is from before the folder ./${lost.key} was moved, and has its files in the project folder. In place they would not reach the app. Nothing was changed. Restore the project folder as a copy.`
			: null;
	}

	private async stackVolumes(
		row: StackRow,
		o: { patient?: boolean } = {},
	): Promise<StackVolumes> {
		const name = row.name;
		const stored = this.storedConfig(row.id);
		const switches = storedUnnamed(this.configOf(row.id));
		const all = await this.d.volumes();
		// a list that cannot be read throws: it must not look like an app without unnamed volumes
		const containers = await this.d.docker.containers({
			all: true,
			project: name,
		});
		const uses = stackUses(name, containers);
		const live = stackLiveVolumes(name, all, uses);
		const found = new Map(live.map((v) => [v.name, v]));
		// the one rule (eligibility.ts): a volume on the NAS is listed, never backed up; one the settings do not name is backed up
		const volumes: StackBackupVolume[] = stackBackupVolumes(
			stored,
			live,
			switches,
		).map((v) => {
			const mine = found.get(v.name);
			const mount = mine?.mounts?.[0];
			return mine?.label
				? { ...v, ...(mount ? { mount } : {}), label: mine.label }
				: v;
		});
		for (const gone of gonePlaces(switches, uses)) {
			if (volumes.some((v) => v.name === gone.name)) continue;
			volumes.push({
				name: gone.name,
				enabled: true,
				nfs: false,
				mount: { service: gone.service, path: gone.path },
				label: placeWords(gone),
				gone: true,
			});
		}
		const { services, read } = await this.servicesOf(name, o);
		// with a file that cannot be read, the containers say whether there is a database to stop
		const images = read ? services : containers;
		return {
			config: {
				stack: name as StackName,
				volumes,
				projectDir: stackBackupProjectDir(stored),
				stopDuringBackup:
					stored?.stopDuringBackup ??
					images.some((s) => s.image !== null && DB_IMAGE.test(s.image)),
			},
			uses,
			switches,
			all,
		};
	}

	async setStackConfig(config: StackBackupConfig): Promise<void> {
		const row = this.requireStack(config.stack);
		const now = await this.stackVolumes(row);
		const listed = new Map(now.config.volumes.map((v) => [v.name, v]));
		const named: StackBackupConfig["volumes"] = [];
		const asked = new Map<string, UnnamedSwitch>();
		/** Places that have no volume now and are switched off: nothing to choose about, so one that comes back is on by default. */
		const forget = new Set<string>();
		for (const v of config.volumes) {
			const mine = listed.get(v.name);
			// an unnamed volume is switched by its place: a page loaded before a redeploy names the volume of before
			const mount = v.mount ?? mine?.mount;
			if (mount) {
				const there = now.config.volumes.filter(
					(x) => x.mount && placeKey(x.mount) === placeKey(mount),
				);
				if (there.length === 0)
					throw new NeoError(
						"INVALID",
						`The unnamed volume ${placeWords(mount)} is not part of the stack ${config.stack} any more; load the page again`,
					);
				if (!v.enabled && there.every((x) => x.gone)) {
					forget.add(placeKey(mount));
					continue;
				}
				// a volume two services share is switched at both places
				for (const x of there)
					for (const at of (x.gone ? undefined : now.uses.get(x.name)) ?? [
						x.mount as StackVolumePlace,
					]) {
						const key = placeKey(at);
						asked.set(key, {
							service: at.service,
							path: at.path,
							name: x.name,
							enabled: (asked.get(key)?.enabled ?? false) || v.enabled,
						});
					}
				continue;
			}
			if (!mine)
				throw new NeoError(
					"INVALID",
					ANONYMOUS_VOLUME.test(v.name)
						? `That unnamed volume is not part of the stack ${config.stack} any more; load the page again`
						: `${v.name} is not a volume of the stack ${config.stack}`,
				);
			named.push({
				name: v.name,
				nfs: mine.nfs,
				enabled: mine.nfs ? false : v.enabled,
			});
		}
		const switches = new Map(now.switches.map((s) => [placeKey(s), s]));
		for (const [key, s] of asked) switches.set(key, s);
		for (const key of forget) switches.delete(key);
		const clean: StackBackupConfig = {
			stack: config.stack,
			projectDir: config.projectDir,
			stopDuringBackup: config.stopDuringBackup,
			volumes: named,
		};
		// what the items layer keeps in the same JSON (the switches of the bind mounts, the database dumps and their last results)
		// is not part of this call's configuration: it stays as it is
		const {
			stack: _s,
			volumes: _v,
			projectDir: _p,
			stopDuringBackup: _d,
			unnamed: _u,
			...kept
		} = this.configOf(row.id);
		const value = {
			...kept,
			...clean,
			...(switches.size > 0 ? { unnamed: [...switches.values()] } : {}),
		};
		this.d.db
			.insert(backupStack)
			.values({ stackId: row.id, config: value, updatedAt: this.d.clock() })
			.onConflictDoUpdate({
				target: backupStack.stackId,
				set: { config: value, updatedAt: this.d.clock() },
			})
			.run();
	}

	/** The owner's switches of a stack's bind mounts outside its project folder (`source`, `enabled`). */
	bindMounts(stackId: string): { source: string; enabled: boolean }[] {
		const row = this.d.db
			.select()
			.from(backupStack)
			.where(eq(backupStack.stackId, stackId))
			.get();
		const raw = (row?.config as { bindMounts?: unknown } | null)?.bindMounts;
		const out: { source: string; enabled: boolean }[] = [];
		if (Array.isArray(raw))
			for (const b of raw as Record<string, unknown>[])
				if (typeof b?.source === "string" && typeof b.enabled === "boolean")
					out.push({ source: b.source, enabled: b.enabled });
		return out;
	}

	setBindMounts(
		stackId: string,
		binds: { source: string; enabled: boolean }[],
	): void {
		const row = this.d.db
			.select()
			.from(backupStack)
			.where(eq(backupStack.stackId, stackId))
			.get();
		const base = (row?.config ?? {}) as Record<string, unknown>;
		const { bindMounts: _old, ...rest } = base;
		const value = binds.length > 0 ? { ...rest, bindMounts: binds } : rest;
		this.d.db
			.insert(backupStack)
			.values({ stackId, config: value, updatedAt: this.d.clock() })
			.onConflictDoUpdate({
				target: backupStack.stackId,
				set: { config: value, updatedAt: this.d.clock() },
			})
			.run();
	}

	// ---- runs ----

	private insertRun(
		kind: "backup" | "restore" | "maintain",
		stackId: string | null,
		jobId: string,
		id: string,
		trigger: "scheduled" | "manual" | "pre-update" = "manual",
	): void {
		this.d.db
			.insert(dockerBackupRun)
			.values({
				id,
				jobId,
				stackId,
				kind,
				at: this.d.clock(),
				result: "running",
				trigger,
			})
			.run();
	}

	/** Brings the rows of finished jobs up to date: the job's result is the truth. */
	settle(): void {
		const rows = this.d.db
			.select()
			.from(dockerBackupRun)
			.where(eq(dockerBackupRun.result, "running"))
			.all();
		for (const row of rows) {
			const job = this.d.jobs.get(row.jobId);
			let patch: Partial<typeof dockerBackupRun.$inferInsert> | null = null;
			if (!job) patch = { result: "interrupted", error: "The job is gone" };
			else if (job.state === "succeeded") {
				const r = job.result ?? {};
				patch = {
					result: "succeeded",
					snapshotId: typeof r.snapshotId === "string" ? r.snapshotId : null,
					bytesAdded: typeof r.bytesAdded === "number" ? r.bytesAdded : null,
					error: typeof r.note === "string" ? r.note : null,
				};
			} else if (job.state === "failed" || job.state === "cancelled")
				patch = { result: "failed", error: job.message.slice(0, 500) };
			else if (job.state === "interrupted")
				patch = { result: "interrupted", error: job.message.slice(0, 500) };
			if (!patch) continue;
			this.d.db
				.update(dockerBackupRun)
				.set({
					...patch,
					durationMs: job ? Math.max(0, job.updatedAt - row.at) : null,
				})
				.where(eq(dockerBackupRun.id, row.id))
				.run();
			if (row.kind === "backup" && row.stackId && job) {
				this.settleDumps(row.stackId, row.at, patch.result, patch.error, job);
				if (patch.result === "succeeded" && row.trigger !== "pre-update")
					this.settleParts(row.stackId, row.at, job);
			}
			if (row.kind === "maintain" && patch.result === "succeeded") {
				const s = this.stored();
				writeDockerBackup(
					this.d.db,
					{ ...s, lastMaintained: row.at },
					this.d.clock(),
				);
			}
		}
	}

	/** What the newest complete backup took (volumes, project folder, bind mounts): an item is protected only when it holds every part switched on. */
	private settleParts(
		stackId: string,
		at: number,
		job: { result?: Record<string, unknown> | null | undefined },
	): void {
		const parsed = BackupParts.safeParse((job.result ?? {}).parts);
		if (parsed.success) {
			// the places a backup took are remembered: one that has no volume later is missed by its place
			const switches = new Map(
				storedUnnamed(this.configOf(stackId)).map((s) => [placeKey(s), s]),
			);
			for (const place of parsed.data.places)
				switches.set(placeKey(place), {
					...place,
					enabled: switches.get(placeKey(place))?.enabled ?? true,
				});
			this.patchConfig(stackId, {
				lastBackup: { at, ...parsed.data },
				...(switches.size > 0 ? { unnamed: [...switches.values()] } : {}),
			});
			// what a backup took says what was in the stack at that time: what is expected now is worked out again
			const row = this.d.stacks.byId(stackId);
			if (row) void this.refreshParts(row.name);
		}
	}

	/** The parts of the newest backup (synchronous: the item list reads it); null when none is known. */
	lastParts(stackId: string): BackupParts | null {
		const parsed = StoredLast.safeParse(this.configOf(stackId).lastBackup);
		return parsed.success ? parsed.data : null;
	}

	/** What a finished backup says about its dumps: the sizes of a good run, the sentences of a run that failed on a dump. */
	private settleDumps(
		stackId: string,
		at: number,
		result: string | undefined,
		error: string | null | undefined,
		job: { result?: Record<string, unknown> | null | undefined },
	): void {
		if (result === "succeeded") {
			const raw = (job.result ?? {}).dumps;
			const done = Array.isArray(raw)
				? raw.filter(
						(d): d is { service: string; bytes: number } =>
							typeof d?.service === "string" && typeof d?.bytes === "number",
					)
				: [];
			this.recordDumps(stackId, at, { done, failed: [] });
		} else if (result === "failed" && typeof error === "string")
			this.recordDumps(stackId, at, {
				done: [],
				failed: parseDumpFailures(error),
			});
	}

	private lastRun(stackId: string, kind: "backup" = "backup") {
		return this.d.db
			.select()
			.from(dockerBackupRun)
			.where(
				and(
					eq(dockerBackupRun.stackId, stackId),
					eq(dockerBackupRun.kind, kind),
				),
			)
			.orderBy(desc(dockerBackupRun.at))
			.limit(1)
			.get();
	}

	runs(filter: {
		stack?: string | undefined;
		limit: number;
	}): DockerBackupRun[] {
		this.settle();
		const stackId = filter.stack
			? this.d.stacks.byName(filter.stack)?.id
			: undefined;
		if (filter.stack && !stackId) return [];
		const rows = this.d.db
			.select()
			.from(dockerBackupRun)
			.orderBy(desc(dockerBackupRun.at))
			.limit(filter.limit * 4)
			.all()
			.filter((r) => r.stackId !== null && (!stackId || r.stackId === stackId));
		const out: DockerBackupRun[] = [];
		for (const r of rows) {
			const stack = r.stackId ? this.d.stacks.byId(r.stackId) : null;
			if (!stack) continue;
			out.push({
				id: r.id,
				jobId: r.jobId,
				stack: stack.name as StackName,
				at: r.at,
				durationMs: r.durationMs,
				result: r.result,
				snapshotId: r.snapshotId,
				bytesAdded: r.bytesAdded,
				error: r.error,
			});
			if (out.length >= filter.limit) break;
		}
		return out;
	}

	private activeBackupJobs() {
		return this.d.jobs.list({ active: true }).filter((j) =>
			[
				"volume.backup",
				"volume.restore",
				"backup.maintain",
				"folder.backup",
				"folder.restore",
				"dump.restore",
				// restores of single files (B4) and of server items (B6) read the repository without its lock: a prune must not run beside them
				"files.restore",
				"server.restore",
				// backups and restores of neo itself and the backup of a server item write into the same repository; a first server
				// backup takes hours, and a prune would wait for its lock, fail and raise a false "check failed" (final review I2)
				"neo.backup",
				"neo.restore",
				"server.backup",
			].includes(j.kind),
		);
	}

	/** A deploy, an action, a delete, a backup or a restore of the stack is running (the restore of single files asks before it starts). */
	stackBusy(name: string): boolean {
		return this.d.stacks.busy(name);
	}

	/** Refuses while something else works on the stack (or, without one, while any backup job runs). */
	private assertIdle(row: StackRow | null): void {
		if (row && this.d.stacks.busy(row.name))
			throw new NeoError(
				"CONFLICT",
				`${row.name} is busy with another operation`,
			);
		for (const job of this.activeBackupJobs()) {
			if (job.kind === "backup.maintain" || !row || job.target === row.name)
				throw new NeoError(
					"CONFLICT",
					job.kind === "backup.maintain"
						? "busy: the repository is being checked"
						: row
							? `busy: ${row.name} has a backup or restore running`
							: "busy: a backup is running",
				);
		}
	}

	/** The common start conditions: a repository that is there, a share that answers, a stack nothing else works on. */
	private async prepare(
		row: StackRow | null,
		opts: { needsStack: boolean },
	): Promise<{ repoDir: string; image: string; s: StoredDockerBackup }> {
		const s = this.stored();
		if (!s.target || !s.initialised)
			throw new NeoError(
				"INVALID",
				"The backup repository is not set up yet (Settings > Backups)",
			);
		const image = this.requireImage();
		this.assertIdle(row);
		await this.assertBackupShare(s.target);
		const repoDir = await this.repoDir(s.target, false);
		if (opts.needsStack && row && this.d.gate) {
			const message = await this.d.gate(row);
			// a bind folder on a NAS share that is away would be backed up empty, and retention would then forget the good ones
			if (message) throw new NeoError("UNAVAILABLE", message);
		}
		return { repoDir, image, s };
	}

	private async startBackup(
		row: StackRow,
		trigger: "manual" | "scheduled",
	): Promise<{ jobId: string }> {
		const { repoDir, image, s } = await this.prepare(row, { needsStack: true });
		await this.folderAnswers(row);
		const { config, uses } = await this.stackVolumes(row, { patient: true });
		const layout = this.d.stacks.layoutOf(row);
		const taken = config.volumes.filter((v) => v.enabled && !v.nfs && !v.gone);
		const volumes = taken.map((v) => v.name);
		const skipped = config.volumes.filter((v) => v.nfs).map((v) => v.name);
		const unnamed = unnamedOf(taken, uses);
		const gone = config.volumes.flatMap((v) =>
			v.enabled && v.gone && v.mount ? [v.mount] : [],
		);
		const projectDir =
			config.projectDir && existsSync(layout.projectDir)
				? layout.projectDir
				: null;
		// the bind mounts the owner switched on (B8): checked again here, at every backup
		const { binds, failed: bindFailures } = await this.bindsToBackUp(row);
		// the dumps the owner switched on are taken before the files (B5)
		const dumps = this.dumps.enabled(row.id);
		if (
			volumes.length === 0 &&
			!projectDir &&
			dumps.length === 0 &&
			binds.length === 0
		)
			throw new NeoError(
				"INVALID",
				[
					...bindFailures.map((f) => `${f.source}: ${f.message}`),
					...gone.map(goneSentence),
				].join("; ") || `There is nothing to back up for ${row.name}`,
			);
		const runId = randomUUID();
		const params: VolumeBackupParams = {
			stack: row.name as StackName,
			stackId: row.id,
			runId,
			repoDir,
			image,
			volumes,
			skipped,
			unnamed,
			gone,
			projectDir,
			leftOut: this.d.data?.leftFolders(row) ?? [],
			binds,
			failedBinds: bindFailures,
			denied: this.bindEnv().denied as string[],
			dumps,
			stopDuringBackup: config.stopDuringBackup,
			leaveStopped: false,
			// every snapshot carries the tag of its item, whatever else it is tagged
			extraTags: [itemTag(stackItemId(row.id))],
			// a stack's own schedule brings its own retention
			retention: this.effective(row, s).retention,
			zone: this.d.zone(),
			trigger,
		};
		const job = await this.d.jobs.start("volume.backup", params);
		this.insertRun("backup", row.id, job.id, runId, trigger);
		return { jobId: job.id };
	}

	async runNow(stack: string): Promise<{ jobId: string }> {
		return this.startBackup(this.requireStack(stack), "manual");
	}

	// ---- auto-update: the safety copy before an update ----

	/** Whether a backup could start (a target and a repository are set up), or why not. */
	ready(): { ok: true } | { ok: false; reason: string } {
		const s = this.stored();
		if (!s.target)
			return {
				ok: false,
				reason: "No backup target is set up (Settings > Backups)",
			};
		if (!s.initialised)
			return {
				ok: false,
				reason: "The backup repository is not set up yet (Settings > Backups)",
			};
		if (!this.d.image())
			return {
				ok: false,
				reason:
					"The restic image is not installed on this host; run the installer again",
			};
		return { ok: true };
	}

	/**
	 * What a pre-update backup can cover for a stack: its volumes, its project folder and the bind mounts outside that
	 * folder (which a backup may not read, so they are listed as not backed up). `inSelection` is the stack's own backup
	 * choice (Settings of the stack's backups). The unnamed volumes of a place are one entry, whose id stays when they get
	 * new names; `volumes` are the names they have now.
	 */
	async mountsOf(stack: string): Promise<StackMount[]> {
		const row = this.requireStack(stack);
		const { config } = await this.stackVolumes(row, { patient: true });
		const layout = this.d.stacks.layoutOf(row);
		await mustAnswer([layout.projectDir], { patient: true });
		const out: StackMount[] = [
			{
				id: "project",
				label: "Project folder",
				backupable: existsSync(layout.projectDir),
				inSelection: config.projectDir,
			},
		];
		for (const v of config.volumes) {
			if (!v.mount) {
				out.push({
					id: `volume:${v.name}`,
					label: v.name,
					backupable: !v.nfs,
					inSelection: v.enabled && !v.nfs,
				});
				continue;
			}
			const id = `volume:${placeId(v.mount)}` as const;
			const there = v.gone || v.nfs ? [] : [v.name];
			const entry = out.find((m) => m.id === id);
			if (entry) {
				entry.volumes?.push(...there);
				entry.inSelection ||= v.enabled;
			} else
				out.push({
					id,
					label: placeWords(v.mount),
					backupable: there.length > 0,
					inSelection: v.enabled && !v.nfs,
					volumes: there,
				});
		}
		const { services } = await this.servicesOf(stack, { patient: true });
		const binds = new Set<string>();
		for (const s of services)
			for (const m of s.mounts ?? [])
				if (
					(m.kind === "bind" || m.kind === "nas") &&
					m.source !== null &&
					!isInside(layout.projectDir, m.source)
				)
					binds.add(m.source);
		for (const source of [...binds].sort())
			out.push({
				id: `bind:${source}`,
				label: source,
				backupable: false,
				inSelection: false,
			});
		return out;
	}

	// ---- bind mounts (B8) ----

	/** What the bind rules need to know that only the server does: the repository's share, the stacks' folders. */
	bindEnv(): BindEnv {
		const share = this.shareMount();
		return {
			denied: share ? [share] : [],
			projectsRoot: this.d.projectsRoot ?? "/srv/stacks",
			...(this.d.bindRoots ? { roots: this.d.bindRoots } : {}),
		};
	}

	/**
	 * The bind mounts of a stack that are outside its project folder (inside it the project folder's backup has them), each with
	 * the owner's switch and, when a backup may not take it, why. A bind of a NAS share is listed and never taken (it is on the NAS
	 * already, like a volume on the NAS).
	 */
	async bindsOf(
		stack: string,
		o: { patient?: boolean } = {},
	): Promise<BindCandidate[]> {
		const row = this.requireStack(stack);
		const layout = this.d.stacks.layoutOf(row);
		const { services, read } = await this.servicesOf(stack, o);
		// what the stack binds is not known: every stored switch stays, and says why its folder is not taken
		if (!read)
			return storedBinds(this.d.db, row.id).map((b) => ({
				source: b.source,
				key: bindKey(b.source),
				enabled: b.enabled,
				problem: UNREAD_COMPOSE,
				file: false,
				nas: false,
			}));
		const found = new Map<string, boolean>();
		for (const s of services)
			for (const m of s.mounts ?? [])
				if (
					(m.kind === "bind" || m.kind === "nas") &&
					m.source !== null &&
					!isInside(layout.projectDir, m.source)
				)
					found.set(
						m.source,
						(found.get(m.source) ?? false) || m.kind === "nas",
					);
		const switches = new Map(
			storedBinds(this.d.db, row.id).map((b) => [b.source, b.enabled]),
		);
		// the list above is that of the saved draft, the app runs what was deployed: a folder with a switch that the deployed
		// model still binds is still bound, though a draft that is not deployed yet dropped or renamed it
		const frozen = readModelBinds(layout.frozen);
		const running = new Set([
			...(frozen ?? []),
			...modelBinds(layout.frozenNext),
		]);
		// a deployed stack without a readable model: nothing says that the app stopped binding a folder the draft lacks
		const unread = frozen === null && row.deployedRev !== null;
		const unsure = new Set<string>();
		for (const source of switches.keys()) {
			if (found.has(source) || isInside(layout.projectDir, source)) continue;
			if (!running.has(source)) {
				if (!unread) continue;
				unsure.add(source);
			}
			found.set(source, isInside(NAS_ROOT, source));
		}
		const env = this.bindEnv();
		const keys = new Map<string, number>();
		for (const source of found.keys())
			keys.set(bindKey(source), (keys.get(bindKey(source)) ?? 0) + 1);
		const out: BindCandidate[] = [];
		for (const [source, nas] of [...found].sort(([a], [b]) =>
			a < b ? -1 : 1,
		)) {
			const key = bindKey(source);
			let problem: string | null = nas
				? "It is on the NAS already; neod does not copy a NAS share's folder"
				: unsure.has(source)
					? UNREAD_DEPLOYED
					: bindProblem(source, env);
			if (!problem && (keys.get(key) ?? 0) > 1)
				problem =
					"Another bind mount of this stack has the same name in a backup";
			// asked before the checks below, which would wait for a share that is gone
			if (
				!problem &&
				(o.patient
					? await silentForBuild([source], () => {})
					: await firstSilent([source])) !== null
			)
				problem = NOT_ANSWERING;
			let file = false;
			if (!problem)
				// the same checks a run makes (where a link leads, what is there), so the list never says "fine" for what a run refuses
				try {
					file = (await checkBind(source, env)).file === true;
				} catch (error) {
					const text = error instanceof Error ? error.message : String(error);
					problem = text.endsWith("does not exist")
						? "The folder does not exist on this host"
						: text.startsWith(`${source}: `)
							? text.slice(source.length + 2)
							: text.replace(source, "the folder");
				}
			out.push({
				source,
				key,
				enabled: switches.get(source) ?? false,
				problem,
				file,
				nas,
			});
		}
		return out;
	}

	/**
	 * Saves the switches of a stack's bind mounts. Each must be a bind mount of the stack, and one that a backup may take cannot be
	 * switched on while it is refused (the same rule runs again at every backup and restore).
	 */
	async setBinds(
		stack: string,
		binds: { source: string; enabled: boolean }[],
	): Promise<void> {
		await this.checkBinds(stack, binds);
		this.setBindMounts(
			this.requireStack(stack).id,
			binds.map((b) => ({ source: b.source, enabled: b.enabled })),
		);
		await this.refreshParts(stack);
	}

	/** The refusals of `setBinds`, without saving anything (the caller saves when everything else it saves has passed). */
	async checkBinds(
		stack: string,
		binds: { source: string; enabled: boolean }[],
	): Promise<void> {
		const row = this.requireStack(stack);
		const known = new Map(
			(await this.bindsOf(stack)).map((b) => [b.source, b]),
		);
		// a switch that is on already stays on when it went bad (the folder is gone, a drive is away): the owner can always save the
		// tab's other settings and turn the switch off; the run reports the bind mount instead of backing it up
		const stored = new Map(
			storedBinds(this.d.db, row.id).map((b) => [b.source, b.enabled]),
		);
		for (const bind of binds) {
			const mine = known.get(bind.source);
			if (!mine)
				throw new NeoError(
					"INVALID",
					`${bind.source} is not a bind mount of ${row.name}`,
				);
			if (bind.enabled && mine.problem && stored.get(bind.source) !== true)
				throw new NeoError("INVALID", `${bind.source}: ${mine.problem}`);
		}
	}

	/**
	 * Forgets the switches of folders the stack does not bind any more, so that a switch nobody can see cannot hold the state of
	 * the item back. Returns the bind mounts as `bindsOf` says.
	 */
	async bindsOfHealed(
		stack: string,
		o: { patient?: boolean } = {},
	): Promise<BindCandidate[]> {
		const row = this.requireStack(stack);
		const known = await this.bindsOf(stack, o);
		const stored = storedBinds(this.d.db, row.id);
		const kept = stored.filter((b) => known.some((k) => k.source === b.source));
		if (kept.length !== stored.length) this.setBindMounts(row.id, kept);
		return known;
	}

	/** What the next backup of each stack is meant to take, from the live configuration (see `expectedParts`), and when it was worked out. */
	private readonly partsCache = new Map<
		string,
		{ at: number; fp: string; parts: ExpectedPart[] }
	>();
	private readonly partsRefreshing = new Map<string, Promise<void>>();

	/**
	 * The parts a backup of the stack takes now: its volumes that exist and are not on the NAS and are switched on, the project folder
	 * when it is switched on and there, and the bind mounts that are switched on and that the compose file still binds. From the live
	 * configuration, not from the list the owner once saved (a volume that was removed, renamed or moved to the NAS is not expected).
	 */
	private async expectedParts(row: StackRow): Promise<ExpectedPart[]> {
		const config = await this.stackConfig(row.name);
		const layout = this.d.stacks.layoutOf(row);
		// (throws: what was known is kept, see `refreshParts`)
		await mustAnswer([layout.projectDir]);
		const parts: ExpectedPart[] = [];
		for (const v of config.volumes) {
			if (!v.enabled || v.nfs) continue;
			const label = v.label ? `unnamed volume ${v.label}` : v.name;
			if (v.gone && v.mount)
				parts.push({
					kind: "gone",
					id: placeKey(v.mount),
					label,
					unnamed: true,
				});
			else
				parts.push({
					kind: "volume",
					id: v.name,
					label,
					unnamed: Boolean(v.mount),
				});
		}
		if (config.projectDir && existsSync(layout.projectDir))
			parts.push({
				kind: "project",
				id: "project",
				label: "the project folder",
			});
		const switched = storedBinds(this.d.db, row.id).filter((b) => b.enabled);
		if (switched.length > 0) {
			const bound = new Set(
				(await this.bindsOf(row.name)).map((b) => b.source),
			);
			for (const b of switched)
				if (bound.has(b.source))
					parts.push({ kind: "bind", id: bindKey(b.source), label: b.source });
		}
		return parts;
	}

	/** Works out the expected parts of a stack again now (after its settings or a backup changed, or the compose file did). */
	refreshParts(stack: string): Promise<void> {
		const row = this.d.stacks.byName(stack);
		if (!row) return Promise.resolve();
		// one after the other: a refresh that was already running may have read the settings before the change that asks for this one
		const before = this.partsRefreshing.get(row.id) ?? Promise.resolve();
		const work: Promise<void> = before
			.then(() => this.expectedParts(row))
			.then((parts) => {
				this.partsCache.set(row.id, {
					at: this.d.clock(),
					fp: `${row.deployedRev}:${row.updatedAt}`,
					parts,
				});
			})
			// keeps what it knew: a docker that does not answer must not make an item look complete or incomplete
			.catch(() => undefined)
			.finally(() => {
				if (this.partsRefreshing.get(row.id) === work)
					this.partsRefreshing.delete(row.id);
			});
		this.partsRefreshing.set(row.id, work);
		return work;
	}

	/**
	 * The parts that are switched on but missing from the newest complete backup, by name (a bind mount, a volume or the project folder
	 * the owner turned on after it). Synchronous (the item list reads it): the expected parts come from a cache that is worked out
	 * from the live configuration again after every save and every backup, when the stack was deployed again and every minute. Until
	 * it exists nothing is claimed.
	 */
	missingParts(stackId: string): string[] {
		return this.lacking(stackId).map((part) => shown(part.label));
	}

	/** Those of `missingParts` that the next backup cannot take either: an unnamed volume the app does not have now. */
	missingGoneParts(stackId: string): string[] {
		return this.lacking(stackId)
			.filter((part) => part.kind === "gone")
			.map((part) => shown(part.label));
	}

	private lacking(stackId: string): ExpectedPart[] {
		const row = this.d.stacks.byId(stackId);
		if (!row) return [];
		const cached = this.partsCache.get(stackId);
		if (
			!this.partsRefreshing.has(stackId) &&
			(!cached ||
				cached.fp !== `${row.deployedRev}:${row.updatedAt}` ||
				this.d.clock() - cached.at > PARTS_TTL_MS)
		)
			void this.refreshParts(row.name);
		if (!cached) return [];
		const last = this.lastParts(stackId);
		return cached.parts.filter((part) => {
			// a backup that does not say what it took (made before the parts were recorded) is judged for the bind mounts and the
			// unnamed volumes only: none of those days held one
			if (!last) return part.kind === "bind" || part.unnamed === true;
			if (part.kind === "gone")
				return !last.places.some((p) => placeKey(p) === part.id);
			if (part.kind === "project") return !last.project;
			if (part.kind === "volume") return !last.volumes.includes(part.id);
			return !last.binds.includes(part.id);
		});
	}

	/**
	 * What a backup takes from the bind mounts: the switched-on ones that the stack still binds, each checked again here and on the
	 * real path. A switch for a folder the stack no longer binds is dropped (it never reaches a mount). A switched-on bind that a
	 * backup may not take any more refuses the run, with the reason.
	 */
	private async bindsToBackUp(row: StackRow): Promise<{
		binds: { key: string; source: string; file: boolean }[];
		failed: { source: string; message: string }[];
	}> {
		if (!storedBinds(this.d.db, row.id).some((b) => b.enabled))
			return { binds: [], failed: [] };
		const known = new Map(
			(await this.bindsOfHealed(row.name, { patient: true })).map((b) => [
				b.source,
				b,
			]),
		);
		// a switch for a folder the compose file does not bind any more is forgotten (above), so that it cannot hold a state back
		const kept = storedBinds(this.d.db, row.id);
		const binds: { key: string; source: string; file: boolean }[] = [];
		const failed: { source: string; message: string }[] = [];
		for (const bind of kept) {
			if (!bind.enabled) continue;
			const mine = known.get(bind.source) as BindCandidate;
			// a share that is gone is not a folder that is: the run fails rather than take a backup without it
			if (mine.problem === NOT_ANSWERING)
				throw new NeoError("UNAVAILABLE", `${bind.source}: ${mine.problem}`);
			// a bind mount that cannot be read now (a folder that is gone, a drive that is away, a place the rule refuses) must not stop
			// the volumes and dumps of the stack: it is left out and the run says so
			if (mine.problem) {
				failed.push({ source: bind.source, message: mine.problem });
				continue;
			}
			try {
				const checked = await checkBind(bind.source, this.bindEnv());
				binds.push({
					key: mine.key,
					source: bind.source,
					file: checked.file === true,
				});
			} catch (error) {
				const text = error instanceof Error ? error.message : String(error);
				failed.push({
					source: bind.source,
					message: text.startsWith(`${bind.source}: `)
						? text.slice(bind.source.length + 2)
						: text,
				});
			}
		}
		return { binds, failed };
	}

	/**
	 * The safety copy of an auto-update run: the chosen mounts, with the services stopped and left stopped when it worked
	 * (the update recreates them; a failed backup starts them again). The snapshot carries the tags `pre-update` and
	 * `autoupdate:<run id>`, and the normal retention never forgets it.
	 */
	async backupBeforeUpdate(
		stack: string,
		input: { mounts: MountId[]; runId: string },
	): Promise<{ jobId: string }> {
		const row = this.requireStack(stack);
		const { repoDir, image, s } = await this.prepare(row, { needsStack: true });
		await this.folderAnswers(row);
		const layout = this.d.stacks.layoutOf(row);
		const { config, uses } = await this.stackVolumes(row, { patient: true });
		const chosen = new Set(
			input.mounts
				.filter((m) => m.startsWith("volume:"))
				.flatMap((m) => {
					const id = m.slice("volume:".length);
					return config.volumes.filter(
						(v) =>
							!v.nfs &&
							!v.gone &&
							(v.name === id || (v.mount && placeId(v.mount) === id)),
					);
				}),
		);
		const volumes = [...chosen].map((v) => v.name);
		const unnamed = unnamedOf([...chosen], uses);
		const projectDir =
			input.mounts.includes("project") && existsSync(layout.projectDir)
				? layout.projectDir
				: null;
		if (volumes.length === 0 && !projectDir)
			throw new NeoError(
				"INVALID",
				`There is nothing to back up for ${row.name}`,
			);
		const runId = randomUUID();
		const params: VolumeBackupParams = {
			stack: row.name as StackName,
			stackId: row.id,
			runId,
			repoDir,
			image,
			volumes: volumes as VolumeBackupParams["volumes"],
			skipped: [],
			unnamed,
			gone: [],
			projectDir,
			leftOut: this.d.data?.leftFolders(row) ?? [],
			binds: [],
			failedBinds: [],
			denied: [],
			dumps: [],
			stopDuringBackup: true,
			leaveStopped: true,
			extraTags: [
				PRE_UPDATE_TAG,
				`autoupdate:${input.runId}`,
				itemTag(stackItemId(row.id)),
			],
			retention: s.retention,
			zone: this.d.zone(),
			trigger: "pre-update",
		};
		const job = await this.d.jobs.start("volume.backup", params);
		this.insertRun("backup", row.id, job.id, runId, "pre-update");
		return { jobId: job.id };
	}

	/**
	 * Forgets the pre-update snapshots of a stack except the ones named. Refused while a backup or restore of the stack runs.
	 * Returns how many were forgotten.
	 */
	async forgetPreUpdate(
		stack: string,
		keepSnapshotIds: string[],
	): Promise<number> {
		const row = this.requireStack(stack);
		const s = this.stored();
		if (!s.target || !s.initialised) return 0;
		for (const job of this.activeBackupJobs())
			if (job.kind === "backup.maintain" || job.target === row.name)
				throw new NeoError(
					"CONFLICT",
					`busy: ${row.name} has a backup or restore running`,
				);
		const setup = this.setup(
			await this.repoDir(s.target, false),
			this.password(),
		);
		// a list that cannot be read throws here: nothing is forgotten on it
		const listed = await resticSnapshots(setup, [
			"--tag",
			`${stackTag(row.name)},${PRE_UPDATE_TAG}`,
		]);
		const keep = (id: string) =>
			keepSnapshotIds.some((k) => k === id || id.startsWith(k));
		// one the owner asked to keep stays; notes that cannot be read throw, and nothing is forgotten
		const chosen = keptByChoice(this.d.db, listed, this.d.clock());
		const drop = listed
			.filter(
				(snap) =>
					snap.tags.includes(PRE_UPDATE_TAG) &&
					!keep(snap.id) &&
					!chosen.has(snap.id),
			)
			.map((snap) => snap.id);
		if (drop.length === 0) return 0;
		const gone = await resticRun(setup, ["forget", ...drop]);
		if (gone.code !== 0)
			throw new NeoError("UNAVAILABLE", resticFailure(gone.lines, gone.code));
		removeNotesOfSnapshots(this.d.db, drop);
		this.onForgot?.(row.id);
		return drop.length;
	}

	/**
	 * Restores one database dump of a stack (B5). `file` copies it into the restore area (`destRoot`); `load` pipes it into the
	 * running database and replaces what the dump holds, so it needs the service's name typed: checked here, whatever the caller
	 * checked. The backup must be this stack's and hold that service's dump, and the service must be a database of the stack now.
	 */
	async restoreDump(input: {
		stack: string;
		snapshotId: string;
		service: string;
		mode: "file" | "load";
		confirm?: string | undefined;
		/** `file`: the restore area; the dump goes into a new folder of it. */
		destRoot: string;
		/** A folder name that is not taken yet below `destRoot`, made from this base. */
		freeName?: ((base: string) => string) | undefined;
	}): Promise<{ jobId: string }> {
		const row = this.requireStack(input.stack);
		if (!ServiceName.safeParse(input.service).success)
			throw new NeoError("INVALID", "That is not a service name");
		if (input.mode === "load" && input.confirm !== input.service)
			throw new NeoError(
				"INVALID",
				`Type the name of the service, ${input.service}, to load the dump into its database`,
			);
		const found = (await this.dumps.detect(row.name)).find(
			(db) => db.service === input.service,
		);
		if (!found)
			throw new NeoError(
				"NOT_FOUND",
				`${input.service} is not a database of ${row.name} that neod can dump`,
			);
		if (input.snapshotId.length < 8)
			throw new NeoError("INVALID", "That is not a backup");
		const snaps = await this.snapshotsWithTag(stackTag(row.name));
		const snap = snaps.find(
			(s) => s.id === input.snapshotId || s.id.startsWith(input.snapshotId),
		);
		if (!snap)
			throw new NeoError("NOT_FOUND", "That backup is not part of this stack");
		if (!snap.tags.includes(dumpTag(input.service)))
			throw new NeoError(
				"NOT_FOUND",
				`That backup holds no dump of ${input.service}`,
			);
		const { repoDir, image } = await this.prepare(row, { needsStack: false });
		const stamp = stampOf(this.d.clock(), this.d.zone());
		const base = `${row.name}-${input.service}-dump-${stamp}`;
		const params: DumpRestoreParams = {
			stack: row.name as StackName,
			stackId: row.id,
			runId: randomUUID(),
			repoDir,
			image,
			snapshotId: snap.id,
			service: input.service,
			engine: found.engine,
			mode: input.mode,
			destDir:
				input.mode === "file"
					? `${input.destRoot}/${input.freeName ? input.freeName(base) : base}`
					: null,
			stamp,
		};
		const job = await this.d.jobs.start("dump.restore", params);
		this.insertRun("restore", row.id, job.id, params.runId);
		return { jobId: job.id };
	}

	async restore(
		input: DockerRestoreInput,
		opts: {
			/** A bind mount copy: neo's restore area; the copy goes into a new folder of it. */
			destRoot?: string;
			/** A folder name that is not taken yet below `destRoot`, made from this base. */
			freeName?: (base: string) => string;
		} = {},
	): Promise<{ jobId: string }> {
		const row = this.requireStack(input.stack);
		if (input.target === "in-place" && input.confirm !== row.name)
			throw new NeoError(
				"INVALID",
				"Type the name of the stack to restore over its current content",
			);
		const { repoDir, image } = await this.prepare(row, { needsStack: false });
		const layout = this.d.stacks.layoutOf(row);
		const live = (await this.d.volumes()).filter((v) => v.stack === row.name);
		const stamp = stampOf(this.d.clock(), this.d.zone());
		let bindSource: string | null = null;
		let destDir: string | null = null;
		let item = input.item;
		let from: string | undefined;
		let copyName: string | undefined;
		let volumeLabel: string | undefined;
		let at: VolumeRestorePlan["at"];
		if (input.item.kind === "bind") {
			// a bind mount: the backup must hold it; in place it must still be one of the stack's, and one a backup may take
			const key = input.item.key;
			const snap = (await this.snapshotsWithTag(stackTag(row.name))).find(
				(s) =>
					s.id === input.snapshotId ||
					(input.snapshotId.length >= 8 && s.id.startsWith(input.snapshotId)),
			);
			if (!snap)
				throw new NeoError(
					"NOT_FOUND",
					"That backup is not part of this stack",
				);
			if (!snap.tags.includes(bindTag(key)))
				throw new NeoError("NOT_FOUND", "That backup holds no such bind mount");
			const mine = (await this.bindsOf(row.name, { patient: true })).find(
				(b) => b.key === key,
			);
			if (input.target === "in-place") {
				if (!mine)
					throw new NeoError(
						"NOT_FOUND",
						"The stack does not bind that folder any more; restore it as a copy",
					);
				if (mine.problem)
					throw new NeoError("INVALID", `${mine.source}: ${mine.problem}`);
				if (mine.file)
					throw new NeoError(
						"INVALID",
						`${mine.source} is one file; restore it as a copy`,
					);
				await checkBind(mine.source, this.bindEnv());
				bindSource = mine.source;
			} else {
				if (!opts.destRoot)
					throw new NeoError(
						"INVALID",
						"A bind mount is restored as a copy through the Backups app",
					);
				// a folder that is neo's own place today (the state volume, a folder neo.env moved there) is not copied out of a backup
				const refused = mine ? bindProblem(mine.source, this.bindEnv()) : null;
				if (mine && refused)
					throw new NeoError("INVALID", `${mine.source}: ${refused}`);
				bindSource = mine?.source ?? null;
				const base = `${row.name}-bind-${key}-${stamp}`;
				const root = opts.destRoot;
				const free = (name: string) => {
					let at = name;
					for (let n = 2; existsSync(`${root}/${at}`); n += 1)
						at = `${name}-${n}`;
					return at;
				};
				destDir = `${root}/${(opts.freeName ?? free)(base)}`;
			}
		} else if (input.item.kind === "volume") {
			const name = input.item.name;
			const plan = await this.volumePlan(
				row,
				input.snapshotId,
				name,
				input.target === "in-place",
			);
			if (plan.place) {
				// an unnamed volume: from where the backup holds it, into the volume the service has at its path now
				item = {
					kind: "volume",
					name: input.target === "in-place" ? plan.into : plan.from,
				};
				from = plan.from;
				at = plan.at;
				volumeLabel = placeWords(plan.place);
				if (input.target === "copy")
					copyName = copyVolumeName(row.name, plan.place, plan.from, stamp);
			} else {
				const into = input.target === "in-place" ? plan.into : name;
				let volume = live.find((v) => v.name === into);
				if (
					input.target === "in-place" &&
					(!volume || stackDataVolumeHash(into) !== null)
				) {
					// one Docker has lost is made by neod, before a container for the restore gets an empty one from Docker; a wrong one is refused
					await this.d.data?.readyFor(row, into);
					volume = (await this.d.volumes()).find((v) => v.name === into);
				}
				if (plan.data !== undefined) {
					item = { kind: "volume", name: into };
					from = plan.from;
					volumeLabel = plan.data;
				}
				// neod's own names say the place, which is not the copy's, and leave no room for more
				if (input.target === "copy" && stackDataVolumeHash(name) !== null)
					copyName = `${(name.split(".")[0] ?? "").slice(0, 38)}-restored-${stamp}`;
				// one that moved to the NAS since: a backup from before holds it, and a copy of that touches nothing on the NAS
				if (volume?.nfs) {
					const held = (await this.snapshotsWithTag(stackTag(row.name)))
						.find(
							(s) =>
								s.id === input.snapshotId ||
								(input.snapshotId.length >= 8 &&
									s.id.startsWith(input.snapshotId)),
						)
						?.tags.includes(`volume:${name}`);
					if (!held)
						throw new NeoError(
							"INVALID",
							"A volume on the NAS is not in the backups",
						);
					if (input.target === "in-place")
						throw new NeoError(
							"INVALID",
							`The volume ${name} is on the NAS now; restore it as a copy`,
						);
					await this.assertNasVolumes(
						row.name,
						input.snapshotId,
						[name],
						"copy",
					);
				}
				if (input.target === "in-place" && !volume)
					throw new NeoError(
						"NOT_FOUND",
						`The volume ${name} does not exist; restore it as a copy`,
					);
				if (input.target === "copy" && !copyName && name.length > 41)
					throw new NeoError(
						"INVALID",
						"The volume name is too long for a copy",
					);
			}
		} else {
			await mustAnswer([layout.projectDir], { patient: true });
			if (!existsSync(layout.projectDir) && input.target === "in-place")
				throw new NeoError("NOT_FOUND", "The project folder does not exist");
			if (
				input.target === "in-place" &&
				this.d.data?.movedFolders(row).length
			) {
				const held = (await this.snapshotsWithTag(stackTag(row.name))).find(
					(s) =>
						s.id === input.snapshotId ||
						(input.snapshotId.length >= 8 && s.id.startsWith(input.snapshotId)),
				);
				const problem = this.projectProblem(row, held?.tags ?? []);
				if (problem) throw new NeoError("INVALID", problem);
			}
		}
		// a bind mount copy is written into neo's restore area, on the disk that holds neo's database: it must fit beside the reserve
		// (the job asks again before it writes)
		if (destDir && input.item.kind === "bind")
			await this.assertCopyRoom(
				input.snapshotId,
				[bindSnapshotPath(input.item.key)],
				destDir,
			);
		const runId = randomUUID();
		const params: VolumeRestoreParams = {
			stack: row.name as StackName,
			stackId: row.id,
			runId,
			repoDir,
			image,
			snapshotId: input.snapshotId,
			item,
			...(from ? { from, label: volumeLabel } : {}),
			...(at ? { at } : {}),
			...(copyName ? { copyName } : {}),
			target: input.target,
			projectDir: input.item.kind === "projectDir" ? layout.projectDir : null,
			stamp,
			bindSource,
			destDir,
			denied: this.bindEnv().denied as string[],
		};
		// the plan and the room check read the repository, which takes a while: something may have started on the stack since
		this.assertIdle(row);
		const job = await this.d.jobs.start("volume.restore", params);
		this.insertRun("restore", row.id, job.id, runId);
		return { jobId: job.id };
	}

	/**
	 * What a snapshot's volume `name` (or the volume a service has today) is restored from and into. A named volume goes by its
	 * name, as ever; an unnamed one by the place the snapshot says it had (`planVolumeRestore`). Throws the sentence that says why
	 * it cannot be placed; nothing has been touched then.
	 */
	async volumePlan(
		row: StackRow,
		snapshotId: string,
		name: string,
		inPlace: boolean,
		read = this.planReader(row),
	): Promise<VolumeRestorePlan> {
		const plain = { from: name, into: name, place: null };
		const unnamed = ANONYMOUS_VOLUME.test(name);
		const moved = unnamed ? null : this.d.data?.targetOf(row, name);
		if (moved) {
			if (inPlace && moved.into === null)
				throw new VolumePlaceError(
					"INVALID",
					moved.name.startsWith("./")
						? `${moved.name} is a folder of the app's own now, not a volume. Nothing was changed. Restore it as a copy.`
						: `The app does not use ${moved.name} any more. Nothing was changed. Restore it as a copy.`,
				);
			return { ...plain, into: moved.into ?? name, data: moved.name };
		}
		// no unnamed volume was ever here: there is nothing to look up
		if (!unnamed && storedUnnamed(this.configOf(row.id)).length === 0)
			return plain;
		const { now, snapshots } = await read();
		const snap = snapshots.find(
			(s) =>
				s.id === snapshotId ||
				(snapshotId.length >= 8 && s.id.startsWith(snapshotId)),
		);
		if (!snap)
			throw new NeoError("NOT_FOUND", "That backup is not part of this stack");
		const plan = planVolumeRestore({
			requested: name,
			inPlace,
			tags: snap.tags,
			uses: now.uses,
			switches: now.switches,
		});
		if (!plan.place || !inPlace) return plan;
		const target = now.all.find((v) => v.name === plan.into);
		const where = `${plan.place.service} at ${plan.place.path}`;
		if (!target)
			throw new VolumePlaceError(
				"NOT_FOUND",
				`The volume of ${where} does not exist; restore it as a copy`,
			);
		if (target.nfs)
			throw new VolumePlaceError(
				"INVALID",
				`The volume of ${where} is on the NAS now. Nothing was changed. Restore it as a copy.`,
			);
		if (!ANONYMOUS_VOLUME.test(target.name) && target.stack !== row.name)
			throw new VolumePlaceError(
				"INVALID",
				`The volume of ${where} is now ${target.name}, which is not this stack's own. Nothing was changed. Restore it as a copy.`,
			);
		return plan;
	}

	/**
	 * What only the server can know about restoring from each backup of a stack, for the sheet to show as it is: which unnamed
	 * volume cannot go back in place and why, why the whole stack cannot, and what the app has now that a backup lacks. The
	 * reasons are the restore's own (`volumePlan`, `checkVolumeRestores`), so the sheet blocks only what a restore would refuse.
	 */
	async judgeRestores(
		stack: string,
		snapshots: StackSnapshots,
	): Promise<
		Map<string, Pick<RestorePointView, "unnamed" | "wholeBlocked" | "lacking">>
	> {
		const row = this.requireStack(stack);
		const read = this.planReader(row, snapshots);
		const out = new Map<
			string,
			Pick<RestorePointView, "unnamed" | "wholeBlocked" | "lacking">
		>();
		/** The sentence of a refusal; nothing was tried yet, so nothing needs to be said to be unchanged. */
		const why = (check: Promise<unknown>): Promise<string | undefined> =>
			check.then(
				() => undefined,
				(error) => {
					if (!(error instanceof NeoError)) throw error;
					return error.message.replace(" Nothing was changed.", "");
				},
			);
		for (const snap of snapshots) {
			const { now } = await read();
			const held = heldUnnamed(snap.tags).slice(0, 400);
			const unnamed: NonNullable<RestorePointView["unnamed"]> = [];
			for (const volume of held) {
				const blocked = await why(
					this.volumePlan(row, snap.id, volume.name, true, read),
				);
				unnamed.push(blocked ? { ...volume, blocked } : volume);
			}
			const wholeBlocked =
				held.length > 0 || snap.tags.some((t) => this.isMoved(row, t))
					? await why(
							this.checkVolumeRestores(
								stack,
								snap.id,
								snap.tags
									.filter((t) => t.startsWith("volume:"))
									.map((t) => t.slice(7)),
								read,
								snap.tags.includes("project") ? snap.tags : undefined,
							),
						)
					: undefined;
			const lacking = lackingUnnamed(now.config.volumes, now.uses, snap.tags);
			out.set(snap.id, {
				...(unnamed.length > 0 ? { unnamed } : {}),
				...(wholeBlocked ? { wholeBlocked } : {}),
				...(lacking.length > 0 ? { lacking } : {}),
			});
		}
		return out;
	}

	/** The folders of the stack's own that lie elsewhere now. */
	movedFolders(row: StackRow): string[] {
		return this.d.data?.movedFolders(row).map((f) => f.key) ?? [];
	}

	/** Whether a tag names a volume that has another place now, or the stack's folder while a folder of it has one. */
	private isMoved(row: StackRow, tag: string): boolean {
		const { data } = this.d;
		if (!data) return false;
		return tag === "project"
			? data.movedFolders(row).length > 0
			: tag.startsWith("volume:") && data.targetOf(row, tag.slice(7)) !== null;
	}

	/**
	 * What the plans of one request are made from, read when the first one needs it and then handed on: a listing of the
	 * repository is a container on the NAS.
	 */
	planReader(row: StackRow, listed?: StackSnapshots) {
		const load = async () => ({
			now: await this.stackVolumes(row, { patient: true }),
			snapshots: listed ?? (await this.snapshotsWithTag(stackTag(row.name))),
		});
		let read: ReturnType<typeof load> | undefined;
		return () => {
			read ??= load();
			return read;
		};
	}

	/**
	 * The check of a restore of several volumes in place, before its first step: every one has somewhere to go, and no two the
	 * same.
	 */
	async checkVolumeRestores(
		stack: string,
		snapshotId: string,
		names: readonly string[],
		read = this.planReader(this.requireStack(stack)),
		/** The tags of the backup, when the stack's folder is to go back too. */
		project?: readonly string[],
	): Promise<void> {
		const row = this.requireStack(stack);
		const problem = project ? this.projectProblem(row, project) : null;
		if (problem) throw new VolumePlaceError("INVALID", problem);
		const targets = new Set<string>();
		for (const name of names) {
			const { into } = await this.volumePlan(
				row,
				snapshotId,
				name,
				true,
				read,
			).catch((error) => {
				// the sentence of one volume: the others of this backup can still be restored, each by itself
				if (!(error instanceof VolumePlaceError)) throw error;
				throw new VolumePlaceError(
					error.code,
					`${error.message.replace(/\.?$/, ".")} The other parts can be restored one by one.`,
				);
			});
			if (targets.has(into))
				throw new NeoError(
					"CONFLICT",
					"Two volumes of this backup would go into the same volume. Nothing was changed. Restore the whole stack as a copy, or one volume at a time.",
				);
			targets.add(into);
		}
	}

	/** The room checks of this host's disk: Disk > VM reserve, and a seam for tests. */
	spaceDeps(): SpaceDeps {
		return {
			...(this.d.statfs ? { statfs: this.d.statfs } : {}),
			reservePercent: () => readStorageSettings(this.d.db).reservePercent,
		};
	}

	/**
	 * Refuses a copy that does not fit into `destDir` (neo's restore area) beside the reserve, counted from what the backup holds at
	 * `paths`. Asked before a restore starts, so that nothing is written; the job asks again.
	 */
	async assertCopyRoom(
		snapshotId: string,
		paths: readonly string[],
		destDir: string,
	): Promise<void> {
		const problem = await copyRoomProblem(
			this.spaceDeps(),
			await this.resticSetup(),
			snapshotId,
			paths,
			destDir,
		);
		if (problem) throw new NeoError("INVALID", problem);
	}

	/**
	 * The volumes of a backup that are on the NAS now: nothing of them goes back in place, and their copies are written to this
	 * computer's Docker disk, which must take them (and `alongside`, what else the restore writes here) beside the reserve. Asked
	 * before the first step of a restore.
	 */
	async assertNasVolumes(
		stack: string,
		snapshotId: string,
		names: readonly string[],
		target: "copy" | "in-place",
		alongside: readonly string[] = [],
	): Promise<void> {
		const live = await this.d.volumes();
		const nas = names.filter((name) =>
			live.some((v) => v.stack === stack && v.name === name && v.nfs),
		);
		if (nas.length === 0) return;
		if (target === "in-place")
			throw new NeoError(
				"INVALID",
				`The volume ${nas[0]} is on the NAS now. Restore it as a copy. The other parts can be restored one by one.`,
			);
		const bytes = await snapshotBytes(await this.resticSetup(), snapshotId, [
			...nas.map((name) => `/data/${name}`),
			...alongside,
		]);
		const problem = await roomProblem(this.spaceDeps(), DOCKER_ROOT, bytes);
		if (problem)
			throw new NeoError(
				"INVALID",
				`${problem}. The copy of a volume that is on the NAS now is written to this computer's disk; make room, or restore less of it`,
			);
	}

	/** `check` of the repository now (the weekly run also prunes). */
	async verify(): Promise<{ jobId: string }> {
		return this.startMaintain(false);
	}

	private async startMaintain(prune: boolean): Promise<{ jobId: string }> {
		const { repoDir, image } = await this.prepare(null, { needsStack: false });
		const runId = randomUUID();
		const job = await this.d.jobs.start("backup.maintain", {
			runId,
			repoDir,
			image,
			prune,
		});
		this.insertRun("maintain", null, job.id, runId);
		return { jobId: job.id };
	}

	async restorePoints(stack: string): Promise<RestorePoint[]> {
		const row = this.requireStack(stack);
		const s = this.stored();
		if (!s.target || !s.initialised) return [];
		const repoDir = await this.repoDir(s.target, false);
		const snapshots = await resticSnapshots(
			this.setup(repoDir, this.password()),
			["--tag", stackTag(row.name)],
		);
		return snapshots
			.sort((a, b) => b.time - a.time)
			.map((snap) => ({
				snapshotId: snap.id,
				at: snap.time,
				stack: row.name as StackName,
				paths: snap.paths,
				sizeBytes: null,
			}));
	}

	// ---- the scheduler ----

	private scheduleActive(s: StoredDockerBackup): boolean {
		return (
			s.enabled && s.schedule.enabled && s.target !== null && s.initialised
		);
	}

	/**
	 * What applies to one stack: the Docker defaults, or the stack's own schedule and switch when it has an overlay row (the items
	 * layer, `setEnabled` / `setSchedule` on a stack item). Without an overlay the stack is on exactly when the Docker schedule is.
	 */
	effective(
		row: StackRow,
		s: StoredDockerBackup = this.stored(),
	): {
		enabled: boolean;
		own: boolean;
		at: string;
		days: DockerBackupSchedule["days"];
		retention: RetentionPolicy;
		savedAt: number | null;
	} {
		const overlay = new ItemStore(this.d.db).overlay(row.id);
		const own = overlay ? ownScheduleOf(overlay) : null;
		return {
			enabled: stackBackupOn(s, overlay),
			own: own !== null,
			at: own?.at ?? s.schedule.at,
			days: own?.days ?? s.schedule.days,
			retention: own?.retention ?? s.retention,
			savedAt: overlay
				? Math.max(overlay.updatedAt, s.savedAt ?? 0)
				: s.savedAt,
		};
	}

	/** A target and a made repository exist: a scheduled backup can start. */
	configured(): boolean {
		const s = this.stored();
		return Boolean(s.target && s.initialised);
	}

	/** The defaults of the Docker group as the items layer shows them (time, days, retention). */
	defaultsGroup(): {
		at: string;
		days: DockerBackupSchedule["days"];
		retention: RetentionPolicy;
	} {
		const s = this.stored();
		return {
			at: s.schedule.at,
			days: s.schedule.days,
			retention: s.retention,
		};
	}

	/** The stacks that have something to back up: deployed, with at least a volume or the project folder. */
	backedUpStacks(): StackRow[] {
		return this.d.stacks.list().filter((r) => r.deployedRev !== null);
	}

	/** The subject kind 2c's scheduler runs: every deployed stack, all due at the one Docker time. */
	subjectKind(): SubjectKind {
		return {
			due: async (now) => {
				this.settle();
				const s = this.stored();
				// a repository is needed for any of it; each stack is on by the Docker schedule or by its own switch
				if (!(s.target && s.initialised)) return [];
				const out: BackupSubject[] = [];
				for (const row of this.backedUpStacks()) {
					const eff = this.effective(row, s);
					if (!eff.enabled) continue;
					const due = lastPlanned(now, eff.at, eff.days, this.d.zone());
					if (due === null) continue;
					const last = this.lastRun(row.id);
					if (last?.result === "running") continue;
					// a schedule saved after its time waits for the next one; a failed run counts as the run for that time
					if (due > Math.max(eff.savedAt ?? 0, last?.at ?? 0))
						out.push({ kind: "stack", stackId: row.id });
				}
				// the weekly upkeep follows the last due stack, never beside a backup (restic locks the repository)
				const planned = lastPlanned(
					now,
					s.schedule.at,
					s.schedule.days,
					this.d.zone(),
				);
				if (
					planned !== null &&
					out.length === 0 &&
					planned > (s.savedAt ?? 0) &&
					now - (s.lastMaintained ?? 0) >= WEEK_MS &&
					this.activeBackupJobs().length === 0
				) {
					try {
						await this.startMaintain(true);
						writeDockerBackup(
							this.d.db,
							{ ...this.stored(), lastMaintained: now },
							now,
						);
					} catch (error) {
						this.d.onError?.("the weekly backup upkeep did not start", error);
						writeDockerBackup(
							this.d.db,
							{ ...this.stored(), lastMaintained: now },
							now,
						);
					}
				}
				return out;
			},
			start: async (subject) => {
				if (subject.kind !== "stack")
					throw new NeoError("INVALID", "Not a stack");
				const row = this.d.stacks.byId(subject.stackId);
				if (!row) throw new NeoError("NOT_FOUND", "The stack is gone");
				return (await this.startBackup(row, "scheduled")).jobId;
			},
			failed: (subject, error) => {
				if (subject.kind !== "stack") return;
				const row = this.d.stacks.byId(subject.stackId);
				if (!row) return;
				// the failure is a row: Home shows it, and the missed time is not retried every 30 s
				this.d.db
					.insert(dockerBackupRun)
					.values({
						id: randomUUID(),
						jobId: "none",
						stackId: row.id,
						kind: "backup",
						at: this.d.clock(),
						durationMs: 0,
						result: "failed",
						trigger: "scheduled",
						error: (error instanceof Error
							? error.message
							: "The backup could not start"
						).slice(0, 500),
					})
					.run();
			},
		};
	}

	/** Who uses the backup share: a Docker backup job, or a scheduled run due within ten minutes. */
	inUse = async (share: string): Promise<string[]> => {
		const s = this.stored();
		if (s.target?.mount !== share) return [];
		if (this.activeBackupJobs().length > 0)
			return ["a Docker backup, restore or check is running on it"];
		if (this.scheduleActive(s)) {
			const now = this.d.clock();
			const next = nextPlanned(
				now,
				s.schedule.at,
				s.schedule.days,
				this.d.zone(),
			);
			if (next !== null && next - now <= 10 * 60_000)
				return ["a scheduled Docker backup is due on it within 10 minutes"];
		}
		return [];
	};

	/** What the volume list shows about one volume. */
	volumeInfo(volume: {
		name: string;
		stack: StackName | null;
		nfs: boolean;
	}): DockerVolume["backup"] {
		if (!volume.stack || volume.nfs) return null;
		const s = this.stored();
		if (!s.target) return null;
		const row = this.d.stacks.byName(volume.stack);
		if (!row) return null;
		const enabled =
			this.storedConfig(row.id)?.volumes.find((v) => v.name === volume.name)
				?.enabled ?? true;
		const last = this.lastRun(row.id);
		const lastDone =
			last && (last.result === "succeeded" || last.result === "failed")
				? last
				: null;
		return {
			enabled,
			lastAt: lastDone?.at ?? null,
			lastResult: lastDone ? (lastDone.result as "succeeded" | "failed") : null,
		};
	}

	/**
	 * Home items of the Docker side that are not about one item: the weekly check found a problem. A failed or overdue backup of a
	 * stack is the items layer's (`ItemsService.attention`), so it is not told twice.
	 */
	attention(): AttentionItem[] {
		this.settle();
		const items: AttentionItem[] = [];
		const maintain = this.d.db
			.select()
			.from(dockerBackupRun)
			.where(eq(dockerBackupRun.kind, "maintain"))
			.orderBy(desc(dockerBackupRun.at))
			.limit(1)
			.get();
		if (maintain?.result === "failed")
			items.push({
				id: "docker-backup-maintain-failed",
				level: "warn",
				title: "The check of the Docker backup repository failed",
				detail:
					`${maintain.error ?? "The check did not finish."} The backups on the share may not be readable; run the check again.`.slice(
						0,
						500,
					),
				href: "/backups/storage",
			});
		return items;
	}

	// ---- the repository, for the items layer (`ResticPort`) ----

	/** The folder and image a job needs, or why a backup cannot start: the repository must be made, its share there, no check running. */
	async repoReady(): Promise<{ repoDir: string; image: string }> {
		const s = this.stored();
		if (!s.target || !s.initialised)
			throw new NeoError(
				"INVALID",
				"The backup repository is not set up yet (Backups › Storage)",
			);
		const image = this.requireImage();
		for (const job of this.activeBackupJobs())
			if (job.kind === "backup.maintain")
				throw new NeoError("CONFLICT", "busy: the repository is being checked");
		await this.assertBackupShare(s.target);
		return { repoDir: await this.repoDir(s.target, false), image };
	}

	/** A restic setup for runs neo makes itself (listing and forgetting snapshots of an item). */
	async resticSetup(): Promise<ResticSetup> {
		const { repoDir } = await this.repoReady();
		return this.setup(repoDir, this.password());
	}

	/** The mount point of the share the repository is on (a path no folder item may read), or null. */
	shareMount(): string | null {
		const s = this.stored();
		if (!s.target) return null;
		try {
			return this.d.storage.pathOf(s.target.mount, "");
		} catch {
			return null;
		}
	}

	private stats: {
		at: number;
		bytes: number | null;
		snapshots: number | null;
	} | null = null;
	private statsLooking = false;

	private async lookStats(): Promise<void> {
		if (this.statsLooking) return;
		this.statsLooking = true;
		try {
			const setup = await this.resticSetup();
			const signal = AbortSignal.timeout(INIT_TIMEOUT_MS);
			const raw = await resticRun(
				setup,
				["stats", "--mode", "raw-data", "--json"],
				{ readOnlyRepo: true, json: false, signal },
			);
			let bytes: number | null = null;
			for (const line of raw.lines) {
				if (!line.trim().startsWith("{")) continue;
				try {
					const j = JSON.parse(line) as { total_size?: unknown };
					if (typeof j.total_size === "number") bytes = j.total_size;
				} catch {}
			}
			// a list that cannot be read is an unknown count, not zero
			const count = await resticSnapshots(setup, [], { signal }).then(
				(list) => list.length,
				() => null,
			);
			this.stats = { at: this.d.clock(), bytes, snapshots: count };
		} catch {
			this.stats = {
				at: this.d.clock(),
				bytes: this.stats?.bytes ?? null,
				snapshots: this.stats?.snapshots ?? null,
			};
		} finally {
			this.statsLooking = false;
		}
	}

	/**
	 * What the repository looks like: its state, where it is, how big it is and when it was last checked. The size comes from
	 * `restic stats`, which is slow, so it is looked up in the background (and waited for with `wait`, at most once in ten minutes).
	 */
	async facts(opts: { wait?: boolean } = {}): Promise<{
		state: RepositoryState;
		share: string | null;
		folder: string | null;
		bytes: number | null;
		snapshots: number | null;
		lastCheckAt: number | null;
		lastCheckOk: boolean | null;
		passwordSet: boolean;
		space: { totalBytes: number; freeBytes: number } | null;
	}> {
		this.settle();
		const s = this.stored();
		const check = this.d.db
			.select()
			.from(dockerBackupRun)
			.where(eq(dockerBackupRun.kind, "maintain"))
			.orderBy(desc(dockerBackupRun.at))
			.all()
			.find((r) => r.result === "succeeded" || r.result === "failed");
		const passwordSet =
			this.d.secrets.available && this.d.secrets.has(PASSWORD_SECRET);
		let state: RepositoryState = "ready";
		let space: { totalBytes: number; freeBytes: number } | null = null;
		if (!s.target) state = "no-share";
		else if (!s.initialised) state = "missing";
		else {
			const share = (await this.d.storage.list().catch(() => [])).find(
				(m) => m.spec.name === s.target?.mount,
			);
			if (!share) state = "no-share";
			else if (["failed", "stalled", "missing"].includes(share.status.state))
				state = "unreachable";
			if (
				share &&
				share.status.sizeBytes !== null &&
				share.status.freeBytes !== null
			)
				space = {
					totalBytes: share.status.sizeBytes,
					freeBytes: share.status.freeBytes,
				};
		}
		const fresh = this.stats && this.d.clock() - this.stats.at < 10 * 60_000;
		if (state === "ready" && !fresh) {
			const look = this.lookStats();
			if (opts.wait) await look;
			else void look;
		}
		return {
			state,
			share: s.target?.mount ?? null,
			folder: s.target?.folder ?? null,
			bytes: this.stats?.bytes ?? null,
			snapshots: this.stats?.snapshots ?? null,
			lastCheckAt: check ? check.at : null,
			lastCheckOk: check ? check.result === "succeeded" : null,
			passwordSet,
			space,
		};
	}

	/** The snapshots that carry a tag (all of an item's), newest first. */
	async snapshotsWithTag(tag: string): Promise<
		{
			id: string;
			time: number;
			tags: string[];
			paths: string[];
			excludes: string[];
			bytes: number | null;
			addedBytes: number | null;
		}[]
	> {
		const snapshots = await resticSnapshots(
			await this.resticSetup(),
			["--tag", tag],
			{ signal: AbortSignal.timeout(INIT_TIMEOUT_MS) },
		);
		return snapshots
			.sort((a, b) => b.time - a.time)
			.map((s) => ({
				id: s.id,
				time: s.time,
				tags: s.tags,
				paths: s.paths,
				excludes: s.excludes ?? [],
				bytes: s.bytes ?? null,
				addedBytes: s.addedBytes ?? null,
			}));
	}

	/**
	 * Forgets snapshots of one item: each id must be a snapshot that carries the item's tag now (never another item's). The space
	 * comes back at the next weekly upkeep. A snapshot that is gone already counts as forgotten.
	 */
	async forgetOfItem(tag: string, ids: string[]): Promise<void> {
		if (ids.length === 0) return;
		if (!ids.every((id) => /^[a-f0-9]{8,64}$/.test(id)))
			throw new NeoError("INVALID", "That is not a snapshot id");
		const mine = await this.snapshotsWithTag(tag);
		const wanted = ids.filter((id) =>
			mine.some((s) => s.id.startsWith(id) || id.startsWith(s.id)),
		);
		if (wanted.length !== ids.length)
			throw new NeoError("NOT_FOUND", "That backup is not part of this item");
		const out = await resticRun(
			await this.resticSetup(),
			["forget", ...wanted],
			{
				signal: AbortSignal.timeout(INIT_TIMEOUT_MS),
				retryLock: VM_FORGET_LOCK_WAIT,
			},
		);
		if (out.code !== 0)
			throw new NeoError("UNAVAILABLE", resticFailure(out.lines, out.code));
		// the full ids of what was named
		const forgotten = mine.filter((s) =>
			wanted.some((id) => s.id.startsWith(id) || id.startsWith(s.id)),
		);
		removeNotesOfSnapshots(
			this.d.db,
			forgotten.map((s) => s.id),
		);
		// the row of a failed run stores no snapshot id: its note goes by the run tag
		new BackupNotes(this.d.db).remove(
			forgotten.flatMap((s) => runOfTags(s.tags) ?? []),
		);
	}
}
