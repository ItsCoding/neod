import type {
	BoxedDocker,
	ContainerRecord,
	DockerDriver,
	ImageRecord,
} from "@neo/host";
import { type BoxId, type ImageInfo, isLocalImageRef } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { imageUpdate } from "../db/schema.js";
import { type Retrying, retrying } from "../retrying.js";
import type { Registries } from "./registries.js";
import {
	parseImageName,
	type RegistryOptions,
	remoteDigest,
} from "./registry.js";

const SIX_HOURS = 6 * 3_600_000;
const HOUR = 3_600_000;
const MANUAL_MIN_MS = 60_000;
const FIRST_DELAY_MS = 60_000;
/** The first pause before a timed check that failed is made again. */
const RETRY_MS = 5 * 60_000;

type Update = NonNullable<ImageInfo["update"]>;

/** Where an image is used: this server, or another computer. Each has its own stored check: what one holds says nothing
 * about the other's apps. */
type Place = BoxId | null;

interface Found {
	local: string | null;
	available: boolean;
	error: string | null;
}

/** An app of neod on another computer: its containers carry its id and run under its name there. */
export interface BoxApp {
	id: string;
	name: string;
	box: BoxId;
}

/** The key of a stored check. An image reference has no space, so another computer's cannot be taken for one of here. */
const keyOf = (ref: string, box: Place): string =>
	box === null ? ref : `${box} ${ref}`;

/** Jobs whose end can change what the host has of an image: a pull, a stack deploy (compose pulls), an auto-update run. */
const REFRESH_KINDS: ReadonlySet<string> = new Set([
	"image.pull",
	"image.update",
	"stack.deploy",
	"autoupdate.run",
]);

/** What `ImageUpdates` needs of the job service: to be told when a job reaches a final state. */
export interface SettledSource {
	onSettled(
		listener: (view: { kind: string; state: string }, params: unknown) => void,
	): () => void;
}

/** `local/hello` is `local/hello:latest`, as Docker reads it. */
function withTag(ref: string): string {
	return ref.indexOf(":", ref.lastIndexOf("/") + 1) === -1
		? `${ref}:latest`
		: ref;
}

/**
 * A local image has no registry: the tag points to what the last build made, and an update is a running container that was
 * made from an older image. `remote` is the image id of the tag, `local` the id a running container has (the first that
 * differs, else the same).
 */
function localFound(
	ref: string,
	images: ImageRecord[],
	containers: ContainerRecord[],
) {
	const tag = withTag(ref);
	const image = images.find((i) => i.repoTags.includes(tag));
	if (!image) {
		return {
			remote: null,
			local: null,
			available: false,
			error: "this host has no image with this tag" as string | null,
		};
	}
	const running = containers.filter(
		(c) => c.state === "running" && withTag(c.image) === tag,
	);
	const older = running.find((c) => c.imageId !== image.id);
	return {
		remote: image.id as string | null,
		local: ((older ?? running[0])?.imageId ?? image.id) as string | null,
		available: older !== undefined,
		error: null as string | null,
	};
}

/**
 * The update of a local `:latest` tag from lists the caller already holds: no Docker call and no write (the list page asks
 * on every refresh). A `b<N>` tag is a fixed build and has no "newer build" meaning, so it is not asked.
 */
export function localUpdateOf(
	ref: string,
	images: ImageRecord[],
	containers: ContainerRecord[],
	checkedAt: number,
): Update {
	const { remote, available, error } = localFound(ref, images, containers);
	return { checkedAt, available, remoteDigest: remote, error };
}

/** `registry/repo` of an image or digest reference, so `busybox`, `docker.io/library/busybox` and `busybox:1.37` agree. */
export function repoKey(ref: string): string {
	const name = parseImageName(ref.split("@")[0] ?? ref);
	return `${name.registry}/${name.repo}`;
}

/**
 * The update check: for the images stacks use, ask the registry which digest the tag points to now and compare it
 * with the digests this host has of that repository. Every 6 hours, and on request; one request per reference per hour
 * (a manual check may repeat after a minute). Nothing is ever updated by it.
 */
