import { existsSync, mkdirSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DockerDriver, RunOnceSpec } from "@neo/host";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import type { JellyfinService } from "./binds.js";
import type { MediaDeps } from "./context.js";
import { fixtureJson } from "./fixtures.js";
import { MediaStore } from "./store.js";

// Helpers of the TV-versions tests: an in-memory database with a store, a fake Docker whose `runOnce` a test answers, and a job
// context.

export interface Reply {
	code?: number;
	lines?: string[];
}
export type Responder = (spec: RunOnceSpec) => Reply | Promise<Reply>;

export function fakeDocker(respond: Responder = () => ({})) {
	const calls: RunOnceSpec[] = [];
	const removed: string[] = [];
	let responder = respond;
	const docker = {
		runOnce: async (spec: RunOnceSpec) => {
			calls.push(spec);
			const r = await responder(spec);
			for (const l of r.lines ?? []) spec.onLine(l);
			return { code: r.code ?? 0 };
		},
		removeLabelled: async (label: string, jobId?: string) => {
			// "label#job" when the removal was limited to one job
			removed.push(jobId ? `${label}#${jobId}` : label);
			return 0;
		},
	} as unknown as DockerDriver;
	return {
		docker,
		calls,
		removed,
		respond: (r: Responder) => {
			responder = r;
		},
	};
}

/** The path below /media of an ffprobe call, or null for another program. */
export function probedPath(spec: RunOnceSpec): string | null {
	if (!spec.entrypoint?.endsWith("/ffprobe")) return null;
	const last = spec.args[spec.args.length - 1] ?? "";
	return last.startsWith("/media/") ? last.slice("/media/".length) : null;
}

/** Answers every ffprobe call with the fixture mapped to its path (default `fallback`). */
export function probeResponder(
	byPath: Record<string, string>,
	fallback = "h264-8bit",
): Responder {
	return (spec) => {
		const rel = probedPath(spec);
		if (rel === null) return {};
		return {
			// several lines, as ffprobe prints them
			lines: JSON.stringify(
				fixtureJson(byPath[rel] ?? fallback),
				null,
				2,
			).split("\n"),
		};
	};
}

export const JELLYFIN: JellyfinService = {
	service: "jellyfin",
	image:
		"jellyfin/jellyfin@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	user: "1000:1000",
	groupAdd: ["992"],
	devices: ["/dev/dri/renderD128"],
	mediaBinds: [],
};

export interface MediaRig {
	db: Db;
	store: MediaStore;
	deps: MediaDeps;
	svc: JellyfinService;
	ownJobs: Set<string>;
	docker: DockerDriver;
	calls: RunOnceSpec[];
	removed: string[];
	respond(r: Responder): void;
	close(): void;
}

export function mediaRig(
	opts: { binds?: string[]; clock?: () => number } = {},
): MediaRig {
	const db: Db = openDb(":memory:");
	runMigrations(db);
	let now = 1_000;
	const clock = opts.clock ?? (() => now++);
	const store = new MediaStore(db, clock);
	const fd = fakeDocker();
	const svc: JellyfinService = {
		...JELLYFIN,
		mediaBinds: (opts.binds ?? []).map((host) => ({
			host,
			container: "/media",
			readOnly: false,
		})),
	};
	const ownJobs = new Set<string>();
	const deps: MediaDeps = {
		store,
		docker: fd.docker,
		serviceOf: async (stack) => (stack === "jellyfin" ? svc : null),
		clock,
		isOwnConversionJob: (id) => ownJobs.has(id),
	};
	return {
		db,
		store,
		deps,
		svc,
		ownJobs,
		...fd,
		close: () => db.$client.close(),
	};
}

export interface JobCtxRig<P> {
	ctx: {
		id: string;
		params: P;
		host: never;
		signal: AbortSignal;
		progress(percent: number | null, message: string): void;
		step(i: number, s: string): void;
		log(l: string): void;
	};
	controller: AbortController;
	steps: [number, string][];
	progress: { percent: number | null; message: string }[];
	logs: string[];
}

export function jobCtx<P>(params: P, id = "jobaaaaaaaaa"): JobCtxRig<P> {
	const controller = new AbortController();
	const steps: [number, string][] = [];
	const progress: { percent: number | null; message: string }[] = [];
	const logs: string[] = [];
	const ctx = {
		id,
		params,
		host: {} as never,
		signal: controller.signal,
		progress: (percent: number | null, message: string) =>
			progress.push({ percent, message }),
		step: (i: number, s: string) => steps.push([i, s]),
		log: (l: string) => logs.push(l),
	};
	return { ctx, controller, steps, progress, logs };
}

/** The folder a one-off container sees at /work (or /media), on the host. */
export function bindOf(spec: RunOnceSpec): string {
	return spec.mounts[0]?.source ?? "";
}

/** `/work/<rel>` of an argument, on the host. */
export function hostPath(spec: RunOnceSpec, arg: string): string {
	return join(bindOf(spec), arg.replace(/^\/(work|media)\//, ""));
}

/**
 * Does what `mv -n -T`, `rm -f` and `mkdir` do in a container, on the real temp folders (`mv -n` leaves an existing target alone
 * and still exits 0). Null for another program.
 */
export function emulateFs(spec: RunOnceSpec): Reply | null {
	const prog = spec.entrypoint?.split("/").pop();
	const paths = spec.args.filter((a) => a.startsWith("/work/"));
	try {
		if (prog === "mv") {
			const [from, to] = paths.map((p) => hostPath(spec, p));
			if (!from || !to) return { code: 1, lines: ["mv: missing operand"] };
			if (!existsSync(to)) renameSync(from, to);
			return {};
		}
		if (prog === "rm") {
			for (const p of paths) rmSync(hostPath(spec, p), { force: true });
			return {};
		}
		if (prog === "rmdir") {
			for (const p of paths) rmdirSync(hostPath(spec, p));
			return {};
		}
		if (prog === "mkdir") {
			for (const p of paths) mkdirSync(hostPath(spec, p));
			return {};
		}
	} catch (e) {
		return {
			code: 1,
			lines: [`${prog}: ${e instanceof Error ? e.message : e}`],
		};
	}
	return null;
}
