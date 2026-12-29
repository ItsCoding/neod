import type { DockerDriver } from "@neo/host";
import { type BoxId, type JobKind, NeoError } from "@neo/shared";

// While Docker's store is moved, or the disk it is on is away, everything of neod that needs Docker says so with the same sentence,
// instead of each with what the docker program prints.

/** Whether a job runs a container, an image or Compose on this server. Every kind is here, or the build fails. */
const NEEDS_DOCKER: Record<JobKind, boolean> = {
	"vm.backup": true,
	"vm.backup.verify": true,
	"vm.restore": true,
	"vm.backup.prune": true,
	"stack.deploy": true,
	"stack.action": true,
	"stack.delete": true,
	"stack.apply": true,
	"stack.data-move": true,
	"stack.data-delete": true,
	"image.pull": true,
	"image.update": true,
	"image.build": true,
	"volume.backup": true,
	"volume.restore": true,
	"dump.restore": true,
	"folder.backup": true,
	"folder.restore": true,
	"server.backup": true,
	"server.restore": true,
	"files.restore": true,
	"neo.backup": true,
	"neo.restore": true,
	"backup.maintain": true,
	"vuln.scan": true,
	"vuln.image.check": true,
	"autoupdate.run": true,
	"media.scan": true,
	"media.tv-version": true,
	"media.tidy": true,
	"app.archive": true,
	"icloud.sync": true,
	"icloud.test": true,
	"icloud.folder": true,
	"icloud.move": true,
	"takeout.folder": true,
	"takeout.survey": true,
	"takeout.import": true,
	"takeout.audit": true,
	"takeout.plan": true,
	"takeout.apply": true,
	"takeout.undo": true,
	"takeout.duplicates": true,
	"takeout.close": true,
	"takeout.move": true,
	"machine.create": false,
	"iso.upload": false,
	"iso.download": false,
	"disk.export": false,
	"image.from-disk": false,
	"machine.move": false,
	"machine.moveback": false,
	"machine.disk-move": false,
	"vm.backup.folder": false,
	"vm.export.remove": false,
	"catalog.refresh": false,
	"maintenance.vm.upgrade": false,
	"vuln.db.update": false,
	"changelog.run": false,
	"geoip.update": false,
	"disk.scan": false,
	"preboot.refresh": false,
	"system-move.erase": false,
	"disk.attach": false,
	"docker.images-move": false,
	"memory.move": false,
	"catalog.folder": false,
};
export const needsDocker = (kind: string): boolean =>
	Object.hasOwn(NEEDS_DOCKER, kind) && NEEDS_DOCKER[kind as JobKind];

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