export class ImageUpdates {
	private timer: ReturnType<typeof setInterval> | null = null;
	private first: ReturnType<typeof setTimeout> | null = null;
	private running: Promise<void> | null = null;
	/** The retries of a timed check that failed as a whole. */
	private again: Retrying | null = null;
	private unwatch: (() => void) | null = null;
	/** Refreshes after a job that are still asking the registry. */
	private readonly refreshing = new Set<Promise<void>>();

	constructor(
		private readonly o: {
			db: Db;
			docker: DockerDriver;
			/** The Docker of the other computers, asked only for the apps of `boxApps`: those are checked too. */
			boxes?: Pick<BoxedDocker, "on">;
			/** The apps neod has on other computers. Without one, no other computer is asked anything. */
			boxApps?: () => BoxApp[];
			registries: Registries;
			clock: () => number;
			net?: Pick<RegistryOptions, "testRegistry" | "isSafe">;
			/** Replaces the registry call (a seam for tests). */
			remote?: typeof remoteDigest;
			/** References to check besides the ones containers run: the base images of the image projects. */
			extraRefs?: () => string[] | Promise<string[]>;
			onError?: (error: unknown) => void;
		},
	) {}

	start(): void {
		if (this.timer) return;
		const again = retrying(
			() => this.checkAll(),
			RETRY_MS,
			undefined,
			(error) => this.o.onError?.(error),
		);
		this.again = again;
		// Nobody waits for a timed check, so what stops one (Docker does not answer) is told here: a rejection that left it would end
		// neod. One that failed as a whole is made again after some minutes.
		const check = () =>
			void this.checkAll().catch((error) => {
				this.o.onError?.(error);
				again.schedule(error);
			});
		this.timer = setInterval(check, SIX_HOURS);
		this.timer.unref?.();
		this.first = setTimeout(check, FIRST_DELAY_MS);
		this.first.unref?.();
	}

	stop(): void {
		this.unwatch?.();
		this.unwatch = null;
		this.again?.stop();
		if (this.timer) clearInterval(this.timer);
		if (this.first) clearTimeout(this.first);
		this.timer = null;
		this.first = null;
	}

	/**
	 * Keeps the stored checks true: when a pull, a stack deploy or an auto-update run ends, the references it may have changed
	 * are checked again (not held back by the hourly gate), so Maintenance does not offer an update the host already has.
	 */
	watchJobs(jobs: SettledSource): void {
		this.unwatch?.();
		this.unwatch = jobs.onSettled((view, params) => {
			if (!REFRESH_KINDS.has(view.kind)) return;
			const ref = (params as { ref?: unknown } | null)?.ref;
			const task: Promise<void> = this.refreshAfter(
				typeof ref === "string" ? ref : null,
			)
				.catch((error) => this.o.onError?.(error))
				.finally(() => this.refreshing.delete(task));
			this.refreshing.add(task);
		});
	}

	/** Resolves when the refreshes started by ended jobs are done (a page that reads the checks waits for them). */
	async idle(): Promise<void> {
		while (this.refreshing.size > 0) await Promise.all([...this.refreshing]);
	}

	/**
	 * The references to look at again: the one a pull named, else every one whose stored check is something the owner sees
	 * (an update, or a failed check). A reference that was never checked has nothing stale.
	 */
	private async refreshAfter(ref: string | null): Promise<void> {
		const targets = await this.targets();
		// a pull of `jellyfin/jellyfin` is the stored `jellyfin/jellyfin:latest`
		const named =
			ref === null ? null : this.status(ref) === null ? withTag(ref) : ref;
		const wanted: [string, Place[]][] =
			named === null
				? [...targets].map(([r, places]) => [
						r,
						places.filter((box) => {
							const known = this.status(r, box);
							return (
								known !== null && (known.available || known.error !== null)
							);
						}),
					])
				: [
						[
							named,
							[null, ...(targets.get(named) ?? []).filter((b) => b !== null)],
						],
					];
		for (const [r, places] of wanted) {
			const known = places.filter((box) => this.status(r, box) !== null);
			if (known.length === 0) continue;
			try {
				await this.checkIn(r, known);
			} catch (error) {
				this.o.onError?.(error);
			}
		}
	}

