import type { DockerDriver } from "@neo/host";
import { type BoxId, type JobKind, NeoError } from "@neo/shared";

// While Docker's store is moved, or the disk it is on is away, everything of neod that needs Docker says so with the same sentence,
// instead of each with what the docker program prints.

/** The jobs that run a container, an image or Compose on this server. */
const NEEDS_DOCKER: ReadonlySet<JobKind> = new Set<JobKind>([
	"stack.deploy",
	"stack.action",
	"stack.delete",
	"stack.apply",
	"image.pull",
	"image.update",
	"image.build",
	"volume.backup",
	"volume.restore",
	"dump.restore",
	"folder.backup",
	"folder.restore",
	"server.backup",
	"server.restore",
	"files.restore",
	"neo.backup",
	"neo.restore",
	"backup.maintain",
	"vm.backup",
	"vm.backup.verify",
	"vm.backup.prune",
	"vm.restore",
	"vuln.scan",
	"vuln.image.check",
	"media.scan",
	"media.tv-version",
	"media.tidy",
	"icloud.sync",
	"icloud.test",
	"icloud.folder",
	"icloud.move",
	"takeout.folder",
	"takeout.survey",
	"takeout.import",
	"takeout.audit",
	"takeout.plan",
	"takeout.apply",
	"takeout.undo",
	"takeout.duplicates",
	"autoupdate.run",
	"app.archive",
]);
export const needsDocker = (kind: string): boolean =>
	NEEDS_DOCKER.has(kind as JobKind);

/**
 * A job that needs this server's Docker is not started while it is held. "busy:" is what the schedules take for "later", so a backup
 * that comes due meanwhile is postponed. A stack on another box needs that box's Docker, not this one.
 */
export const dockerHoldGuard =
	(held: () => string | null) =>
	(kind: JobKind, boxes: readonly BoxId[] = []): string | null => {
		if (!needsDocker(kind)) return null;
		if (boxes.length > 0 && kind.startsWith("stack.")) return null;
		const reason = held();
		return reason === null ? null : `busy: ${reason}`;
	};

const CALLS = [
	"containerAction",
	"pullImage",
	"buildImage",
	"tagImage",
	"removeImage",
	"removeImageTag",
	"pruneImages",
	"createVolume",
	"removeVolume",
	"createNetwork",
	"removeNetwork",
	"runOnce",
	"exec",
	"execStream",
] as const satisfies readonly (keyof DockerDriver)[];

type Free = Pick<
	DockerDriver,
	"info" | "containers" | "containerAction" | "images"
>;
/** A driver is wrapped once: a second app on it (a restart in a test) only changes who is asked. */
const wrapped = new WeakMap<
	DockerDriver,
	{ held: () => string | null; free: Free }
>();

/**
 * The same for what neod asks Docker without a job: the sentence comes before the call. The answer is the way past it, for the one that
 * moves the store.
 */
export function holdDriver(
	docker: DockerDriver,
	held: () => string | null,
): Free {
	const known = wrapped.get(docker);
	if (known) {
		known.held = held;
		return known.free;
	}
	const action = docker.containerAction;
	const entry = {
		held,
		free: {
			info: () => docker.info(),
			containers: (filter) => docker.containers(filter),
			containerAction: (id, what) => action.call(docker, id, what),
			images: () => docker.images(),
		} satisfies Free,
	};
	wrapped.set(docker, entry);
	for (const name of CALLS) {
		const call = docker[name] as (...args: unknown[]) => Promise<unknown>;
		(docker as unknown as Record<string, unknown>)[name] = async (
			...args: unknown[]
		) => {
			const reason = entry.held();
			if (reason !== null) throw new NeoError("UNAVAILABLE", reason);
			return call.apply(docker, args);
		};
	}
	// these two hand over a running program and answer at once
	const { runOnceStream, readVolume } = docker;
	const refuse = () => {
		const reason = entry.held();
		if (reason !== null) throw new NeoError("UNAVAILABLE", reason);
	};
	docker.runOnceStream = (spec) => {
		refuse();
		return runOnceStream.call(docker, spec);
	};
	docker.readVolume = (spec) => {
		refuse();
		return readVolume.call(docker, spec);
	};
	return entry.free;
}
