import type { DockerDriver } from "@neo/host";
import type { JellyfinService } from "./binds.js";
import type { MediaStore } from "./store.js";

/** What the three TV-versions jobs and the `media.*` router share. The server builds it once (`media/wiring.ts`). */
export interface MediaDeps {
	store: MediaStore;
	docker: DockerDriver;
	/**
	 * The Jellyfin service of a stack, with its image pinned by digest when the stack's containers tell it. Null when the stack
	 * does not exist or has no Jellyfin service.
	 */
	serviceOf(stack: string): Promise<JellyfinService | null>;
	clock: () => number;
	/** Whether a job (by id) is a TV-version conversion job of neo's: only its `.part` files may be removed by a later attempt. */
	isOwnConversionJob(jobId: string): boolean;
	/**
	 * Stacks whose conversion job was stopped and is still winding down (removing its `.part`, resetting its rows). The job adds
	 * and removes its stack; a Convert for such a stack is refused with a message, because the winding-down job would reset the
	 * rows the click queued. Absent: nothing winds down (tests).
	 */
	winding?: Set<string>;
	/**
	 * Resolves when the containers a stopped neod left behind are gone. That removal goes by the label alone, so everything that
	 * starts a media container waits for it first. Absent: nothing is left over (tests).
	 */
	leftoversGone?(): Promise<void>;
	/**
	 * Whether the folder of a bind is there to be touched: its NAS share is mounted and it answers a stat. Only the start-up `.part`
	 * sweep asks (a hard NFS mount that does not answer must never block it for long). Absent: always ready (tests).
	 */
	shareReady?(bindHost: string): Promise<boolean>;
	/** Free bytes on the file system of a folder (`fs.statfs`); tests replace it. */
	freeBytes?(dir: string): Promise<number>;
}
