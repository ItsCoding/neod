import type { DockerDriver, HelperClient } from "@neo/host";
import {
	type AttentionItem,
	type DataSlot,
	DOCKER_STORE_PROBLEMS,
	type DockerPlace,
	DockerStoreLeft,
	DockerStoreMeasured,
	DockerStoreStatus,
	type DockerStoreView,
	dockerStorePath,
	formatSize,
	isDataPlace,
	isLocalImageRef,
	NeoError,
	StackName,
} from "@neo/shared";
import type { Db } from "../../db/open.js";
import type { JobContext, JobService } from "../../jobs/service.js";
import { messageOf } from "../../message-of.js";
import type { DataDisks, DiskNow, DiskUse } from "../data-disks/service.js";
import { unusable } from "../data-disks/service.js";
import { needsDocker } from "./hold.js";
import type { DockerStoreMoveParams } from "./move-job.js";
import { DockerStoreNotes, type MoveNote } from "./notes.js";

// Docker's images, layers and build cache on another disk of this server. The helper stops Docker, copies, compares and switches;
// this side asks what Docker had before, sees that it has it again, and settles a move that was cut off. Which store is in use
// is only ever read from the host.

/** What the owner calls the disk neod is installed on (as for the machines). */
const SYSTEM = "System disk";
const LOOK_MS = 30_000;
/** How long a disk has to be ready again before Docker is started on it (as for apps on a data disk). */
const BACK_AFTER_MS = 29_000;
const SIZE_FOR_MS = 10 * 60_000;
/** A guess for the page: reading, writing and comparing many small files. */
const BYTES_PER_SECOND = 60e6;
const MOVING =
	"Docker's images are being moved to another disk. All apps start again when that is done.";
const SETTLING =
	"A move of Docker's images was cut off, and neod is putting it right";

export interface DockerStoreStacks {
	/** The stacks of this server that were deployed. */
	names(): string[];
	makeAgain(name: string, how: "started" | "stopped"): Promise<unknown>;
}

export interface DockerStoreDeps {
	db: Db;
	helper: HelperClient;
	docker: Pick<
		DockerDriver,
		"info" | "containers" | "containerAction" | "images"
	>;
	jobs: Pick<JobService, "start" | "activeParams" | "list">;
	disks: () => Pick<DataDisks, "list" | "lookAt" | "ensureMounted"> | undefined;
	stacks?: () => DockerStoreStacks | undefined;
	/** Free room of the system disk; null when it cannot be told. */
	systemRoom: () => Promise<{ total: number; free: number } | null>;
	/** Percent of a disk neod keeps free. */
	reservePercent: () => number;
	/** Why no work on a disk may begin now (neod is being updated), or null. */
	blocked?: () => string | null;
	clock: () => number;
	log: (line: string) => void;
	onError: (what: string, error: unknown) => void;
	/** How long the containers may take until they run again, and how often that is looked at. */
	backWaitMs?: number;
	pollMs?: number;
}

/** Where a move leaves the old copy. */
const copyPath = (place: DockerPlace): string =>
	place === "system"
		? `${dockerStorePath(place)}.neo-old`
		: dockerStorePath(place);

/** How long `neo disks docker` waits for an answer. */
export const SHELL_WAITS_MS = 75_000;

const HOLDING = new Set(["running", "restarting", "paused"]);

export class DockerStore implements DiskUse {
	readonly notes: DockerStoreNotes;
	private last: DockerStoreStatus | null = null;
	private disk: DiskNow | null = null;
	private timer: ReturnType<typeof setInterval> | null = null;
	private busy = false;
	/** `useSystem` is at work. */
	private leaving = false;
	private readonly sizes = new Map<
		DockerPlace,
		{ bytes: number; at: number }
	>();
	private readonly measuring = new Set<DockerPlace>();

	constructor(private readonly deps: DockerStoreDeps) {
		this.notes = new DockerStoreNotes(deps.db, deps.clock);
	}

	// ---- what runs on its own ------------------------------------------------------------------------------------------------

