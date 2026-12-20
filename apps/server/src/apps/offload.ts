import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { NeoError } from "@neo/shared";
import type { ImageProjectService } from "../docker/image-projects/service.js";
import type { ProjectRow } from "../docker/image-projects/store.js";
import type { JobService } from "../jobs/service.js";
import type { StackService } from "../stacks/service.js";
import type { AppActivity } from "./activity.js";
import {
	devStackName,
	OFFLOAD_EVERY_MS,
	OFFLOAD_FOLDER,
	OFFLOAD_KEEP_BUILDS,
} from "./contract.js";
import type { AppService } from "./service.js";
import type { OffloadSettings } from "./settings.js";

// Offload (design section 5): an app that nothing has touched for N days (setting `apps.offload`, default 7) is packed to
// `<share>/neo-apps/<name>.tar.gz`, its dev stack and local files are removed, and only its image builds (the last 3, and any a
// stack uses) and its prod stack stay. A call that needs the app loads it back (`loadBack`). The bytes are moved by the
// `app.archive` job (a transient unit that may write the share); this file decides and orders.
//
// Order, so that a failure leaves everything as it was: 1. pack and verify the archive; 2. remove the dev stack with its volumes;
// 3. prune the builds to the last 3; 4. delete the local folder and the repository; 5. only then is the app `offloaded`.

const DAY_MS = 24 * 60 * 60 * 1000;

export interface OffloadDeps {
	apps: Pick<
		AppService,
		| "require"
		| "folderOf"
		| "recreateDevStack"
		| "touch"
		| "removePreviewNetwork"
	>;
	images: Pick<ImageProjectService, "store" | "prune" | "repoHomeOf">;
	stacks: Pick<StackService, "delete" | "action"> & {
		store: { byName(name: string): unknown };
	};
	jobs: Pick<JobService, "start" | "ended" | "get">;
	activity: Pick<AppActivity, "idleSince">;
	settings(): OffloadSettings;
	/** The folder of a configured share (the real path of its root); throws when the share is not there. */
	shareDir(share: string): Promise<string>;
	clock(): number;
	audit?(entry: { actor: string; action: string; target: string }): void;
	onError?(error: unknown): void;
}

export interface AppOffload {
	/** Offloads `name` now (the owner asked); `actor` goes into the audit. */
	offloadNow(name: string, actor: string): Promise<{ share: string }>;
	/** Brings an offloaded app back and recreates its dev stack. Returns the sentence to tell the caller. */
	loadBack(name: string): Promise<string>;
	/** Apps a neo that stopped half way left `offloading` are `local` again (nothing was removed yet); the names. */
	recover(): string[];
	/** One pass of the daily sweep: offloads every local app idle for the set days. The names offloaded. */
	sweep(): Promise<string[]>;
}

