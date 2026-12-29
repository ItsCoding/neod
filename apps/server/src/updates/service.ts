import { randomBytes } from "node:crypto";
import {
	chmod,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
} from "node:fs/promises";
import { join } from "node:path";
import type { HelperClient } from "@neo/host";
import {
	type AttentionItem,
	candidateVerdict,
	channelTakes,
	dbCopyName,
	NEO_UPDATE,
	NeoError,
	type NeoRunLog,
	NeoRunStatusFile,
	NeoUpdateCheck,
	type NeoUpdateKeyInfo,
	type NeoUpdateRun,
	type NeoUpdateState,
	type ReleaseVersion,
	type UpdateChannel,
} from "@neo/shared";
import { desc, eq, inArray } from "drizzle-orm";
import { writeAudit } from "../auth/audit.js";
import { mergeRollbackNotes } from "../backups/notes.js";
import type { Db } from "../db/open.js";
import { neoUpdate, setting } from "../db/schema.js";
import { redact } from "../jobs/redact.js";
import { neoUpdateAttention } from "./attention.js";
import type { ReleaseFeed } from "./feed.js";
import { releaseCheckMessage, verifyRelease } from "./release-check.js";
import {
	listReleases,
	type ReleaseFolders,
	type RunningRelease,
} from "./releases.js";
import type { ReleaseKey } from "./signature.js";
import type { UpdateUploadStore } from "./upload.js";

const LOG_TAIL_BYTES = 256 * 1024;
const LOG_LINES = 400;
const LOG_LINE_CHARS = 2000;
const HISTORY = 20;
const ACTIVE = ["preparing", "running"] as const;

export interface NeoUpdateServiceDeps {
	db: Db;
	clock: () => number;
	helper: HelperClient;
	uploads: UpdateUploadStore;
	running: RunningRelease;
	/** `/opt/neo/releases` and `/opt/neo/current`. */
	folders: ReleaseFolders;
	/** neo-owned copies of the database (`/var/lib/neo/backups`, 0700). */
	backupsDir: string;
	/** `/var/lib/neo-update`: root writes `status.json` and `install.log`, neo only reads them. */
	rootDir: string;
	/** Only a real host with the helper can update itself. */
	enabled: boolean;
	/** The release feed (GitHub, or the mock's in-process one). Without it Check now has nothing to ask. */
	feed?: ReleaseFeed;
	/** The keys this host trusts, for the early look and for the page ("Signed with neod's release key"). */
	keys?: () => Promise<ReleaseKey[]>;
	keyInfo?: () => Promise<NeoUpdateKeyInfo[]>;
	/** root's `highest.json`. */
	highest?: () => Promise<string | null>;
	/** Whether an auto-update run of a stack or an app is going: no update starts meanwhile. */
	autoUpdateBusy?: () => Promise<boolean> | boolean;
	/** A reason no update of neod may start now (a hardware check runs on this box), or null. Rolling back is always allowed. */
	startBlocked?: () => string | null;
	/** Why neod must not be restarted now (work a restart would cut off), or null: no update and no rollback starts. */
	restartBlocked?: () => string | null;
	/**
	 * Going back puts the database copy of that name in place (null: there is none): why that is refused now, or null. An older neod
	 * that does not know what lies on the data disks would start apps on old data.
	 */
	leftBehind?: (dbCopy: string | null) => Promise<string | null>;
	/** Whether this server has a data disk: an update that was undone then says what to be careful with. */
	hasDataDisks?: () => boolean;
	onError?: (what: string, error: unknown) => void;
}

/** What the page and Home say after an update that changed the database was undone, on a server with data disks. */
export const CAREFUL =
	"Until neod is up to date again, do not deploy, update or change apps with something on a data disk: the neod that runs now may not know where all their data lies. What runs now goes on.";

/** `check` was asked again within a minute. The router makes it TOO_MANY_REQUESTS. */
export class CheckTooSoon extends Error {
	constructor(readonly retryInSeconds: number) {
		super(`Checked a moment ago: try again in ${retryInSeconds} seconds`);
		this.name = "CheckTooSoon";
	}
}

const CHECK_EVERY_MS = 60_000;
const FIRST_CHECK_MS = 10 * 60_000;
const NEXT_CHECK_MS = 12 * 3_600_000;
const NEXT_CHECK_JITTER_MS = 30 * 60_000;
const KEY_CHANNEL = "neoUpdate.channel";
const KEY_AUTO = "neoUpdate.autoCheck";
const KEY_CHECK = "neoUpdate.check";