	start(): void {
		void this.tick();
		this.timer ??= setInterval(() => void this.tick(), LOOK_MS);
		this.timer.unref?.();
	}
	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	/** One pass: settle a cut move, start Docker when its disk is back, finish what waits for Docker. */
	async tick(): Promise<void> {
		if (this.busy || this.moving()) return;
		const { move, again, remake, wanted, leaving, start } = this.notes.read();
		const asked = wanted?.answer === null;
		// on the system disk there is nothing to watch, and only neod moves it: the helper is asked once after a start
		if (
			!move &&
			!leaving &&
			!asked &&
			!start &&
			again.length + remake.length === 0 &&
			this.last?.place === "system"
		)
			return;
		this.busy = true;
		try {
			if (move) {
				const { said } = await this.settle(move);
				this.deps.log(`docker store: a move was cut off. ${said}`);
			}
			const { place } = await this.look();
			if (leaving) {
				if (place === "system") await this.finishLeaving(leaving);
				else this.notes.change({ leaving: null });
			}
			await this.bringBack();
			await this.finishWaiting();
			await this.remember();
			if (asked) await this.answerShell(wanted.to, wanted.at);
		} catch (error) {
			this.deps.onError("Docker's images could not be looked at", error);
		} finally {
			this.busy = false;
		}
	}

	/** `sudo neo disks docker <place>`: that command has the database and the helper, and no jobs of its own. */
	private async answerShell(to: DockerPlace, at: number): Promise<void> {
		const answer = async () => {
			// one nobody waits for any more is not begun: every app would stop out of the blue
			if (this.deps.clock() - at > SHELL_WAITS_MS)
				throw new NeoError("CONFLICT", "It was asked for too long ago");
			if (to === "system" && this.waitsForDisk() !== null) {
				const { used } = await this.leave();
				return used === "old"
					? "Docker runs on the system disk again, with the copy from before the move."
					: "Docker runs on the system disk again. neod makes the apps again from their stacks, which fetches their images.";
			}
			await this.move(to);
			return "neod moves Docker's images now. All apps start again when that is done; Activity > Jobs shows how far it is.";
		};
		const said = await answer().then(
			(text) => ({ ok: true, said: text }),
			(error) => ({ ok: false, said: messageOf(error) }),
		);
		this.notes.change({ wanted: { to, at, answer: said } });
	}

	private async status(): Promise<DockerStoreStatus> {
		return DockerStoreStatus.parse(
			await this.deps.helper.call("docker.store.status", {}),
		);
	}
	private async look(): Promise<DockerStoreStatus> {
		const status = await this.status();
		const disk = isDataPlace(status.place)
			? ((await this.deps.disks()?.lookAt(status.place)) ?? null)
			: null;
		this.last = status;
		this.disk = disk;
		return status;
	}

	/** Docker waits for its disk: when that is back for half a minute, it is started. */
	private async bringBack(): Promise<void> {
		const { last, disk } = this;
		const { start } = this.notes.read();
		if (!last) return;
		if (last.running) {
			if (start) this.notes.change({ start: false });
			return;
		}
		if (!start && (last.place === "system" || last.inPlace)) return;
		if (
			last.place !== "system" &&
			(disk?.state !== "ready" ||
				disk.readyAt === null ||
				this.deps.clock() - disk.readyAt < BACK_AFTER_MS)
		)
			return;
		await this.deps.helper.call("docker.store.start", {});
		this.notes.change({ start: false });
		this.deps.log("docker store: Docker was started again");
		await this.look();
	}

	private async finishWaiting(): Promise<void> {
		if (!this.last?.running) return;
		const { again } = this.notes.read();
		if (again.length > 0) {
			await this.startThem(again);
			this.notes.change({ again: [] });
		}
		const stacks = this.deps.stacks?.();
		for (const next of this.notes.read().remake) {
			const known = stacks?.names().includes(next.name) ?? false;
			if (known)
				try {
					await stacks?.makeAgain(
						next.name,
						next.start ? "started" : "stopped",
					);
				} catch (error) {
					// something else works on it: at the next pass
					if (error instanceof NeoError && error.code === "CONFLICT") continue;
					this.deps.onError(`the stack ${next.name} was not made again`, error);
				}
			this.notes.change({
				remake: this.notes.read().remake.filter((r) => r.name !== next.name),
			});
		}
	}