export function createAppOffload(deps: OffloadDeps): AppOffload {
	/** One move per app at a time: offload, load back and the sweep never run over each other. */
	const busy = new Set<string>();

	async function locked<T>(name: string, run: () => Promise<T>): Promise<T> {
		if (busy.has(name))
			throw new NeoError(
				"CONFLICT",
				`${name} is being moved to or from a share right now; try again in a minute.`,
			);
		busy.add(name);
		try {
			return await run();
		} finally {
			busy.delete(name);
		}
	}

	/** Runs an archive job to its end; a job that did not succeed is its message. */
	async function archive(
		op: "pack" | "unpack" | "remove",
		row: ProjectRow,
		share: string,
		shareFolder: string,
	): Promise<Record<string, unknown>> {
		const folder = deps.apps.folderOf(row.name);
		const repoHome = deps.images.repoHomeOf(row.id);
		const rw =
			op === "pack"
				? [shareFolder]
				: op === "unpack"
					? [shareFolder, dirname(folder), dirname(repoHome)]
					: [dirname(folder), dirname(repoHome)];
		const started = await deps.jobs.start("app.archive", {
			op,
			name: row.name,
			share,
			archive: join(shareFolder, OFFLOAD_FOLDER, `${row.name}.tar.gz`),
			folder,
			repoHome,
			rw,
		});
		await deps.jobs.ended(started.id);
		const view = deps.jobs.get(started.id);
		if (view?.state !== "succeeded") {
			throw new NeoError(
				view?.message?.startsWith("The archive of ") ? "NOT_FOUND" : "INVALID",
				view?.message || `The ${op} of ${row.name} did not finish`,
			);
		}
		return view.result ?? {};
	}

	/** Whether the app's files already live on the offload share (offloading them there would move nothing). */
	function onShare(row: ProjectRow, shareFolder: string): boolean {
		const folder = deps.apps.folderOf(row.name);
		return folder === shareFolder || folder.startsWith(`${shareFolder}/`);
	}

	const setState = (
		row: ProjectRow,
		state: "local" | "offloading" | "offloaded",
		share: string | null,
	) =>
		deps.images.store.update(row.id, { appState: state, offloadShare: share });

	/**
	 * An app that a neo which stopped half way left `offloading`: nothing is removed before the state is `offloaded`, so its files
	 * are all still here and it is `local` again (the next pack keeps whatever archive was written as `<name>.prev.tar.gz`).
	 */
	function recover(): string[] {
		const back: string[] = [];
		for (const row of deps.images.store.apps())
			if (row.appState === "offloading" && !busy.has(row.name)) {
				setState(row, "local", null);
				back.push(row.name);
			}
		return back;
	}

	/** Runs a stack action of the dev stack and waits for it; a job that did not succeed is its message. */
	async function devStackJob(
		action: "stop",
		name: string,
		what: string,
	): Promise<void> {
		const dev = devStackName(name);
		const started = await deps.stacks.action({
			name: dev,
			action,
			opId: randomUUID(),
		});
		await deps.jobs.ended(started.jobId);
		const view = deps.jobs.get(started.jobId);
		if (view?.state !== "succeeded")
			throw new NeoError(
				"INVALID",
				`The dev stack of ${name} could not be ${what}: ${view?.message || "no reason given"}`,
			);
	}

	/**
	 * Order, so that a failure leaves everything as it was and no write is lost:
	 * 0. the app is fenced (`offloading`: every tool, the dev server and the file calls refuse it);
	 * 1. the dev stack is stopped, then the archive is packed and verified (a complete archive is never overwritten);
	 * 2. the dev stack is removed with its volumes, the builds are pruned;
	 * 3. the app is `offloaded` (from here the archive is the app, and a leftover folder is moved aside by a load back);
	 * 4. the local copies are removed, best effort.
	 * A failure before 3 puts the app back to `local`.
	 */
	async function offload(
		name: string,
		actor: string,
		idleDays: number | null,
	): Promise<{ share: string; moved: boolean }> {
		const row = deps.apps.require(name);
		if (row.appState === "offloaded")
			throw new NeoError(
				"CONFLICT",
				`${name} is already offloaded to ${row.offloadShare ?? "a share"}.`,
			);
		const { share } = deps.settings();
		if (!share)
			throw new NeoError(
				"INVALID",
				"No NAS share is set for apps; choose one in the settings first.",
			);
		let fenced = false;
		try {
			const shareFolder = await deps.shareDir(share);
			if (onShare(row, shareFolder))
				throw new NeoError(
					"INVALID",
					`The files of ${name} are already on ${share}; there is nothing to offload.`,
				);
			if (
				deps.images.store
					.inStates("queued", "running")
					.some((build) => build.projectId === row.id)
			)
				throw new NeoError(
					"CONFLICT",
					`A build of ${name} is running; offload it when the build is done.`,
				);
			if (idleDays !== null) {
				// the sweep looks again with the lock held: the app may have been touched since it was listed
				const stillIdle = deps.activity
					.idleSince(idleDays * DAY_MS)
					.some((r) => r.id === row.id);
				if (!stillIdle) return { share, moved: false };
			}

			// 0. the fence
			const seen = deps.apps.require(name).lastActivityAt;
			setState(row, "offloading", share);
			fenced = true;

			// 1. the dev server is stopped (no write while the files are read), then the archive, written and verified
			const dev = devStackName(name);
			const hasDev = Boolean(deps.stacks.store.byName(dev));
			if (hasDev) await devStackJob("stop", name, "stopped");
			await archive("pack", row, share, shareFolder);
			// a call that was already running when the fence went up and touched the app: its writes may not be in the archive
			if (deps.apps.require(name).lastActivityAt !== seen)
				throw new NeoError(
					"CONFLICT",
					`${name} was used while it was being archived; nothing was removed. Try again later.`,
				);

			// 2. the dev stack and its volumes (node_modules and the npm cache come back with a load back)
			if (hasDev) {
				const removed = await deps.stacks.delete({
					name: dev,
					confirm: dev,
					removeVolumes: true,
					removeProjectDir: true,
					opId: randomUUID(),
				});
				await deps.jobs.ended(removed.jobId);
				const view = deps.jobs.get(removed.jobId);
				if (view?.state !== "succeeded")
					throw new NeoError(
						"INVALID",
						`The dev stack of ${name} could not be removed: ${view?.message || "no reason given"}`,
					);
			}
			// the app's own network goes with its dev stack (a load back makes both again)
			await deps.apps.removePreviewNetwork(name).catch((error) => {
				deps.onError?.(error);
			});
			// the builds an offloaded app keeps; a failure here keeps more images, which is no reason to stop
			await deps.images.prune(name, OFFLOAD_KEEP_BUILDS).catch((error) => {
				deps.onError?.(error);
			});

			// 3. the app is on the share from here on
			setState(row, "offloaded", share);
			fenced = false;
			deps.audit?.({ actor, action: "app.offload", target: name });

			// 4. the local copies; a failure leaves a folder that the next load back moves aside, the archive is whole
			try {
				await archive("remove", row, share, shareFolder);
			} catch (error) {
				deps.audit?.({
					actor,
					action: "app.offload.leftover",
					target: name,
				});
				deps.onError?.(error);
			}
			return { share, moved: true };
		} catch (error) {
			if (fenced) setState(row, "local", null);
			deps.audit?.({ actor, action: "app.offload.failed", target: name });
			throw error;
		}
	}

	async function loadBack(name: string): Promise<string> {
		return locked(name, async () => {
			const row = deps.apps.require(name);
			if (row.appState === "local")
				return `${name} is on this machine; nothing to load back.`;
			if (row.appState === "offloading") {
				// no move is running (the lock is ours): a neo that stopped half way left it, and its files are all still here
				setState(row, "local", null);
				return `${name} is on this machine; the move to a share was not finished.`;
			}
			const share = row.offloadShare;
			if (!share)
				throw new NeoError(
					"INVALID",
					`${name} is offloaded but the share it went to is not known; look for ${name}.tar.gz in the ${OFFLOAD_FOLDER} folder of your NAS.`,
				);
			const shareFolder = await deps.shareDir(share).catch((error) => {
				throw new NeoError(
					"UNAVAILABLE",
					`${share} is not available: ${error instanceof Error ? error.message : "unknown reason"}`,
				);
			});
			const unpacked = await archive("unpack", row, share, shareFolder);
			deps.images.store.update(row.id, {
				appState: "local",
				offloadShare: null,
			});
			deps.apps.touch(name);
			const said = `The app was loaded back from ${share}.${typeof unpacked.leftover === "string" ? ` What an earlier move left in its folder was kept in ${unpacked.leftover}.` : ""}`;
			try {
				await deps.apps.recreateDevStack(name);
			} catch (error) {
				// the files are back; only the dev stack is missing, and a later call tries it again
				throw new NeoError(
					"INVALID",
					`${said} Its dev stack did not start: ${error instanceof Error ? error.message : "unknown error"}\nDeploy ${devStackName(name)} again once that is fixed.`,
				);
			}
			deps.audit?.({ actor: "neo", action: "app.loadback", target: name });
			return said;
		});
	}

	return {
		offloadNow: (name, actor) =>
			locked(name, () => offload(name, actor, null)).then(({ share }) => ({
				share,
			})),
		loadBack,
		recover,
		async sweep() {
			recover();
			const { share, days } = deps.settings();
			if (!share || days <= 0) return [];
			const done: string[] = [];
			for (const row of deps.activity.idleSince(days * DAY_MS)) {
				if (row.appState !== "local") continue;
				try {
					if (busy.has(row.name)) continue;
					const r = await locked(row.name, () =>
						offload(row.name, "neo", days),
					);
					if (r.moved) done.push(row.name);
				} catch (error) {
					// one app that cannot be offloaded (a share that is gone, a build) does not stop the others; offload audited it
					deps.onError?.(error);
				}
			}
			return done;
		},
	};
}

/** The first pass comes this long after neo started, so a host that is updated every day still offloads. */
export const OFFLOAD_FIRST_MS = 10 * 60 * 1000;

/** Runs the sweep shortly after the start and then once a day (default). Returns the function that stops it. */
export function startOffloadSweep(
	offload: Pick<AppOffload, "sweep">,
	onError?: (error: unknown) => void,
	every = OFFLOAD_EVERY_MS,
	first = OFFLOAD_FIRST_MS,
): () => void {
	let running = false;
	const pass = () => {
		if (running) return;
		running = true;
		offload
			.sweep()
			.catch((error) => onError?.(error))
			.finally(() => {
				running = false;
			});
	};
	const early = setTimeout(pass, first);
	const timer = setInterval(pass, every);
	early.unref?.();
	timer.unref?.();
	return () => {
		clearTimeout(early);
		clearInterval(timer);
	};
}