export interface Who {
	actor: string | undefined;
	ip: string | undefined;
}

const toRun = (row: typeof neoUpdate.$inferSelect): NeoUpdateRun => ({
	id: row.id,
	kind: row.kind,
	fromVersion: row.fromVersion,
	toVersion: row.toVersion,
	state: row.state,
	dbCopy: row.dbCopy,
	fromMigrations: row.fromMigrations,
	toMigrations: row.toMigrations,
	message: row.message,
	startedAt: row.startedAt,
	finishedAt: row.finishedAt,
	source: row.source ?? "upload",
	channel: row.channel ?? null,
	signedBy: row.signedBy ?? null,
	reason: row.reason ?? null,
});

// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
// colour codes of the installer's output
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * neo's self-update, the neo side (docs/superpowers/specs/updates-neo-as-built.md): the owner's go (checked by the router),
 * the copy of the database, the two helper calls, and then following the installer unit by the `status.json` it keeps. A
 * run that neo's own restart interrupts is finished by the neo that starts afterwards (`reconcile`).
 */
export class NeoUpdateService {
	private readonly d: NeoUpdateServiceDeps;
	/** Runs this process is working on in the background. */
	private readonly inflight = new Map<string, Promise<void>>();
	private timer: ReturnType<typeof setInterval> | undefined;
	private checkTimer: ReturnType<typeof setTimeout> | undefined;
	private lastManual = Number.NEGATIVE_INFINITY;
	/** Looks at the feed that still run, how many were asked for, and which one stored last. */
	private readonly looking = new Set<Promise<void>>();
	private looks = 0;
	private stored = 0;

	constructor(deps: NeoUpdateServiceDeps) {
		this.d = deps;
	}

	get enabled(): boolean {
		return this.d.enabled;
	}

	/** The upload slot (its chunk route and the router's begin/finish go through it). */
	get uploadStore(): UpdateUploadStore {
		return this.d.uploads;
	}

	private requireEnabled(): void {
		if (!this.d.enabled)
			throw new NeoError(
				"UNAVAILABLE",
				"neod cannot update itself on this host",
			);
	}

	private audit(who: Who | null, action: string, target: string): void {
		writeAudit(this.d.db, this.d.clock(), {
			actor: who?.actor,
			action,
			target,
			ip: who?.ip,
		});
	}

	private rowById(id: string) {
		return this.d.db.select().from(neoUpdate).where(eq(neoUpdate.id, id)).get();
	}

	private activeRow() {
		return this.d.db
			.select()
			.from(neoUpdate)
			.where(inArray(neoUpdate.state, [...ACTIVE]))
			.orderBy(desc(neoUpdate.startedAt))
			.get();
	}

	private finish(
		id: string,
		state: "succeeded" | "failed" | "rolled-back",
		message: string | null,
		who: Who | null = null,
		extra: { reason?: string | null; signedBy?: string | null } = {},
	): void {
		this.d.db
			.update(neoUpdate)
			.set({
				state,
				message,
				finishedAt: this.d.clock(),
				...(extra.reason !== undefined ? { reason: extra.reason } : {}),
				...(extra.signedBy ? { signedBy: extra.signedBy } : {}),
			})
			.where(eq(neoUpdate.id, id))
			.run();
		const row = this.rowById(id);
		if (row)
			this.audit(
				who,
				`neo.${row.kind} ${state}`,
				`${row.fromVersion} -> ${row.toVersion}`,
			);
	}

	/** Starts following a run that is still going after a restart, and sweeps the upload slot every hour. */
	start(): void {
		mergeRollbackNotes(this.d.db, this.d.backupsDir, (what, error) =>
			this.d.onError?.(what, error),
		);
		void this.reconcile().catch((e) =>
			this.d.onError?.("update reconcile failed", e),
		);
		void this.d.uploads
			.sweep()
			.catch((e) => this.d.onError?.("update upload sweep failed", e));
		this.timer = setInterval(() => {
			void this.reconcile().catch((e) =>
				this.d.onError?.("update reconcile failed", e),
			);
		}, 10_000);
		this.timer.unref();
		// The feed: 10 minutes after the start, then every 12 hours give or take half an hour; only while "check automatically" is on.
		if (this.d.feed) this.scheduleCheck(FIRST_CHECK_MS);
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		if (this.checkTimer) clearTimeout(this.checkTimer);
		this.checkTimer = undefined;
	}