	/** What Docker has, kept for the day its disk is gone and it cannot be asked. */
	private async remember(): Promise<void> {
		if (!this.last?.running || this.last.place === "system") return;
		const [containers, images] = await Promise.all([
			this.deps.docker.containers({ all: true, partial: true }),
			this.deps.docker.images(),
		]);
		const own = new Set(this.deps.stacks?.()?.names() ?? []);
		const stacks = [
			...new Set(
				containers
					.filter((c) => HOLDING.has(c.state))
					.map((c) => c.stack ?? c.project ?? "")
					.filter((name) => own.has(name)),
			),
		].sort();
		const seen = {
			stacks: stacks.map((name) => StackName.parse(name)),
			builtHere: [
				...new Set(images.flatMap((i) => i.repoTags.filter(isLocalImageRef))),
			]
				.sort()
				.slice(0, 200),
			byHand: containers
				.filter((c) => !own.has(c.stack ?? c.project ?? ""))
				.map((c) => c.name)
				.sort()
				.slice(0, 200),
		};
		if (JSON.stringify(this.notes.read().seen) !== JSON.stringify(seen))
			this.notes.change({ seen });
	}

	// ---- what others ask -----------------------------------------------------------------------------------------------------

	private moving(): string | null {
		return this.deps.jobs.activeParams("docker.images-move")[0]?.id ?? null;
	}

	/** What an update or a restart of neod would cut off now, or null. */
	work(): string | null {
		const { move, leaving } = this.notes.read();
		return this.leaving || leaving || move || this.moving()
			? "Docker's images are being moved to another disk"
			: null;
	}

	/** Why nothing of neod may use Docker now, or null. As of the last look: it is asked before every call. */
	held(): string | null {
		if (this.moving()) return MOVING;
		const { move, leaving } = this.notes.read();
		if (move) return SETTLING;
		if (leaving) return "Docker is being started on the system disk again";
		return this.waitsForDisk();
	}
	private waitsForDisk(): string | null {
		const { last, disk } = this;
		if (!last || !isDataPlace(last.place) || last.running || last.inPlace)
			return null;
		const why = disk
			? disk.state === "ready"
				? `The disk ${disk.name} has just come back`
				: unusable(disk.name, last.place, disk.state)
			: `There is no data disk at ${last.place}`;
		return `${why}. Docker's images are on it, so Docker does not run`;
	}

	/** `DiskUse`: the disk with Docker's store, or one a move writes to, is not taken out of use. */
	async usedBy(slot: DataSlot): Promise<string[]> {
		const move = this.notes.read().move;
		if (move && (move.from === slot || move.to === slot))
			return ["a move of Docker's images"];
		return this.keptOn(slot);
	}
	async keptOn(slot: DataSlot): Promise<string[]> {
		// asked of the host, not of the last look: a wrong "no" would stop every app
		return (await this.status()).place === slot ? ["Docker's images"] : [];
	}

	attention(): AttentionItem[] {
		if (this.last && !this.last.running && this.notes.read().start)
			return [
				{
					id: "docker-store-stopped",
					level: "error",
					title: "Docker does not run",
					detail:
						"It did not start after a move of its images. neod tries again every half minute. On the server, systemctl status docker containerd says why.",
					href: "/disk/drives",
				},
			];
		const reason = this.waitsForDisk();
		if (reason === null || this.disk?.state === "ready") return [];
		return [
			{
				id: "docker-store-away",
				level: "error",
				title: "Docker does not run: the disk with its images is away",
				detail: `${reason}. Connect the disk, or use the system disk again.`,
				href: "/disk/drives",
			},
		];
	}

