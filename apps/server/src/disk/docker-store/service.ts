import type { DockerDriver, HelperClient } from "@neo/host";
import {
	type AttentionItem,
	type DataSlot,
	DOCKER_OLD_COPY_FIRST,
	DOCKER_STORE_PROBLEMS,
	type DockerPlace,
	DockerStoreLeft,
	DockerStoreMeasured,
	DockerStoreStatus,
	type DockerStoreView,
	dataDiskPath,
	dockerStorePath,
	formatSize,
	isDataPlace,
	isLocalImageRef,
	NeoError,
	StackName,
} from "@neo/shared";
import type { Db } from "../../db/open.js";
import type { JobContext, JobService } from "../../jobs/service.js";
import type { Release } from "../../machines/guard.js";
import type { DiskRooms } from "../../machines/rooms.js";
import { messageOf } from "../../message-of.js";
import type { DataDisks, DiskNow, DiskUser } from "../data-disks/service.js";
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
/** An app that falls over does so in its first seconds. */
const STEADY_MS = 8000;
/** After what a move left could not be deleted. */
const TIDY_AGAIN_MS = 10 * 60_000;
/** A container that restarted so shortly before a move is not one the move can be judged by. */
const SHAKY_MS = 10 * 60_000;
/**
 * The first Docker that keeps a container whose layers are missing in its list (moby 52050). An older one that starts without its store
 * forgets every container, so nothing says any more which unnamed volumes belong to which app.
 */
const DOCKER_FROM = [29, 4] as const;
const COPY_THERE =
	"There is still an older copy of Docker's images there. Delete it first.";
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
	/** The room promised to work in flight, also of machines and apps. */
	rooms?: Pick<DiskRooms, "promisedAt" | "hold">;
	/** Why no work on a disk may begin now (neod is being updated), or null. */
	blocked?: () => string | null;
	clock: () => number;
	log: (line: string) => void;
	onError: (what: string, error: unknown) => void;
	/** How long the containers may take until they run again, and how often that is looked at. */
	backWaitMs?: number;
	pollMs?: number;
	/** How long after they all ran it is looked at again. */
	steadyMs?: number;
}

/** Where a move leaves the old copy. */
const copyPath = (place: DockerPlace): string =>
	place === "system"
		? `${dockerStorePath(place)}.neo-old`
		: dockerStorePath(place);

/** A folder on the file system of a place, to tell whose room it takes. */
const roomDir = (place: DockerPlace): string =>
	isDataPlace(place) ? dataDiskPath(place) : "/var/lib";

/** How long `neo disks docker` waits for an answer. */
export const SHELL_WAITS_MS = 75_000;

const HOLDING = new Set(["running", "restarting", "paused"]);
/** Not what a stop leaves: that is the end the program chose, or a signal (128 + 9 or 15). */
const endedBadly = (c: { state: string; exitCode: number | null }): boolean =>
	c.state === "dead" ||
	(c.state === "exited" && ![null, 0, 137, 143].includes(c.exitCode));