	private scheduleCheck(delay: number): void {
		this.checkTimer = setTimeout(() => {
			void this.scheduledCheck();
		}, delay);
		this.checkTimer.unref();
	}

	/** One round of the scheduler: a look at the feed when the switch is on, then the next round. Tests call it directly. */
	async scheduledCheck(): Promise<void> {
		try {
			if (this.autoCheck()) await this.runCheck();
		} catch (error) {
			this.d.onError?.("update check failed", error);
		}
		this.scheduleCheck(
			NEXT_CHECK_MS + (Math.random() * 2 - 1) * NEXT_CHECK_JITTER_MS,
		);
	}

	// ---- the feed: settings and the last look ----

	private setting(key: string): unknown {
		return this.d.db.select().from(setting).where(eq(setting.key, key)).get()
			?.value;
	}

	private store(key: string, value: unknown): void {
		this.d.db
			.insert(setting)
			.values({ key, value, updatedAt: this.d.clock() })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: this.d.clock() },
			})
			.run();
	}

	channel(): UpdateChannel {
		const value = this.setting(KEY_CHANNEL);
		return value === "beta" || value === "nightly" ? value : "release";
	}

	autoCheck(): boolean {
		return this.setting(KEY_AUTO) !== false;
	}

	private lastCheck(): NeoUpdateCheck | null {
		const parsed = NeoUpdateCheck.safeParse(this.setting(KEY_CHECK));
		if (!parsed.success) return null;
		// no look of this process is loading: what a stored row still waits for will not come
		if (this.looking.size === 0)
			for (const row of parsed.data.candidate?.skipped?.releases ?? [])
				if (row.state === "loading") row.state = "unchecked";
		return parsed.data;
	}

	/**
	 * One look at the feed, stored. It answers as soon as the offer is there; the notes of the releases the update skips are
	 * stored when they are loaded. A look never writes over what a later one stored, nor what it found on a channel that was
	 * left since.
	 */
	private runCheck(): Promise<NeoUpdateCheck | null> {
		const feed = this.d.feed;
		if (!feed) return Promise.resolve(this.lastCheck());
		const asked = ++this.looks;
		return new Promise((resolve, reject) => {
			let answered = false;
			const answer = (result: NeoUpdateCheck) => {
				if (asked >= this.stored && result.channel === this.channel()) {
					this.stored = asked;
					this.store(KEY_CHECK, result);
				}
				answered = true;
				resolve(result);
			};
			const done: Promise<void> = feed
				.check(answer)
				.then(answer)
				.catch((error) => {
					if (answered) this.d.onError?.("update check failed", error);
					else reject(error);
				})
				.finally(() => this.looking.delete(done));
			this.looking.add(done);
		});
	}

	/** "Check now": at most once a minute. */
	async check(): Promise<NeoUpdateCheck | null> {
		const wait = this.lastManual + CHECK_EVERY_MS - this.d.clock();
		if (wait > 0) throw new CheckTooSoon(Math.ceil(wait / 1000));
		this.lastManual = this.d.clock();
		return this.runCheck();
	}

	setAutoCheck(autoCheck: boolean, who: Who): void {
		this.store(KEY_AUTO, autoCheck);
		this.audit(who, `neo.update autocheck ${autoCheck ? "on" : "off"}`, "feed");
	}

	/** The owner's channel; the feed is looked at again at once because what it offers depends on it. */
	async setChannel(channel: UpdateChannel, who: Who): Promise<void> {
		this.store(KEY_CHANNEL, channel);
		this.audit(who, `neo.update channel ${channel}`, "feed");
		try {
			await this.runCheck();
		} catch (error) {
			this.d.onError?.("update check failed", error);
		}
	}

	// ---- reading ----

	private async readStatus(): Promise<NeoRunStatusFile | null> {
		try {
			const text = await readFile(join(this.d.rootDir, "status.json"), "utf8");
			if (text.length > 8192) return null;
			const parsed = NeoRunStatusFile.safeParse(JSON.parse(text));
			return parsed.success ? parsed.data : null;
		} catch {
			return null;
		}
	}

	/** Brings a run that was in flight when neo (re)started to its end, as far as the status file tells. */
	async reconcile(): Promise<void> {
		const row = this.activeRow();
		if (!row) return;
		const now = this.d.clock();
		if (row.state === "preparing") {
			if (this.inflight.has(row.id)) return;
			this.finish(
				row.id,
				"failed",
				"neod restarted before the installer was started; nothing was changed",
			);
			return;
		}
		const status = await this.readStatus();
		if (status && status.runId === row.runId) {
			const extra = {
				reason: status.reason ?? null,
				signedBy: status.keyId ?? null,
			};
			if (status.state === "succeeded") {
				const reached = this.d.running.version === row.toVersion;
				if (reached) this.finish(row.id, "succeeded", null, null, extra);
				else
					this.finish(
						row.id,
						"failed",
						`The installer finished, but neod still runs ${this.d.running.version}`,
						null,
						extra,
					);
				return;
			}
			if (status.state === "rolled-back") {
				// The new release did not stay up and the old one came back by itself: the page says what happened.
				this.finish(
					row.id,
					"rolled-back",
					status.message ?? "The update was undone",
					null,
					extra,
				);
				return;
			}
			if (status.state === "failed") {
				this.finish(
					row.id,
					"failed",
					status.message ??
						`The installer failed (exit code ${status.exitCode ?? "unknown"})`,
					null,
					extra,
				);
				return;
			}
		}
		if (now - row.startedAt > NEO_UPDATE.RUN_TIMEOUT_MS)
			this.finish(
				row.id,
				"failed",
				"The installer reported no result within 20 minutes; look at its log",
			);
	}

	async state(): Promise<NeoUpdateState> {
		await this.reconcile();
		const running = this.d.running;
		const last = this.d.db
			.select()
			.from(neoUpdate)
			.orderBy(desc(neoUpdate.startedAt))
			.limit(1)
			.get();
		const active = this.activeRow();
		const releases = this.d.enabled ? await listReleases(this.d.folders) : [];
		const upload = this.d.uploads.inProgress();
		const pending = this.d.uploads.pending();
		return {
			runningVersion: running.version,
			runningMigrations: running.migrations,
			releases,
			rollback: this.d.enabled ? await this.rollbackShown(releases) : null,
			...(this.careful() ? { careful: CAREFUL } : {}),
			pending: pending?.summary ?? null,
			upload,
			active: active ? toRun(active) : null,
			last: last ? toRun(last) : null,
			available: this.d.enabled,
			feed: {
				channel: this.channel(),
				autoCheck: this.autoCheck(),
				check: this.lastCheck(),
				keys: (await this.d.keyInfo?.().catch(() => [])) ?? [],
			},
		};
	}

	/** The last look at the feed (Home's attention items read it without asking GitHub). */
	lastLook(): NeoUpdateCheck | null {
		return this.lastCheck();
	}

	/** Home's items: a new release, a refused one, a failed or undone run. Read from what is stored. */
	attention(): AttentionItem[] {
		if (!this.d.enabled) return [];
		return neoUpdateAttention({
			check: this.lastCheck(),
			last: this.lastRun(),
			now: this.d.clock(),
			active: this.activeRow() !== undefined,
			careful: this.careful() ? CAREFUL : null,
		});
	}

	/** The most recent run, for the attention items. */
	lastRun(): NeoUpdateRun | null {
		const row = this.d.db
			.select()
			.from(neoUpdate)
			.orderBy(desc(neoUpdate.startedAt))
			.limit(1)
			.get();
		return row ? toRun(row) : null;
	}

	history(): NeoUpdateRun[] {
		return this.d.db
			.select()
			.from(neoUpdate)
			.orderBy(desc(neoUpdate.startedAt))
			.limit(HISTORY)
			.all()
			.map(toRun);
	}

	/** The last lines of the installer's log, for the run that is the newest one (the file holds one run). */
	async log(id: string): Promise<NeoRunLog> {
		const row = this.rowById(id);
		if (!row) throw new NeoError("NOT_FOUND", "No such run");
		const newest = this.d.db
			.select()
			.from(neoUpdate)
			.orderBy(desc(neoUpdate.startedAt))
			.limit(1)
			.get();
		if (newest?.id !== row.id) return { lines: [], truncated: false };
		const status = await this.readStatus();
		if (!status || status.runId !== row.runId)
			return { lines: [], truncated: false };
		let text: string;
		try {
			const file = join(this.d.rootDir, "install.log");
			const info = await stat(file);
			const handle = await open(file, "r");
			try {
				const size = info.size;
				const from = Math.max(0, size - LOG_TAIL_BYTES);
				const buffer = Buffer.alloc(size - from);
				await handle.read(buffer, 0, buffer.length, from);
				text = buffer.toString("utf8");
				if (from > 0) text = text.slice(text.indexOf("\n") + 1);
			} finally {
				await handle.close();
			}
		} catch {
			return { lines: [], truncated: false };
		}
		const all = redact(text.replace(ANSI, "")).replace(/\r/g, "\n").split("\n");
		if (all.at(-1) === "") all.pop();
		return {
			lines: all
				.slice(-LOG_LINES)
				.map((l) => l.replace(CONTROL, " ").trimEnd().slice(0, LOG_LINE_CHARS)),
			truncated: all.length > LOG_LINES,
		};
	}

	// ---- rollback target ----

	private async rollbackTarget(
		releases: NeoUpdateState["releases"],
	): Promise<NeoUpdateState["rollback"]> {
		const running = this.d.running;
		const others = releases.filter((r) => r.version !== running.version);
		// The release the last successful update replaced. After a rollback there is nothing to go back to (the release
		// that was rolled back from is newer, not previous); a host with no history offers the release activated just
		// before the running one, when there is one.
		const lastRun = this.d.db
			.select()
			.from(neoUpdate)
			.where(eq(neoUpdate.toVersion, running.version))
			.orderBy(desc(neoUpdate.startedAt))
			.all()
			.find((r) => r.state === "succeeded");
		let target: NeoUpdateState["releases"][number] | undefined;
		if (lastRun?.kind === "rollback") return null;
		if (lastRun) target = others.find((r) => r.version === lastRun.fromVersion);
		else {
			const own = releases.find((r) => r.version === running.version);
			target = others.find((r) =>
				own ? r.activatedAt < own.activatedAt : true,
			);
		}
		if (!target) return null;
		const migrations = target.migrations ?? 0;
		const copy = dbCopyName(target.version);
		const copyExists = await stat(join(this.d.backupsDir, copy)).then(
			(s) => s.isFile(),
			() => false,
		);
		return {
			version: target.version,
			migrations,
			needsDatabaseCopy:
				target.migrations === null || migrations < running.migrations,
			dbCopy: copyExists ? copy : null,
		};
	}

	private async rollbackShown(
		releases: NeoUpdateState["releases"],
	): Promise<NeoUpdateState["rollback"]> {
		const target = await this.rollbackTarget(releases);
		// without the database copy nothing is forgotten; the owner may still ask for it, and is answered then
		if (!target?.needsDatabaseCopy) return target;
		const refused = await this.leftBehind(target.dbCopy);
		return refused ? { ...target, refused: refused.slice(0, 4000) } : target;
	}

	private async leftBehind(dbCopy: string | null): Promise<string | null> {
		return (
			(await this.d.leftBehind?.(dbCopy).catch((error) => {
				this.d.onError?.("the data disks could not be looked at", error);
				return "neod cannot tell now what lies on the data disks, and an older neod may not know it. Try again when Docker, the machines and the disks answer";
			})) ?? null
		);
	}

	/** The last update was undone by itself, and the release that is gone had changed the database. */
	private careful(): boolean {
		const last = this.lastRun();
		return (
			last?.kind === "update" &&
			last.state === "rolled-back" &&
			last.toMigrations > last.fromMigrations &&
			this.d.hasDataDisks?.() === true
		);
	}

	// ---- apply ----

	/** neod does not update itself while something else holds the box (a hardware check): it would restart the check's server and stop its follower. */
	private refuseWhileBlocked(): void {
		const blocked = this.d.startBlocked?.();
		if (blocked) throw new NeoError("CONFLICT", blocked);
		this.refuseWhileRestartCuts();
	}

	/** An update and a rollback both end in a restart of neod. */
	private refuseWhileRestartCuts(): void {
		const blocked = this.d.restartBlocked?.();
		if (blocked) throw new NeoError("CONFLICT", blocked);
	}

	/** Whether an update or a rollback of neod is under way. */
	underWay(): boolean {
		return this.activeRow() !== undefined;
	}

	/** The owner's go for the pending release. Returns at once; the work goes on in the background. */
	async apply(confirm: string, who: Who): Promise<NeoUpdateRun> {
		this.requireEnabled();
		if (this.activeRow())
			throw new NeoError("CONFLICT", "An update is already running");
		this.refuseWhileBlocked();
		const pending = this.d.uploads.pending();
		if (!pending)
			throw new NeoError("CONFLICT", "There is no uploaded release to apply");
		const { summary } = pending;
		if (confirm.trim() !== summary.version)
			throw new NeoError(
				"INVALID",
				"Type the version that will be installed to confirm",
			);
		const id = randomBytes(8).toString("hex");
		const now = this.d.clock();
		this.d.db
			.insert(neoUpdate)
			.values({
				id,
				kind: "update",
				fromVersion: this.d.running.version,
				toVersion: summary.version,
				state: "preparing",
				fromMigrations: this.d.running.migrations,
				toMigrations: summary.migrations,
				actor: who.actor ?? "owner",
				startedAt: now,
				source: summary.source,
				channel: summary.channel,
				signedBy: summary.keyId,
			})
			.run();
		this.audit(
			who,
			"neo.update start",
			`${this.d.running.version} -> ${summary.version}`,
		);
		this.track(id, "neod update failed before the installer started", who, () =>
			this.runApply(id, pending.uploadId, summary.sha256, who),
		);
		return toRun(this.rowById(id) as typeof neoUpdate.$inferSelect);
	}

	/**
	 * "Update now": the build the last check offered, on the owner's click (panel session only; the router checks). Steps on the
	 * run: download (the file is kept for "Try again" once it is whole), check against the manifest and the keys, a copy of the
	 * database, the helper's check as root, the installer. A build whose download does not match its manifest is thrown away.
	 */
	async update(version: string, who: Who): Promise<NeoUpdateRun> {
		this.requireEnabled();
		if (this.activeRow())
			throw new NeoError("CONFLICT", "An update is already running");
		if (await this.d.autoUpdateBusy?.())
			throw new NeoError(
				"CONFLICT",
				"An automatic update of a stack or an app is running: try again when it is done",
			);
		this.refuseWhileBlocked();
		const feed = this.d.feed;
		if (!feed) throw new NeoError("UNAVAILABLE", "There is no update feed");
		// Only a check that worked counts: a failed one still carries the last good candidate (and the panel hides it).
		const check = this.lastCheck();
		const offered = check?.ok ? check.candidate : undefined;
		if (!offered || offered.version !== version)
			throw new NeoError(
				"CONFLICT",
				"That build is not the one the last check offered: check again",
			);
		// The stored manifest again, with today's keys and today's version rules: the host may have changed since the check.
		const keys = (await this.d.keys?.()) ?? [];
		let manifest: ReturnType<typeof verifyRelease>["manifest"];
		let keyId: string;
		try {
			const verified = verifyRelease(
				Buffer.from(offered.manifest, "utf8"),
				offered.signature,
				keys,
			);
			manifest = verified.manifest;
			keyId = verified.key.id;
		} catch (error) {
			const message = releaseCheckMessage(error);
			if (message !== null) throw new NeoError("INVALID", message);
			throw error;
		}
		if (manifest.version !== version)
			throw new NeoError("INVALID", "The manifest is for another version");
		// The channel the host follows today, not the one of the check: a switch since then must not install the old offer.
		if (
			check?.channel !== this.channel() ||
			!channelTakes(this.channel(), manifest.channel)
		)
			throw new NeoError(
				"CONFLICT",
				"This build is not on the channel this host follows: check again",
			);
		const verdict = candidateVerdict({
			running: this.d.running.version,
			runningMigrations: this.d.running.migrations,
			highest: (await this.d.highest?.()) ?? null,
			candidate: manifest.version,
			minFrom: manifest.minFrom,
			migrations: manifest.migrations,
		});
		if (verdict !== "ok")
			throw new NeoError(
				"CONFLICT",
				"This build can no longer be installed over the release that is running: check again",
			);
		// The slot: a download of this build that is already whole ("Try again") is used as it is; anything else must be free.
		const waiting = this.d.uploads.pending();
		let downloadId: string | null = null;
		if (waiting) {
			if (
				waiting.summary.source !== "feed" ||
				waiting.summary.version !== version
			)
				throw new NeoError(
					"CONFLICT",
					"A release is already uploaded and waits for you: apply it or discard it first",
				);
		} else {
			const begun = await this.d.uploads.begin(
				{ fileName: manifest.file, sizeBytes: manifest.size },
				"feed",
			);
			downloadId = begun.uploadId;
		}
		const id = randomBytes(8).toString("hex");
		// asked again with nothing awaited before the row, which is what work of the other side looks for
		try {
			this.refuseWhileRestartCuts();
		} catch (error) {
			// the place taken for the download above is given back, or the next try would find it taken
			if (downloadId !== null)
				await this.d.uploads.abandon(downloadId).catch(() => undefined);
			throw error;
		}
		this.d.db
			.insert(neoUpdate)
			.values({
				id,
				kind: "update",
				fromVersion: this.d.running.version,
				toVersion: version,
				state: "preparing",
				fromMigrations: this.d.running.migrations,
				toMigrations: manifest.migrations,
				actor: who.actor ?? "owner",
				startedAt: this.d.clock(),
				source: "feed",
				channel: manifest.channel,
				signedBy: keyId,
			})
			.run();
		this.audit(
			who,
			"neo.update start",
			`${this.d.running.version} -> ${version} (${manifest.channel})`,
		);
		this.track(
			id,
			"neod update failed before the installer started",
			who,
			async () => {
				if (downloadId !== null) {
					try {
						await this.download(feed, downloadId, offered);
					} catch (error) {
						await this.d.uploads.abandon(downloadId).catch(() => undefined);
						throw error;
					}
				}
				const pending = this.d.uploads.pending();
				if (!pending) throw new NeoError("INTERNAL", "The download vanished");
				await this.runApply(id, pending.uploadId, pending.summary.sha256, who);
			},
		);
		return toRun(this.rowById(id) as typeof neoUpdate.$inferSelect);
	}

	/** Fetches the tarball of `offered` into its upload slot, checks it against the manifest and makes it the pending build. */
	private async download(
		feed: ReleaseFeed,
		uploadId: string,
		offered: NonNullable<NeoUpdateCheck["candidate"]>,
	): Promise<void> {
		const part = this.d.uploads.partFile(uploadId);
		const got = await feed.download(
			{ version: offered.version, size: offered.size },
			part,
			(bytes) => this.d.uploads.markReceived(uploadId, bytes),
		);
		this.d.uploads.markReceived(uploadId, got.bytes);
		if (got.bytes !== offered.size)
			throw new NeoError(
				"INVALID",
				"The download does not have the size its manifest says",
			);
		// the signature check, the hash against the manifest and a look at every header are in finishFeed
		await this.d.uploads.finishFeed(
			uploadId,
			offered.manifest,
			offered.signature,
		);
	}

	/**
	 * Runs the steps before the installer in the background. A failure ends the run as `failed` with a plain message; a
	 * failure of even that (the database is closing) is only logged.
	 */
	private track(
		id: string,
		what: string,
		who: Who,
		work: () => Promise<void>,
	): void {
		const done = work()
			.catch((error) => {
				this.d.onError?.(what, error);
				try {
					this.finish(id, "failed", publicMessage(error), who);
				} catch (second) {
					this.d.onError?.("a failed update could not be recorded", second);
				}
			})
			.finally(() => this.inflight.delete(id));
		this.inflight.set(id, done);
	}

	/** Resolves when the background steps of every run and look are over (tests, and a clean shutdown). */
	async settled(): Promise<void> {
		await Promise.all([...this.inflight.values(), ...this.looking]);
	}

	private async runApply(
		id: string,
		uploadId: string,
		_sha256: string,
		who: Who,
	): Promise<void> {
		const copy = await this.backupDatabase(
			"pre-update",
			this.d.running.version,
		);
		this.d.db
			.update(neoUpdate)
			.set({ dbCopy: copy })
			.where(eq(neoUpdate.id, id))
			.run();
		await this.d.helper.call("neo.update.stage", {});
		const { runId } = await this.d.helper.call("neo.update.apply", {});
		// The installer is going: neo's copy of the upload is no longer needed (a failure before this point keeps it, so
		// the owner can press Apply again without sending the file twice).
		await this.d.uploads.consume(uploadId);
		this.d.db
			.update(neoUpdate)
			.set({ state: "running", runId })
			.where(eq(neoUpdate.id, id))
			.run();
		this.audit(who, "neo.update installer started", runId);
	}

	// ---- rollback ----

	async rollback(
		confirm: string,
		restoreDatabase: boolean,
		who: Who,
	): Promise<NeoUpdateRun> {
		this.requireEnabled();
		if (this.activeRow())
			throw new NeoError("CONFLICT", "An update is already running");
		this.refuseWhileRestartCuts();
		const releases = await listReleases(this.d.folders);
		const target = await this.rollbackTarget(releases);
		if (!target)
			throw new NeoError(
				"CONFLICT",
				"There is no earlier release to go back to",
			);
		if (confirm.trim() !== target.version)
			throw new NeoError(
				"INVALID",
				"Type the version that will be restored to confirm",
			);
		if (target.needsDatabaseCopy && !restoreDatabase)
			throw new NeoError(
				"CONFLICT",
				`${target.version} has ${target.migrations} database migrations and the running release has ${this.d.running.migrations}: it cannot read this database. Roll back together with the database copy, or not at all`,
			);
		if (restoreDatabase && !target.dbCopy)
			throw new NeoError(
				"NOT_FOUND",
				"There is no database copy for that release",
			);
		if (restoreDatabase) {
			const left = await this.leftBehind(target.dbCopy);
			if (left) throw new NeoError("CONFLICT", left);
			if (this.activeRow())
				throw new NeoError("CONFLICT", "An update is already running");
		}
		const id = randomBytes(8).toString("hex");
		this.refuseWhileRestartCuts();
		this.d.db
			.insert(neoUpdate)
			.values({
				id,
				kind: "rollback",
				fromVersion: this.d.running.version,
				toVersion: target.version,
				state: "preparing",
				dbCopy: restoreDatabase ? target.dbCopy : null,
				fromMigrations: this.d.running.migrations,
				toMigrations: target.migrations,
				actor: who.actor ?? "owner",
				startedAt: this.d.clock(),
			})
			.run();
		this.audit(
			who,
			`neo.rollback start${restoreDatabase ? " with database copy" : ""}`,
			`${this.d.running.version} -> ${target.version}`,
		);
		this.track(id, "neod rollback failed before it started", who, async () => {
			// The data written since the update is about to be replaced by the copy: keep it too.
			if (restoreDatabase) {
				await this.backupDatabase("pre-rollback", this.d.running.version);
				// that took its time: something may have been moved to a disk meanwhile
				const left = await this.leftBehind(target.dbCopy);
				if (left) throw new NeoError("CONFLICT", left);
			}
			const { runId } = await this.d.helper.call("neo.update.rollback", {
				release: target.version as ReleaseVersion,
				restoreDatabase,
			});
			this.d.db
				.update(neoUpdate)
				.set({ state: "running", runId })
				.where(eq(neoUpdate.id, id))
				.run();
		});
		return toRun(this.rowById(id) as typeof neoUpdate.$inferSelect);
	}

	/** Throws away an uploaded release the owner does not want to apply. */
	async discard(who: Who): Promise<void> {
		await this.d.uploads.discard();
		this.audit(who, "neo.update discard", "uploaded release");
	}

	// ---- the copy of the database ----

	/**
	 * SQLite's online backup of the live database to `<backups>/<prefix>-<version>.db` (0600): consistent while neo writes,
	 * made under a temporary name and renamed when complete. Only the newest `KEEP_DB_COPIES` copies of each prefix stay.
	 */
	async backupDatabase(
		prefix: "pre-update" | "pre-rollback",
		version: string,
	): Promise<string> {
		await mkdir(this.d.backupsDir, { recursive: true, mode: 0o700 });
		const name = `${prefix}-${version}.db`;
		const partial = join(this.d.backupsDir, `.${name}.partial`);
		await rm(partial, { force: true });
		try {
			await this.d.db.$client.backup(partial);
			await chmod(partial, 0o600);
			await rename(partial, join(this.d.backupsDir, name));
		} catch (error) {
			await rm(partial, { force: true });
			throw error;
		}
		await this.pruneCopies(prefix, name);
		return name;
	}

	private async pruneCopies(prefix: string, keep: string): Promise<void> {
		const names = (
			await readdir(this.d.backupsDir).catch(() => [] as string[])
		).filter((n) => n.startsWith(`${prefix}-`) && n.endsWith(".db"));
		const dated: { name: string; at: number }[] = [];
		for (const name of names) {
			if (name === keep) continue;
			const info = await stat(join(this.d.backupsDir, name)).catch(() => null);
			if (info?.isFile()) dated.push({ name, at: info.mtimeMs });
		}
		// The copy just made always stays; of the others the newest ones fill the remaining places.
		dated.sort((a, b) => b.at - a.at);
		for (const old of dated.slice(NEO_UPDATE.KEEP_DB_COPIES - 1))
			await rm(join(this.d.backupsDir, old.name), { force: true });
	}
}

/** What the owner is told when a step before the installer failed: a NeoError's text, nothing else. */
function publicMessage(error: unknown): string {
	if (error instanceof NeoError) return error.message.slice(0, 480);
	return "The update could not be started; see neod's log";
}