	/** The folders of Docker's images, for who owns what on a disk: the one in use by its place on the disk, and old copies. */
	folders(): string[] {
		return [
			dockerStorePath("system"),
			...(this.last && isDataPlace(this.last.place)
				? [dockerStorePath(this.last.place)]
				: []),
			...(this.last?.copies ?? []).map(copyPath),
		];
	}

	// ---- the page ------------------------------------------------------------------------------------------------------------

	private size(place: DockerPlace): number | null {
		const known = this.sizes.get(place);
		if (!known || this.deps.clock() - known.at > SIZE_FOR_MS)
			void this.measure(place).catch(() => {});
		return known?.bytes ?? null;
	}
	/** Reads every folder of the store: minutes for a big one. */
	private async measure(place: DockerPlace): Promise<number> {
		if (this.measuring.has(place) || this.held() === MOVING)
			return this.sizes.get(place)?.bytes ?? 0;
		this.measuring.add(place);
		try {
			const { bytes } = DockerStoreMeasured.parse(
				await this.deps.helper.call("docker.store.measure", { place }),
			);
			this.sizes.set(place, { bytes, at: this.deps.clock() });
			return bytes;
		} finally {
			this.measuring.delete(place);
		}
	}

	private async refusedNow(status: DockerStoreStatus): Promise<string | null> {
		if (status.problem) return DOCKER_STORE_PROBLEMS[status.problem];
		if (!status.running)
			return this.waitsForDisk() ?? "Docker does not run now";
		const info = await this.deps.docker.info();
		if (info.storageDriver !== "overlayfs")
			return `Docker keeps its images in its older store (${info.storageDriver}). neod moves only the newer one, containerd's.`;
		return null;
	}

	async view(): Promise<DockerStoreView> {
		const status = await this.look();
		const list = (await this.deps.disks()?.list())?.disks ?? [];
		const nameOf = (place: DockerPlace) =>
			place === "system"
				? SYSTEM
				: (list.find((d) => d.slot === place)?.name ?? place);
		const bytes =
			status.running || status.inPlace ? this.size(status.place) : null;
		const system = await this.deps.systemRoom();
		const all = [
			{
				place: "system" as DockerPlace,
				encrypted: false,
				free: system?.free ?? null,
				total: system?.total ?? null,
				away: null as string | null,
			},
			...list
				.filter((d) => d.state !== "preparing" && d.state !== "not-finished")
				.map((d) => ({
					place: d.slot as DockerPlace,
					encrypted: d.encrypted,
					free: d.freeBytes,
					total: d.totalBytes,
					away: d.state === "ready" ? null : unusable(d.name, d.slot, d.state),
				})),
		];
		const held = this.held();
		const diskGone =
			isDataPlace(status.place) &&
			!["ready", "preparing"].includes(this.disk?.state ?? "missing");
		const seen = this.notes.read().seen;
		return {
			place: status.place,
			placeName: nameOf(status.place),
			held,
			diskGone: diskGone && !this.moving(),
			refused: held === null ? await this.refusedNow(status) : null,
			bytes,
			seconds: bytes === null ? null : Math.ceil(bytes / BYTES_PER_SECOND),
			places: all
				.filter((p) => p.place !== status.place)
				.map((p) => ({
					place: p.place,
					name: nameOf(p.place),
					encrypted: p.encrypted,
					freeBytes: p.free,
					refused:
						p.away ??
						(status.copies.includes(p.place)
							? "There is still an older copy of Docker's images there. Delete it first."
							: bytes === null
								? null
								: this.noRoom(p, bytes)),
				})),
			copies: status.copies.map((place) => ({
				place,
				name: nameOf(place),
				path: copyPath(place),
				bytes: this.size(place),
			})),
			loss: diskGone
				? {
						oldCopy: status.oldFits,
						builtHere: seen?.builtHere ?? [],
						byHand: seen?.byHand ?? [],
					}
				: null,
			jobId: this.moving(),
		};
	}