export class DockerStore implements DiskUser {
	readonly kind = "docker" as const;
	readonly notes: DockerStoreNotes;
	private last: DockerStoreStatus | null = null;
	private disk: DiskNow | null = null;
	private timer: ReturnType<typeof setInterval> | null = null;
	private busy = false;
	private tidying: Promise<void> | null = null;
	private tidyAfter = 0;
	/** The job of a move only deletes what an earlier one left: every app runs, and nothing has to wait for it. */
	private clearing = false;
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
		) {
			void this.tidy();
			return;
		}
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
			// Docker comes first, also when it did not start at the first try
			if (!this.notes.read().start) void this.tidy();
			await this.finishWaiting();
			await this.remember();
			if (asked) await this.answerShell(wanted.to, wanted.at);
		} catch (error) {
			this.deps.onError("Docker's images could not be looked at", error);
		} finally {
			this.busy = false;
		}
	}

	/**
	 * Deletes what a move left unfinished. On its own and after everything else: hundreds of gigabytes take their time, and a disk that
	 * cannot be written to never lets it go, neither of which may keep an app from running.
	 */
	tidy(): Promise<void> {
		if (this.tidying) return this.tidying;
		if (!this.notes.read().tidy || this.deps.clock() < this.tidyAfter)
			return Promise.resolve();
		this.tidying = (async () => {
			try {
				await this.deps.helper.call("docker.store.discard", {});
				this.notes.change({ tidy: false });
			} catch (error) {
				this.tidyAfter = this.deps.clock() + TIDY_AGAIN_MS;
				this.deps.log(
					`docker store: what a move left could not be deleted yet: ${messageOf(error)}`,
				);
			} finally {
				this.tidying = null;
			}
		})();
		return this.tidying;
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
	/** Where Docker's images are now, asked of the host. */
	async place(): Promise<DockerPlace> {
		return (await this.status()).place;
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
		// A disk that fails stops one app after the other before it is gone: what is seen then is not what the owner had.
		if (this.disk?.state !== "ready") return;
		const [containers, images] = await Promise.all([
			this.deps.docker.containers({ all: true, partial: true }),
			this.deps.docker.images(),
		]);
		const own = new Set(this.deps.stacks?.()?.names() ?? []);
		const before = new Set<string>(this.notes.read().seen?.stacks);
		const stacks = [
			...new Set(
				containers
					// one that ran and ended with an error was not stopped by anybody
					.filter(
						(c) =>
							HOLDING.has(c.state) ||
							(before.has(c.stack ?? c.project ?? "") && endedBadly(c)),
					)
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
		if (this.moving() && !this.clearing) return MOVING;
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

	/** `DiskUser`: the disk with Docker's store, or one a move writes to, is not taken out of use. */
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
	/** Why nothing may go to a data disk from here, or null. The way back to the system disk is never closed by this. */
	private async refusedAway(status: DockerStoreStatus): Promise<string | null> {
		if (status.place === "system" && status.copies.includes("system"))
			return DOCKER_OLD_COPY_FIRST;
		// the engine that runs, not the package: an update that waits for a restart changes nothing yet
		const { serverVersion } = await this.deps.docker.info();
		const [major = 0, minor = 0] = (serverVersion.match(/\d+/g) ?? []).map(
			Number,
		);
		if (
			major > DOCKER_FROM[0] ||
			(major === DOCKER_FROM[0] && minor >= DOCKER_FROM[1])
		)
			return null;
		return `Update Docker first: this server runs ${serverVersion || "an unknown version"}, and Docker's images can go to a data disk from ${DOCKER_FROM.join(".")} on. An older Docker that has to start without the disk forgets which data belongs to which app.`;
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
		const refused = held === null ? await this.refusedNow(status) : null;
		const away =
			held === null && refused === null ? await this.refusedAway(status) : null;
		const diskGone =
			isDataPlace(status.place) &&
			!["ready", "preparing"].includes(this.disk?.state ?? "missing");
		const seen = this.notes.read().seen;
		return {
			place: status.place,
			placeName: nameOf(status.place),
			held,
			diskGone: diskGone && !this.moving(),
			// on the system disk there is no other way to go than to a data disk
			refused: refused ?? (status.place === "system" ? away : null),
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
						(p.place === "system" ? null : away) ??
						(status.copies.includes(p.place)
							? COPY_THERE
							: bytes === null
								? null
								: this.noRoom(p.place, p, bytes)),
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
		place: DockerPlace,
		at: { free: number | null; total: number | null },
		bytes: number,
	): string | null {
		if (at.free === null || at.total === null)
			return "neod cannot tell how much room there is";
		const keep = (at.total * this.deps.reservePercent()) / 100;
		const promised = this.deps.rooms?.promisedAt(roomDir(place)) ?? 0;
		const free = at.free - keep;
		if (free - promised >= bytes) return null;
		const wait =
			free >= bytes
				? `. Another ${formatSize(promised)} there are for work that is still going on: try again when it is done`
				: "";
		return `There is not enough room: Docker's images take ${formatSize(bytes)}, and ${formatSize(Math.max(0, free - promised))} can be used${wait}`;
	}

	private otherWork(): string | null {
		const blocked = this.deps.blocked?.();
		if (blocked) return blocked;
		if (this.tidying)
			return "neod still deletes what an earlier move left. Wait until that is done.";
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
		if (isDataPlace(to)) {
			await this.deps.disks()?.ensureMounted(to);
			// that takes its time, and a job or an update of neod can have begun meanwhile
			const late = this.otherWork();
			if (late) throw new NeoError("CONFLICT", late);
		}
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
		const held: { room?: Release | undefined } = {};
		try {
			await this.runMove(ctx, held);
		} finally {
			held.room?.();
		}
	}

	private async runMove(
		ctx: JobContext<DockerStoreMoveParams>,
		held: { room?: Release | undefined },
	): Promise<void> {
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
		const no =
			(isDataPlace(to) ? await this.refusedAway(before) : null) ??
			(before.copies.includes(to) ? COPY_THERE : null);
		if (no) throw new NeoError("CONFLICT", no);
		await this.clear(ctx, to);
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
		const full = this.noRoom(to, room ?? { free: null, total: null }, bytes);
		if (full) throw new NeoError("CONFLICT", full);
		// nothing was waited for since: from here on nobody else counts on this room
		held.room = this.deps.rooms?.hold(roomDir(to), bytes);
		const other = this.otherWork();
		if (other) throw new NeoError("CONFLICT", other);
		const [containers, images] = await Promise.all([
			this.deps.docker.containers({ all: true }),
			this.deps.docker.images(),
		]);
		const ran = containers.filter((c) => HOLDING.has(c.state));
		ctx.signal.throwIfAborted();
		const note: MoveNote = {
			jobId: ctx.id,
			from,
			to,
			containers: containers.map((c) => ({
				id: c.id,
				name: c.project ? `${c.name} (${c.project})` : c.name,
				rm: c.autoRemove === true,
			})),
			running: ran.map((c) => c.id),
			shaky: ran
				.filter(
					(c) =>
						c.state === "restarting" ||
						c.health === "unhealthy" ||
						(c.restartCount > 0 &&
							c.startedAt !== null &&
							this.deps.clock() - c.startedAt < SHAKY_MS),
				)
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
						held.room?.progress?.(p.writtenBytes);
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
	 * What an earlier move left is gone before anything is stopped. When it cannot be deleted, only a move to that very disk is refused: any
	 * other goes on, and it is tried again afterwards.
	 */
	private async clear(
		ctx: JobContext<DockerStoreMoveParams>,
		to: DockerPlace,
	): Promise<void> {
		if (this.notes.read().tidy)
			ctx.progress(null, "Deleting what an earlier move left");
		this.clearing = true;
		try {
			await this.deps.helper.call(
				"docker.store.discard",
				{},
				{ signal: ctx.signal },
			);
			this.notes.change({ tidy: false });
		} catch (error) {
			ctx.signal.throwIfAborted();
			const { rests } = await this.status();
			if (rests.includes(to)) throw error;
			const disks = (await this.deps.disks()?.list())?.disks ?? [];
			const where = rests.map((place) =>
				place === "system"
					? SYSTEM
					: (disks.find((d) => d.slot === place)?.name ?? place),
			);
			this.notes.change({ tidy: true });
			ctx.log(
				`What an earlier move left${where.length > 0 ? ` on ${where.join(", ")}` : ""} could not be deleted: ${messageOf(error)}. neod tries it again later.`,
			);
		} finally {
			this.clearing = false;
		}
		ctx.signal.throwIfAborted();
	}

	/**
	 * Ends a move, however far it got, here and after a restart alike. The host says which store is in use: before the switch that is
	 * the old one, whole and untouched; after it the new one, which was compared before. When Docker does not come up on that with all it
	 * had, also not at a second try, it goes back. Nothing is deleted here: Docker comes first (`tidy`). Throws when nothing can be said yet (the helper does not answer): then it is tried again.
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
				tidy: true,
			});
			return { at, said };
		};
		if (status.place !== note.to) {
			const why = await this.up(note, log);
			return done(
				note.from,
				why
					? `Docker's images are where they were, but ${why}`
					: "Docker's images are where they were, and the apps run again",
				why !== null,
			);
		}
		// a disk that went meanwhile is the owner's to bring back or to give up: the copy on it may be the newer one
		const gone = async () =>
			isDataPlace(note.to) &&
			(await this.deps.disks()?.lookAt(note.to))?.state !== "ready";
		let why = await this.up(note, log);
		if (why !== null && !(await gone())) {
			log(`${why}: trying it once more`);
			why = await this.up(note, log);
		}
		if (why === null)
			return done(note.to, "Docker runs with the images on the other disk");
		if (await gone())
			return done(note.to, `Docker's images were moved, but ${why}`, true);
		log(`${why}: going back`);
		try {
			await helper.call("docker.store.stop", {});
			await helper.call("docker.store.switch", {
				place: note.from,
				undo: true,
			});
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
				// Docker removes it when it stops, whatever disk it was on; one of `docker compose run --rm` belongs to a project all the same
				if (c.rm) log(`${c.name} was removed by Docker when it stopped (--rm)`);
				else return `the container ${c.name} is missing`;
			}
			const lost = note.images.filter((id) => !images.has(id)).length;
			if (lost > 0) return `${lost} images are missing`;
			// Docker starts what is set to start with it, also what the owner had stopped by hand
			for (const id of note.off)
				if (HOLDING.has(containers.get(id)?.state ?? ""))
					await this.deps.docker.containerAction(id, "stop");
			return await this.startThem(note.running, note);
		} catch (error) {
			return messageOf(error);
		}
	}

	/**
	 * Starts the containers that ran before and waits until they run, at two looks some seconds apart and with no restart in between. Which
	 * of them do not, each with its reason, or null. A shaky one is started as well and not waited for.
	 */
	private async startThem(
		ids: readonly string[],
		note: Partial<Pick<MoveNote, "containers" | "shaky">> = {},
	): Promise<string | null> {
		if (ids.length === 0) return null;
		const until = this.deps.clock() + (this.deps.backWaitMs ?? 3 * 60_000);
		const wait = (ms: number) =>
			new Promise((resolve) => setTimeout(resolve, ms));
		/** How often each had restarted when all of them ran; null while one does not. */
		let ran: Map<string, number> | null = null;
		const names = new Map(note.containers?.map((c) => [c.id, c.name]));
		const shaky = new Set(note.shaky);
		/** The ones that were told to start, and what Docker said when it refused. */
		const tried = new Map<string, string | null>();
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
			for (const c of waiting) {
				if (tried.has(c.id) || c.state === "restarting") continue;
				const said = await this.deps.docker
					.containerAction(c.id, "start")
					.then(() => null, messageOf);
				tried.set(c.id, said);
				if (said !== null) this.deps.log(`${c.name}: ${said}`);
			}
			const missed = waiting.filter((c) => !shaky.has(c.id));
			const judged = now.filter((c) => ids.includes(c.id) && !shaky.has(c.id));
			const again = judged.filter(
				(c) => c.restartCount > (ran?.get(c.id) ?? c.restartCount),
			);
			if (ran && missed.length + again.length === 0) return null;
			if (this.deps.clock() >= until && missed.length + again.length > 0)
				return (missed.length > 0 ? missed : again)
					.map((c) => {
						const reason =
							tried.get(c.id) ??
							(c.state === "restarting" || c.state === "running"
								? "it stops and restarts over and over"
								: c.exitCode === null
									? `it is ${c.state}`
									: `it ended with code ${c.exitCode}`);
						return `${names.get(c.id) ?? c.name} did not start again: ${reason}`;
					})
					.join("; ");
			ran =
				missed.length === 0
					? new Map(judged.map((c) => [c.id, c.restartCount]))
					: null;
			await wait(
				ran ? (this.deps.steadyMs ?? STEADY_MS) : (this.deps.pollMs ?? 2000),
			);
		}
	}
}
