import type {
	BoxedDocker,
	ContainerRecord,
	DockerDriver,
	ImageRecord,
} from "@neo/host";
import { type ImageInfo, isLocalImageRef } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { imageUpdate } from "../db/schema.js";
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

type Update = NonNullable<ImageInfo["update"]>;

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
	private unwatch: (() => void) | null = null;
	/** Refreshes after a job that are still asking the registry. */
	private readonly refreshing = new Set<Promise<void>>();

	constructor(
		private readonly o: {
			db: Db;
			docker: DockerDriver;
			/** The Docker of the other computers: their apps are checked too. */
			boxes?: Pick<BoxedDocker, "remote">;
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
		this.timer = setInterval(() => void this.checkAll(), SIX_HOURS);
		this.timer.unref?.();
		this.first = setTimeout(() => void this.checkAll(), FIRST_DELAY_MS);
		this.first.unref?.();
	}

	stop(): void {
		this.unwatch?.();
		this.unwatch = null;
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
		const refs =
			ref !== null
				? // a pull of `jellyfin/jellyfin` is the stored `jellyfin/jellyfin:latest`
					[this.status(ref) === null ? withTag(ref) : ref]
				: (await this.checkedRefs()).filter((r) => {
						const known = this.status(r);
						return known !== null && (known.available || known.error !== null);
					});
		for (const r of refs) {
			if (this.status(r) === null) continue;
			try {
				await this.check(r);
			} catch (error) {
				this.o.onError?.(error);
			}
		}
	}

	/** What the last check found for `ref` (null: never checked). */
	status(ref: string): Update | null {
		const row = this.o.db
			.select()
			.from(imageUpdate)
			.where(eq(imageUpdate.ref, ref))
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

	/** What the check asks about: `usedRefs` and the images of the apps on other computers. */
	private async checkedRefs(): Promise<string[]> {
		const far =
			(await this.o.boxes?.remote.containers({ all: true }))?.filter(
				// a local image is built here; the other computer has no newer one to offer
				(c) =>
					c.project !== null &&
					!c.image.includes("@") &&
					!isLocalImageRef(c.image),
			) ?? [];
		return [
			...new Set([...(await this.usedRefs()), ...far.map((c) => c.image)]),
		].sort();
	}

	/** The digests each computer has of the repository of `ref`; a computer without the image is left out. */
	private async digestsOf(ref: string): Promise<string[][]> {
		const key = repoKey(ref);
		const images = [
			...(await this.o.docker.images()).map((i) => ({ ...i, box: "local" })),
			...((await this.o.boxes?.remote.images()) ?? []),
		];
		const byBox = new Map<string, string[]>();
		for (const image of images)
			for (const digest of image.repoDigests)
				if (repoKey(digest) === key)
					byBox.set(image.box, [
						...(byBox.get(image.box) ?? []),
						digest.split("@")[1] ?? "",
					]);
		return [...byBox.values()];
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
		for (const ref of await this.checkedRefs()) {
			const known = this.status(ref);
			if (known && this.o.clock() - known.checkedAt < minAge) continue;
			try {
				await this.check(ref);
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
		ref: string,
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
				ref,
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
	 * reference never leaves the host (see `checkLocal`).
	 */
	async check(ref: string): Promise<Update> {
		if (isLocalImageRef(ref)) return this.checkLocal(ref);
		const credential = this.o.registries.credentialFor(ref);
		let remote: string | null = null;
		let error: string | null = null;
		let local: string | null = null;
		let available = false;
		try {
			remote = await (this.o.remote ?? remoteDigest)(
				ref,
				credential
					? { username: credential.username, password: credential.password }
					: undefined,
				{ allowLan: credential?.allowLan ?? false, ...this.o.net },
			);
			const held = await this.digestsOf(ref);
			// an update is there when any computer that has the image lacks what the registry says now
			const behind = held.find(
				(digests) => !digests.includes(remote as string),
			);
			local = (behind ?? held[0])?.[0] ?? null;
			if (held.length === 0) error = "this host has no digest of the image";
			else available = behind !== undefined;
		} catch (cause) {
			error =
				cause instanceof Error
					? cause.message.slice(0, 200)
					: "the check failed";
		}
		return this.store(ref, { remote, local, available, error });
	}
}