	/**
	 * What the last check found for `ref` as it is used on this server, or on `box` (null: never checked). Each computer is
	 * judged by its own images alone.
	 */
	status(ref: string, box: Place = null): Update | null {
		const row = this.o.db
			.select()
			.from(imageUpdate)
			.where(eq(imageUpdate.ref, keyOf(ref, box)))
			.get();
		return row
			? {
					checkedAt: row.checkedAt,
					available: row.available,
					remoteDigest: row.remoteDigest,
					error: row.error,
				}
			: null;
	}

	/**
	 * The references stacks run: the image of every container that belongs to a compose project, and the base images of the
	 * image projects (`extraRefs`), without digest pins.
	 */
	async usedRefs(): Promise<string[]> {
		const containers = await this.o.docker.containers({ all: true });
		return [
			...new Set([
				...containers
					.filter((c) => c.project !== null && !c.image.includes("@"))
					.map((c) => c.image),
				...((await this.o.extraRefs?.()) ?? []).filter((r) => !r.includes("@")),
			]),
		].sort();
	}

	/** What the check asks about, and for whom: `usedRefs` here, and the images of the apps on other computers. */
	private async targets(): Promise<Map<string, Place[]>> {
		const out = new Map<string, Place[]>(
			(await this.usedRefs()).map((ref) => [ref, [null]]),
		);
		for (const box of new Set((this.o.boxApps?.() ?? []).map((a) => a.box))) {
			let containers: ContainerRecord[];
			try {
				containers = await this.appContainers(box);
			} catch {
				// a computer that does not answer keeps what was last found about its apps
				continue;
			}
			for (const { image } of containers) {
				// a local image is built here; the other computer has no newer one to offer
				if (image.includes("@") || isLocalImageRef(image)) continue;
				const places = out.get(image) ?? [];
				if (!places.includes(box)) places.push(box);
				out.set(image, places);
			}
		}
		return new Map([...out].sort(([a], [b]) => (a < b ? -1 : 1)));
	}

	/** The containers of neod's apps on `box`: nothing else that runs there is this check's business. */
	private async appContainers(box: BoxId): Promise<ContainerRecord[]> {
		const apps = (this.o.boxApps?.() ?? []).filter((a) => a.box === box);
		const docker = this.o.boxes?.on(box);
		if (!docker || apps.length === 0) return [];
		return (await docker.containers({ all: true })).filter((c) =>
			apps.some(
				(a) => a.id === c.labels["dev.neo.stack"] && a.name === c.project,
			),
		);
	}

	/** This server: an update is there when it has the repository and none of its images of it has the registry's digest. */
	private async foundHere(ref: string, remote: string): Promise<Found> {
		const key = repoKey(ref);
		const digests = (await this.o.docker.images())
			.flatMap((i) => i.repoDigests)
			.filter((d) => repoKey(d) === key)
			.map((d) => d.split("@")[1] ?? "");
		if (digests.length === 0)
			return {
				local: null,
				available: false,
				error: "this host has no digest of the image",
			};
		return {
			local: digests[0] ?? null,
			available: !digests.includes(remote),
			error: null,
		};
	}

	/**
	 * Another computer: what counts is the image its app runs (without one, the image that has the tag). Another tag of the
	 * repository or an older copy says nothing.
	 */
	private async foundOn(
		box: BoxId,
		ref: string,
		remote: string,
	): Promise<Found> {
		const [containers, images] = await Promise.all([
			this.appContainers(box),
			this.o.boxes?.on(box).images() ?? [],
		]);
		const running = new Set(
			containers.filter((c) => c.image === ref).map((c) => c.imageId),
		);
		const run = images.filter((i) => running.has(i.id));
		const judged =
			run.length > 0
				? run
				: images.filter((i) => i.repoTags.includes(withTag(ref)));
		const key = repoKey(ref);
		const held = judged
			.map((i) =>
				i.repoDigests
					.filter((d) => repoKey(d) === key)
					.map((d) => d.split("@")[1] ?? ""),
			)
			.filter((digests) => digests.length > 0);
		if (held.length === 0)
			return {
				local: null,
				available: false,
				error: "that computer has no digest of the image",
			};
		const behind = held.find((digests) => !digests.includes(remote));
		return {
			local: (behind ?? held[0])?.[0] ?? null,
			available: behind !== undefined,
			error: null,
		};
	}