	private noRoom(
		at: { free: number | null; total: number | null },
		bytes: number,
	): string | null {
		if (at.free === null || at.total === null)
			return "neod cannot tell how much room there is";
		const keep = (at.total * this.deps.reservePercent()) / 100;
		return at.free - keep >= bytes
			? null
			: `There is not enough room: Docker's images take ${formatSize(bytes)}, and ${formatSize(Math.max(0, at.free - keep))} can be used`;
	}

	private otherWork(): string | null {
		const blocked = this.deps.blocked?.();
		if (blocked) return blocked;
		const job = this.deps.jobs
			.list({ active: true })
			.find((j) => needsDocker(j.kind) || j.kind === "disk.attach");
		return job
			? `Another job works with Docker or a disk now (${job.target ?? job.kind}). Wait until it is done.`
			: null;
	}

	/** The move as a job. What can be refused is refused here, while every app still runs. */
	async move(to: DockerPlace): Promise<{ jobId: string }> {
		const view = await this.view();
		const target = view.places.find((p) => p.place === to);
		const refused =
			view.held ??
			view.refused ??
			(to === view.place
				? "Docker's images are on that disk already"
				: target
					? target.refused
					: "There is no data disk there") ??
			this.otherWork();
		if (refused) throw new NeoError("CONFLICT", refused);
		if (isDataPlace(to)) await this.deps.disks()?.ensureMounted(to);
		const params: DockerStoreMoveParams = {
			from: view.place,
			to,
			toName: target?.name ?? to,
			fromName: view.placeName,
		};
		const job = await this.deps.jobs.start("docker.images-move", params);
		return { jobId: job.id };
	}

	async removeCopy(place: DockerPlace): Promise<void> {
		if (this.moving() || this.notes.read().move)
			throw new NeoError("CONFLICT", MOVING);
		await this.deps.helper.call("docker.store.remove", { place });
		this.sizes.delete(place);
		await this.look();
	}

	/** Back to the system disk while the disk with the store is gone. */
	async useSystem(): Promise<{ used: "old" | "empty"; stacks: number }> {
		if (this.busy || this.moving() || this.notes.read().move)
			throw new NeoError("CONFLICT", "neod is at work on Docker's images");
		this.busy = true;
		try {
			return await this.leave();
		} finally {
			this.busy = false;
		}
	}
	private async leave(): Promise<{ used: "old" | "empty"; stacks: number }> {
		this.leaving = true;
		try {
			const { oldFits } = await this.status();
			const { seen } = this.notes.read();
			const names = this.deps.stacks?.()?.names() ?? [];
			// an empty store: every stack is made again, and only the ones that ran are started
			const plan = {
				old: oldFits,
				remake: names.map((name) => ({
					name: StackName.parse(name),
					start: seen?.stacks.includes(StackName.parse(name)) ?? false,
				})),
			};
			this.notes.change({ leaving: plan });
			let used: "old" | "empty";
			try {
				({ used } = DockerStoreLeft.parse(
					await this.deps.helper.call("docker.store.leave", {}),
				));
			} catch (error) {
				if ((await this.status()).place !== "system")
					this.notes.change({ leaving: null });
				throw error;
			}
			return await this.finishLeaving({ ...plan, old: used === "old" });
		} finally {
			this.leaving = false;
		}
	}
	private async finishLeaving(plan: {
		old: boolean;
		remake: { name: StackName; start: boolean }[];
	}): Promise<{ used: "old" | "empty"; stacks: number }> {
		const remake = plan.old ? [] : plan.remake;
		this.sizes.clear();
		await this.deps.helper.call("docker.store.start", {});
		this.notes.change({ remake, leaving: null, seen: null });
		await this.look();
		await this.finishWaiting();
		return { used: plan.old ? "old" : "empty", stacks: remake.length };
	}

	// ---- the move ------------------------------------------------------------------------------------------------------------

