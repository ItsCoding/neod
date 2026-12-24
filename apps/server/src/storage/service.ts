import { randomBytes, randomInt } from "node:crypto";
import { readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HelperClient } from "@neo/host";
import {
	type AttentionItem,
	MOUNT_ROOT,
	type MountName,
	type MountPurpose,
	MountPurposes,
	type NasEntry,
	type NasMount,
	NeoError,
	NfsMountSpec,
	type NfsMountStatus,
	type StorageTestInput,
	StorageTestInput as StorageTestInputSchema,
	type StorageTestResult,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { nasMount } from "../db/schema.js";
import {
	browseShare,
	confine,
	folderEmpty,
	onShare,
	sharePath,
} from "./browse.js";
import { isUnhealthy, storageAttention } from "./health.js";
import { clearShareRoles } from "./layout.js";
import { type ActivityLog, NfsActivity } from "./nfs-activity.js";

/** Why a share is in use: one sentence per reason, shown in the refusal. */
export type InUseCheck = (share: MountName) => Promise<string[]>;

export interface StorageDeps {
	db: Db;
	helper: HelperClient;
	clock: () => number;
	/** Where the shares are mounted (tests use a temporary folder). */
	mountRoot?: string;
	/** Health and reconcile period. */
	intervalMs?: number;
	/** A status younger than this is not asked for again by `list`. */
	statusMaxAgeMs?: number;
	/** Bound of one file system call on a share. */
	fileDeadlineMs?: number;
	onError?: (what: string, error: unknown) => void;
	/** Where "nfs activity on <share>" lines go (reads, writes and listings the NFS client did since the last tick). */
	log?: ActivityLog;
	/** The text of /proc/self/mountstats (tests pass their own). */
	readMountstats?: () => Promise<string>;
	/** The six digits of a test mount's name. */
	testDigits?: () => string;
}

const UNHEALTHY_TEXT = "neo-helper is not running";

const absentStatus = (
	name: MountName,
	message: string,
	state: NfsMountStatus["state"] = "failed",
): NfsMountStatus => ({
	name,
	state,
	since: null,
	message,
	freeBytes: null,
	sizeBytes: null,
});

const sameSpec = (a: NfsMountSpec, b: NfsMountSpec) =>
	a.name === b.name &&
	a.server === b.server &&
	a.export === b.export &&
	a.version === b.version &&
	a.readOnly === b.readOnly;

/**
 * The NFS shares of this host (4.2b). The database holds the desired shares; the units live in systemd, written by
 * neo-helper. The service reconciles the two every minute, watches each share's health, refuses to unmount or remove a
 * share something uses, and is the only door to files on a share (`pathOf`, `browse`, `ensureMounted`).
 */
/** The name `test()` gives its temporary unit. */
const STALE_TEST = /^neotest\d{6}$/;

export class StorageService {
	private readonly root: string;
	private readonly statuses = new Map<
		string,
		{ at: number; status: NfsMountStatus }
	>();
	private readonly listeners = new Set<(m: NasMount) => void>();
	private readonly users = new Set<InUseCheck>();
	private readonly probeListeners = new Set<
		(name: MountName, at: number) => void
	>();
	private foreign: NfsMountSpec[] = [];
	private timer: ReturnType<typeof setInterval> | undefined;
	private busy = false;
	private queue: Promise<void> = Promise.resolve();
	/** Names of the temporary test mounts that exist right now (never reconciled, never listed). */
	private readonly testing = new Set<string>();

	/** What the NFS client did on the shares since the last tick; only with a logger. */
	private readonly activity?: NfsActivity;

	constructor(private readonly deps: StorageDeps) {
		this.root = deps.mountRoot ?? MOUNT_ROOT;
		if (deps.log)
			this.activity = new NfsActivity({
				root: this.root,
				log: deps.log,
				clock: deps.clock,
				read: deps.readMountstats,
			});
	}

	private get fileMs() {
		return this.deps.fileDeadlineMs ?? 8000;
	}

	/**
	 * One at a time: reconcile and the operations that change a unit and its row together (add, update, remove) never
	 * interleave, so a reconcile cannot see a unit without its row (or a row without its unit) and write or list it by mistake.
	 * A failed run does not block the next one. Nothing inside calls `list` or `reconcile`.
	 */
	private exclusive<T>(run: () => Promise<T>): Promise<T> {
		const result = this.queue.then(run);
		this.queue = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	// ---- the desired shares ----

	private rows(): { spec: NfsMountSpec; purposes: MountPurpose[] }[] {
		const out: { spec: NfsMountSpec; purposes: MountPurpose[] }[] = [];
		for (const row of this.deps.db.select().from(nasMount).all()) {
			const spec = NfsMountSpec.safeParse(row.spec);
			const purposes = MountPurposes.safeParse(row.purposes);
			if (spec.success && purposes.success)
				out.push({ spec: spec.data, purposes: purposes.data });
		}
		return out.sort((a, b) => a.spec.name.localeCompare(b.spec.name));
	}

	private row(name: string) {
		const found = this.rows().find((r) => r.spec.name === name);
		if (!found) throw new NeoError("NOT_FOUND", `No NAS share named ${name}`);
		return found;
	}

	// ---- status and change notification ----

	/** The share's status from the helper (never throws: a helper that does not answer is a failed share). */
	private async fetchStatus(name: MountName): Promise<NfsMountStatus> {
		for (const listener of this.probeListeners)
			listener(name, this.deps.clock());
		try {
			return await this.deps.helper.call("mount.status", { name });
		} catch (error) {
			return absentStatus(
				name,
				error instanceof NeoError ? error.message : UNHEALTHY_TEXT,
			);
		}
	}

	private remember(status: NfsMountStatus, force = false): boolean {
		const before = this.statuses.get(status.name)?.status.state;
		this.statuses.set(status.name, { at: this.deps.clock(), status });
		return force || before !== status.state;
	}

	private emit(mount: NasMount) {
		for (const listener of this.listeners) {
			try {
				listener(mount);
			} catch (error) {
				this.deps.onError?.("a storage listener failed", error);
			}
		}
	}

	private mountOf(
		row: { spec: NfsMountSpec; purposes: MountPurpose[] },
		status: NfsMountStatus,
	): NasMount {
		return { spec: row.spec, purposes: row.purposes, status };
	}

	/** Reads the status, remembers it and tells the listeners when the state changed. */
	private async refresh(name: MountName, force = false): Promise<NasMount> {
		const row = this.row(name);
		const status = await this.fetchStatus(name);
		const changed = this.remember(status, force);
		const mount = this.mountOf(row, status);
		if (changed) this.emit(mount);
		return mount;
	}

	onChange(listener: (m: NasMount) => void): () => void {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	}

	registerUser(fn: InUseCheck): () => void {
		this.users.add(fn);
		return () => void this.users.delete(fn);
	}

	/**
	 * Calls `listener` whenever a share is about to be probed (`mount.status` runs `stat -f` on it, one request to the NAS):
	 * the process overview counts these as neod's own checks.
	 */
	onShareCheck(listener: (name: MountName, at: number) => void): () => void {
		this.probeListeners.add(listener);
		return () => void this.probeListeners.delete(listener);
	}

	/** The names of the shares neo has set up (no helper call). */
	shareNames(): MountName[] {
		return this.rows().map((r) => r.spec.name);
	}

	// ---- reading ----

	async list(): Promise<NasMount[]> {
		const maxAge = this.deps.statusMaxAgeMs ?? 20_000;
		const rows = this.rows();
		if (rows.length === 0) await this.reconcile(true);
		const mounts = await Promise.all(
			rows.map(async (row) => {
				const cached = this.statuses.get(row.spec.name);
				if (cached && this.deps.clock() - cached.at < maxAge)
					return this.mountOf(row, cached.status);
				return this.refresh(row.spec.name);
			}),
		);
		const foreign = await Promise.all(
			this.foreign
				.filter((s) => !rows.some((r) => r.spec.name === s.name))
				.map(async (spec): Promise<NasMount> => {
					// kept as long as the status of neod's own shares: every caller would else ask that other server again
					let cached = this.statuses.get(spec.name);
					if (!cached || this.deps.clock() - cached.at >= maxAge) {
						this.remember(await this.fetchStatus(spec.name));
						cached = this.statuses.get(spec.name) as NonNullable<typeof cached>;
					}
					return {
						spec,
						purposes: [],
						status: cached.status,
						foreign: true,
					};
				}),
		);
		return [...mounts, ...foreign];
	}

	/**
	 * Every configured share with its last known state (the health check keeps it): no helper call, so a share that hangs
	 * delays nobody. One that was not asked yet (just after the start) counts as waiting for its first use, as a share that is
	 * set up does.
	 */
	known(): NasMount[] {
		return this.rows().map((row) =>
			this.mountOf(
				row,
				this.statuses.get(row.spec.name)?.status ?? {
					...absentStatus(row.spec.name, "", "unmounted"),
					onDemand: true,
				},
			),
		);
	}

	/** The Home items for shares that do not answer, from the last status of each (no helper call). */
	attention(): AttentionItem[] {
		return storageAttention(this.known());
	}

	// ---- changing ----

	async add(
		input: NfsMountSpec,
		purposes: MountPurpose[] = [],
	): Promise<NasMount> {
		const spec = NfsMountSpec.parse(input);
		const checked = MountPurposes.parse(purposes);
		// The unit and the row appear together, so no reconcile sees one without the other.
		await this.exclusive(async () => {
			if (this.rows().some((r) => r.spec.name === spec.name))
				throw new NeoError("CONFLICT", `A share named ${spec.name} exists`);
			if (this.foreign.some((s) => s.name === spec.name))
				throw new NeoError(
					"CONFLICT",
					`A mount unit named ${spec.name} exists that neod did not set up`,
				);
			await this.deps.helper.call("mount.write", { spec });
			const now = this.deps.clock();
			this.deps.db
				.insert(nasMount)
				.values({
					name: spec.name,
					spec,
					purposes: checked,
					createdAt: now,
					updatedAt: now,
				})
				.run();
		});
		// Mounted at once (outside the exclusive part: it can take long); a server that refuses leaves the share failed, with the reason in its status.
		await this.deps.helper
			.call("mount.start", { name: spec.name })
			.catch(() => {});
		return this.refresh(spec.name, true);
	}

	async update(
		name: MountName,
		patch: {
			purposes?: MountPurpose[];
			server?: string;
			export?: string;
			version?: NfsMountSpec["version"];
			readOnly?: boolean;
		},
		{ force = false }: { force?: boolean } = {},
	): Promise<NasMount> {
		type Patch = Parameters<StorageService["update"]>[1];
		const plan = (p: Patch) => {
			const row = this.row(name);
			const purposes =
				p.purposes === undefined
					? row.purposes
					: MountPurposes.parse(p.purposes);
			const spec = NfsMountSpec.parse({
				...row.spec,
				...(p.server === undefined ? {} : { server: p.server }),
				...(p.export === undefined ? {} : { export: p.export }),
				...(p.version === undefined ? {} : { version: p.version }),
				...(p.readOnly === undefined ? {} : { readOnly: p.readOnly }),
			});
			return { row, purposes, spec };
		};
		const first = plan(patch);
		// A different server, export or access changes what the mount is: only while nothing uses it.
		// (The in-use checks of other features run outside the exclusive part: they may ask the storage service themselves.)
		if (!sameSpec(first.spec, first.row.spec))
			await this.requireFree(name, "change");
		// The unit and the row change together, so no reconcile sees one without the other.
		const wasMounted = await this.exclusive(async () => {
			const { row, purposes, spec } = plan(patch);
			let remount = false;
			if (!sameSpec(spec, row.spec)) {
				const status = await this.fetchStatus(name);
				remount = status.state === "mounted";
				if (status.state !== "unmounted" && status.state !== "missing")
					await this.deps.helper.call("mount.stop", { name, force });
				await this.deps.helper.call("mount.write", { spec });
			}
			this.deps.db
				.update(nasMount)
				.set({ spec, purposes, updatedAt: this.deps.clock() })
				.where(eq(nasMount.name, name))
				.run();
			return remount;
		});
		// Mounted again outside the exclusive part: it can take long.
		if (wasMounted)
			await this.deps.helper.call("mount.start", { name }).catch(() => {});
		return this.refresh(name, true);
	}

	async remove(name: MountName): Promise<void> {
		this.row(name);
		await this.requireFree(name, "remove");
		// The unit and the row go together, so no reconcile writes the unit again in between.
		const row = await this.exclusive(async () => {
			const current = this.row(name);
			await this.deps.helper.call("mount.remove", { name });
			this.deps.db.delete(nasMount).where(eq(nasMount.name, name)).run();
			// a removed share keeps no role ("neod's share", "Home share") and no display name
			clearShareRoles(this.deps.db, name, this.deps.clock());
			return current;
		});
		this.statuses.delete(name);
		this.emit(
			this.mountOf(row, absentStatus(name, "The share was removed", "missing")),
		);
	}

	async mount(name: MountName): Promise<NasMount> {
		this.row(name);
		await this.deps.helper.call("mount.start", { name });
		return this.refresh(name, true);
	}

	/** `force` detaches a share that programs still use (lazily); what neo itself uses still blocks first. */
	async unmount(
		name: MountName,
		{ force = false }: { force?: boolean } = {},
	): Promise<NasMount> {
		this.row(name);
		await this.requireFree(name, "unmount");
		await this.deps.helper.call("mount.stop", { name, force });
		return this.refresh(name, true);
	}

	// ---- what uses a share ----

	/** Every reason the share is in use, from the checks that were registered (a check that fails counts as a reason). */
	async inUse(name: MountName): Promise<string[]> {
		const reasons: string[] = [];
		for (const check of this.users) {
			try {
				reasons.push(...(await check(name)));
			} catch (error) {
				this.deps.onError?.("a storage in-use check failed", error);
				reasons.push(
					"a check of what uses it failed, so it is treated as in use",
				);
			}
		}
		return [...new Set(reasons)];
	}

	private async requireFree(
		name: MountName,
		what: "unmount" | "remove" | "change",
	) {
		const reasons = await this.inUse(name);
		if (reasons.length > 0)
			throw new NeoError(
				"CONFLICT",
				`Cannot ${what} ${name}: ${reasons.join("; ")}`,
			);
	}

	// ---- files on a share ----

	/** The path of a folder or file below a share. Text only: it touches nothing and proves nothing about symlinks. */
	pathOf(name: MountName, rel = ""): string {
		this.row(name);
		return sharePath(this.root, name, rel);
	}

	/** Makes sure the share is there before neo reads it: a share that does not answer is UNAVAILABLE, never a hang. */
	async ensureMounted(name: MountName): Promise<void> {
		this.row(name);
		let status = await this.fetchStatus(name);
		this.remember(status);
		if (status.state === "unmounted") {
			await this.deps.helper.call("mount.start", { name }).catch(() => {});
			status = await this.fetchStatus(name);
			if (this.remember(status))
				this.emit(this.mountOf(this.row(name), status));
		}
		if (status.state !== "mounted")
			throw new NeoError(
				"UNAVAILABLE",
				status.state === "stalled" || status.state === "failed"
					? `The NAS share ${name} is not answering`
					: `The NAS share ${name} is not mounted`,
			);
	}

	/** Folders and image files of `<share>/<rel>`, for the folder pickers. */
	async browse(name: MountName, rel: string): Promise<NasEntry[]> {
		await this.ensureMounted(name);
		return browseShare(this.root, name, rel, this.fileMs);
	}

	/**
	 * True when `<share>/<rel>` holds nothing, or does not exist: every entry counts, hidden ones and symlinks too (not
	 * `browse`, which hides entries and stops at 500). A share that does not answer throws, so the caller refuses.
	 */
	async folderIsEmpty(name: MountName, rel: string): Promise<boolean> {
		await this.ensureMounted(name);
		return folderEmpty(this.root, name, rel, this.fileMs);
	}

	/** The folder `<share>/<rel>` as a real path, proven to be inside the share and not a symlink. */
	async confinedDir(name: MountName, rel: string): Promise<string> {
		await this.ensureMounted(name);
		return confine(this.root, name, rel, this.fileMs);
	}

	// ---- the test ----

	/**
	 * Mounts the export under a temporary unit, reads it, writes and deletes a probe file, asks the free space and
	 * removes the unit again, whatever happened. Nothing of it is kept.
	 */
	async test(input: StorageTestInput): Promise<StorageTestResult> {
		const wanted = StorageTestInputSchema.parse(input);
		const digits =
			this.deps.testDigits?.() ??
			String(randomInt(0, 1_000_000)).padStart(6, "0");
		const name = `neotest${digits}` as MountName;
		if (this.rows().some((r) => r.spec.name === name) || this.testing.has(name))
			throw new NeoError("CONFLICT", "A test is running, try again");
		const spec = NfsMountSpec.parse({ ...wanted, name, readOnly: false });
		const result: StorageTestResult = {
			readable: false,
			writable: false,
			ownerUid: null,
			freeBytes: null,
			message: "",
		};
		this.testing.add(name);
		const dir = join(this.root, name);
		try {
			await this.deps.helper.call("mount.write", { spec });
			try {
				await this.deps.helper.call("mount.start", { name });
			} catch (error) {
				result.message =
					error instanceof NeoError
						? error.message
						: "The share could not be mounted";
				return result;
			}
			try {
				await onShare(name, readdir(dir), this.fileMs);
				result.readable = true;
			} catch {
				result.message = "The export mounted but neod cannot read it";
				return result;
			}
			const probe = join(
				dir,
				`.neo-write-test-${randomBytes(6).toString("hex")}`,
			);
			try {
				await onShare(
					name,
					writeFile(probe, "neo", { flag: "wx" }),
					this.fileMs,
				);
				result.writable = true;
				result.ownerUid = (await onShare(name, stat(probe), this.fileMs)).uid;
			} catch {
				result.message =
					"neod can read the export but not write to it (read-only export, or the NAS user has no write access)";
			} finally {
				await onShare(name, unlink(probe), this.fileMs).catch(() => {});
			}
			const status = await this.fetchStatus(name);
			result.freeBytes = status.freeBytes;
			if (result.message === "")
				result.message = result.writable
					? "Mounted, read and written"
					: "Mounted and read";
			return result;
		} catch (error) {
			if (error instanceof NeoError) {
				result.message = error.message;
				return result;
			}
			throw error;
		} finally {
			await this.deps.helper.call("mount.stop", { name }).catch(() => {});
			await this.deps.helper
				.call("mount.remove", { name })
				.catch((error) =>
					this.deps.onError?.("the test mount could not be removed", error),
				);
			this.testing.delete(name);
		}
	}

	// ---- reconcile and health ----

	/** Writes again every unit that is missing or changed; units neo does not know are left alone and listed as foreign. */
	reconcile(force = false): Promise<void> {
		return this.exclusive(() => this.reconcileNow(force));
	}

	private async reconcileNow(force: boolean): Promise<void> {
		// With no share there is nothing to keep in step, and every call would keep the socket-activated helper from
		// ending its idle timer; the units that are not ours are looked up when somebody lists the shares.
		if (!force && this.rows().length === 0) return;
		let units: NfsMountSpec[];
		try {
			units = await this.deps.helper.call("mount.list", {});
		} catch {
			return;
		}
		// A test mount left by a neo that stopped in the middle of a share test (it is enabled and would stay for good).
		for (const unit of units) {
			if (!STALE_TEST.test(unit.name) || this.testing.has(unit.name)) continue;
			const name = unit.name as MountName;
			await this.deps.helper.call("mount.stop", { name }).catch(() => {});
			await this.deps.helper
				.call("mount.remove", { name })
				.catch((error) =>
					this.deps.onError?.("a stale test mount could not be removed", error),
				);
		}
		const visible = units.filter(
			(u) => !this.testing.has(u.name) && !STALE_TEST.test(u.name),
		);
		const rows = this.rows();
		for (const row of rows) {
			const unit = visible.find((u) => u.name === row.spec.name);
			if (unit && sameSpec(unit, row.spec)) continue;
			try {
				await this.deps.helper.call("mount.write", { spec: row.spec });
			} catch (error) {
				this.deps.onError?.("a mount unit could not be written again", error);
			}
		}
		this.foreign = visible.filter(
			(u) => !rows.some((r) => r.spec.name === u.name),
		);
	}

	/** Asks every share's status once; the listeners hear about each change. */
	async checkHealth(): Promise<void> {
		for (const row of this.rows()) {
			try {
				await this.refresh(row.spec.name);
			} catch (error) {
				this.deps.onError?.("a share could not be checked", error);
			}
		}
	}

	/** Reconciles now and then every `intervalMs`, with a health check after each. */
	start(): void {
		const tick = async () => {
			if (this.busy) return;
			this.busy = true;
			try {
				await this.reconcile();
				await this.checkHealth();
				await this.activity?.sample();
			} catch (error) {
				this.deps.onError?.("the storage check failed", error);
			} finally {
				this.busy = false;
			}
		};
		void tick();
		this.timer = setInterval(() => void tick(), this.deps.intervalMs ?? 60_000);
		this.timer.unref();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/** The servers of the shares neo has set up and the names of those whose last state was `stalled` (no helper call). */
	reachability(): { servers: string[]; stalled: string[] } {
		const rows = this.rows();
		return {
			servers: rows.map((r) => r.spec.server),
			stalled: rows
				.filter(
					(r) => this.statuses.get(r.spec.name)?.status.state === "stalled",
				)
				.map((r) => r.spec.name),
		};
	}

	/** Whether a share's last known state keeps features that depend on it from working (no helper call). */
	degraded(name: MountName): boolean {
		const state = this.statuses.get(name)?.status.state;
		return state !== undefined && isUnhealthy(state);
	}
}