	/** One check at a time; a call while one runs waits for it. */
	checkAll(opts: { manual?: boolean } = {}): Promise<void> {
		if (this.running) return this.running;
		this.running = this.run(opts).finally(() => {
			this.running = null;
		});
		return this.running;
	}

	private async run(opts: { manual?: boolean }): Promise<void> {
		const minAge = opts.manual ? MANUAL_MIN_MS : HOUR;
		for (const [ref, places] of await this.targets()) {
			const fresh = places.every((box) => {
				const known = this.status(ref, box);
				return known !== null && this.o.clock() - known.checkedAt < minAge;
			});
			if (fresh) continue;
			try {
				await this.checkIn(ref, places);
			} catch (error) {
				this.o.onError?.(error);
			}
		}
	}

	/**
	 * A local image has no registry: the tag points to what the last build made, and an update is a running container that
	 * was made from an older image. `remoteDigest` is the image id of the tag, `localDigest` the id a running container has
	 * (the first that differs, else the same).
	 */
	private async checkLocal(ref: string): Promise<Update> {
		let remote: string | null = null;
		let local: string | null = null;
		let error: string | null = null;
		let available = false;
		try {
			({ remote, local, available, error } = localFound(
				ref,
				await this.o.docker.images(),
				await this.o.docker.containers(),
			));
		} catch (cause) {
			error =
				cause instanceof Error
					? cause.message.slice(0, 200)
					: "the check failed";
		}
		return this.store(ref, { remote, local, available, error });
	}

	private store(
		key: string,
		found: {
			remote: string | null;
			local: string | null;
			available: boolean;
			error: string | null;
		},
	): Update {
		const now = this.o.clock();
		const { remote, local, available, error } = found;
		this.o.db
			.insert(imageUpdate)
			.values({
				ref: key,
				checkedAt: now,
				localDigest: local,
				remoteDigest: remote,
				available,
				error,
			})
			.onConflictDoUpdate({
				target: imageUpdate.ref,
				set: {
					checkedAt: now,
					localDigest: local,
					remoteDigest: remote,
					available,
					error,
				},
			})
			.run();
		return { checkedAt: now, available, remoteDigest: remote, error };
	}

	/**
	 * Asks the registry about one reference and stores the outcome (also a failure, so the page can say why). A `local/`
	 * reference never leaves the host (see `checkLocal`). The answer is about this server.
	 */
	async check(ref: string): Promise<Update> {
		if (isLocalImageRef(ref)) return this.checkLocal(ref);
		return (await this.checkIn(ref, [null]))[0] as Update;
	}

	/** One question to the registry, and the outcome stored for each computer in `places`, by its own images. */
	private async checkIn(ref: string, places: Place[]): Promise<Update[]> {
		if (isLocalImageRef(ref)) return [await this.checkLocal(ref)];
		const credential = this.o.registries.credentialFor(ref);
		let remote: string | null = null;
		let failed: string | null = null;
		const why = (cause: unknown) =>
			cause instanceof Error ? cause.message.slice(0, 200) : "the check failed";
		try {
			remote = await (this.o.remote ?? remoteDigest)(
				ref,
				credential
					? { username: credential.username, password: credential.password }
					: undefined,
				{ allowLan: credential?.allowLan ?? false, ...this.o.net },
			);
		} catch (cause) {
			failed = why(cause);
		}
		const out: Update[] = [];
		for (const box of places) {
			let found: Found = { local: null, available: false, error: failed };
			if (remote !== null)
				try {
					found =
						box === null
							? await this.foundHere(ref, remote)
							: await this.foundOn(box, ref, remote);
				} catch (cause) {
					found = { local: null, available: false, error: why(cause) };
				}
			out.push(this.store(keyOf(ref, box), { remote, ...found }));
		}
		return out;
	}
}