	async run(ctx: JobContext<DockerStoreMoveParams>): Promise<void> {
		const { from, to, toName, fromName } = ctx.params;
		const { helper } = this.deps;
		let current = 0;
		const step = (index: number) => {
			if (index > current) ctx.step(current, "done");
			current = index;
			ctx.step(index, "running");
		};
		ctx.step(0, "running");
		ctx.progress(null, "Looking how big Docker's images are");
		const before = await this.status();
		if (before.place !== from)
			throw new NeoError("CONFLICT", "Docker's images are somewhere else now");
		const { bytes } = DockerStoreMeasured.parse(
			await helper.call("docker.store.measure", { place: from }),
		);
		const room = isDataPlace(to)
			? await this.deps
					.disks()
					?.list()
					.then((l) => l.disks.find((d) => d.slot === to))
					.then((d) => ({
						free: d?.freeBytes ?? null,
						total: d?.totalBytes ?? null,
					}))
			: await this.deps.systemRoom();
		const full = this.noRoom(room ?? { free: null, total: null }, bytes);
		if (full) throw new NeoError("CONFLICT", full);
		const other = this.otherWork();
		if (other) throw new NeoError("CONFLICT", other);
		const [containers, images] = await Promise.all([
			this.deps.docker.containers({ all: true }),
			this.deps.docker.images(),
		]);
		ctx.signal.throwIfAborted();
		const note: MoveNote = {
			jobId: ctx.id,
			from,
			to,
			containers: containers.map((c) => ({
				id: c.id,
				name: c.name,
				stack: c.project !== null,
			})),
			// one that restarts over and over was not up before either
			running: containers
				.filter((c) => c.state === "running" || c.state === "paused")
				.map((c) => c.id),
			off: containers.filter((c) => !HOLDING.has(c.state)).map((c) => c.id),
			images: images.map((i) => i.id),
			since: this.deps.clock(),
		};
		this.notes.change({ move: note });
		try {
			ctx.progress(null, "Stopping Docker and every app");
			await helper.call("docker.store.stop", {});
			ctx.signal.throwIfAborted();
			step(1);
			await helper.call(
				"docker.store.copy",
				{ place: to },
				{
					signal: ctx.signal,
					onProgress: (p) => {
						if (p.step === "compare") {
							if (current < 2) step(2);
							ctx.progress(null, "Comparing the copy with the original");
							return;
						}
						ctx.progress(
							bytes > 0 ? Math.min(99, (p.writtenBytes / bytes) * 100) : null,
							`Copied ${formatSize(p.writtenBytes)} of ${formatSize(bytes)}`,
						);
					},
				},
			);
			ctx.signal.throwIfAborted();
			if (current < 2) step(2);
			step(3);
			ctx.uncancellable?.("Docker is being switched to the other disk");
			ctx.progress(null, `Switching to ${toName}`);
			await helper.call("docker.store.switch", { place: to });
			step(4);
			ctx.progress(null, "Starting Docker and the apps");
		} catch (error) {
			const { at, said } = await this.settle(note, ctx.log);
			if (at !== to) throw new Error(`${messageOf(error)}. ${said}`);
		}
		if (this.notes.read().move) {
			const { at, said } = await this.settle(note, ctx.log);
			if (at !== to) throw new Error(said);
		}
		this.sizes.clear();
		this.sizes.set(to, { bytes, at: this.deps.clock() });
		await this.look().catch(() => {});
		ctx.log(`The old copy stays on ${fromName} until you delete it.`);
	}

	/**
	 * Ends a move, however far it got, here and after a restart alike. The host says which store is in use: before the switch that is
	 * the old one, whole and untouched; after it the new one, which was compared before. When Docker does not come up on that with all it
	 * had, it goes back. Throws when nothing can be said yet (the helper does not answer): then it is tried again.
	 */
	async settle(
		note: MoveNote,
		log: (line: string) => void = this.deps.log,
	): Promise<{ at: DockerPlace; said: string }> {
		const { helper } = this.deps;
		const status = await this.status();
		const done = (at: DockerPlace, said: string, failed = false) => {
			// whatever is wrong with an app, what ran is started again once Docker runs; and Docker itself, should it be down
			this.notes.change({
				move: null,
				again: failed ? note.running : [],
				start: failed,
			});
			return { at, said };
		};
		if (status.place !== note.to) {
			await helper.call("docker.store.discard", {});
			const why = await this.up(note, log);
			return done(
				note.from,
				why
					? `Docker's images are where they were, but ${why}`
					: "Docker's images are where they were, and the apps run again",
				why !== null,
			);
		}
		await helper.call("docker.store.discard", {});
		const why = await this.up(note, log);
		if (why === null)
			return done(note.to, "Docker runs with the images on the other disk");
		// a disk that went meanwhile is the owner's to bring back or to give up: the copy on it may be the newer one
		const disk = isDataPlace(note.to)
			? await this.deps.disks()?.lookAt(note.to)
			: null;
		if (isDataPlace(note.to) && disk?.state !== "ready")
			return done(note.to, `Docker's images were moved, but ${why}`, true);
		log(`${why}: going back`);
		try {
			await helper.call("docker.store.stop", {});
			await helper.call("docker.store.switch", { place: note.from });
		} catch (error) {
			await helper.call("docker.store.start", {}).catch(() => {});
			return done(
				note.to,
				`${why}, and neod could not go back: ${messageOf(error)}`,
				true,
			);
		}
		const still = await this.up(note, log);
		return done(
			note.from,
			`After the switch ${why}. Docker is back on its old place${still ? `, but ${still}` : " and the apps run again"}`,
			still !== null,
		);
	}

	/** Starts Docker and sees that it has what it had; why not, or null. */
	private async up(
		note: MoveNote,
		log: (line: string) => void,
	): Promise<string | null> {
		try {
			await this.deps.helper.call("docker.store.start", {});
			const containers = new Map(
				(await this.deps.docker.containers({ all: true })).map((c) => [
					c.id,
					c,
				]),
			);
			const images = new Set(
				(await this.deps.docker.images()).map((i) => i.id),
			);
			for (const c of note.containers) {
				if (containers.has(c.id)) continue;
				// one started with --rm goes when it is stopped, whatever disk it was on
				if (!c.stack && note.running.includes(c.id))
					log(`${c.name} was removed by Docker when it stopped (--rm)`);
				else return `the container ${c.name} is missing`;
			}
			const lost = note.images.filter((id) => !images.has(id)).length;
			if (lost > 0) return `${lost} images are missing`;
			// Docker starts what is set to start with it, also what the owner had stopped by hand
			for (const id of note.off)
				if (HOLDING.has(containers.get(id)?.state ?? ""))
					await this.deps.docker.containerAction(id, "stop");
			return await this.startThem(note.running);
		} catch (error) {
			return messageOf(error);
		}
	}

	/** Starts the containers that ran before and waits for them; the one that does not run, or null. */
	private async startThem(ids: readonly string[]): Promise<string | null> {
		const until = this.deps.clock() + (this.deps.backWaitMs ?? 3 * 60_000);
		const tried = new Set<string>();
		for (;;) {
			const now = await this.deps.docker.containers({ all: true });
			const waiting = now.filter(
				(c) =>
					ids.includes(c.id) &&
					c.state !== "running" &&
					c.state !== "paused" &&
					// it did its work and ended well
					!(tried.has(c.id) && c.state === "exited" && c.exitCode === 0),
			);
			if (waiting.length === 0) return null;
			for (const c of waiting) {
				if (tried.has(c.id) || c.state === "restarting") continue;
				tried.add(c.id);
				await this.deps.docker
					.containerAction(c.id, "start")
					.catch((error) => this.deps.log(`${c.name}: ${messageOf(error)}`));
			}
			if (this.deps.clock() >= until)
				return `${waiting.map((c) => c.name).join(", ")} did not start again`;
			await new Promise((resolve) =>
				setTimeout(resolve, this.deps.pollMs ?? 2000),
			);
		}
	}
}
