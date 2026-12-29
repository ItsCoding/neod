import type {
	BoxedDocker,
	DockerDriver,
	VolumeRecord,
	VolumeSpec,
} from "@neo/host";
import {
	type BoxId,
	DockerVolume,
	NeoError,
	type ShownRows,
	type StackName,
	shownRows,
	type VolumeCreateInput,
} from "@neo/shared";
import { driverOf, otherBox } from "./box-of.js";

const SIZE_TTL_MS = 5 * 60_000;
const SYSTEM_LABELS = {
	managed: "dev.neo.managed",
	nas: "dev.neo.nas",
} as const;

export interface VolumeHost {
	docker: DockerDriver;
	boxes?: BoxedDocker;
	shown?: ShownRows;
	clock: () => number;
	/**
	 * The spec of an NFS volume on a NAS share (3.18's `nfsVolumeSpec`): the fixed options, an address resolved once.
	 * Without it NFS volumes are not offered.
	 */
	nfsVolume?: (
		name: string,
		nfs: { mount: string; subdir: string },
	) => Promise<VolumeSpec>;
	/** What 4.4 knows about a volume's backup (null until it exists). */
	backupOf?: (volume: {
		name: string;
		stack: StackName | null;
		nfs: boolean;
	}) => DockerVolume["backup"];
	/** What neod knows of a volume it put an app's data in, or that an app has left. */
	dataOf?: (name: string) => NonNullable<DockerVolume["data"]> | null;
}

/** Volumes: list with sizes (slow, cached 5 minutes), owner stack, NFS info; create local or NFS; remove with a typed name. */
export class VolumeService {
	private sizes: { at: number; value: Record<string, number> } | null = null;
	private readonly boxSizes = new Map<
		BoxId,
		{ at: number; asking: boolean; value: Record<string, number> }
	>();

	private readonly shown: ShownRows;

	constructor(private readonly h: VolumeHost) {
		this.shown = h.shown ?? shownRows(() => {});
	}

	/** What each volume of this server takes, at most five minutes old. */
	async sizesNow(): Promise<Record<string, number>> {
		const now = this.h.clock();
		if (this.sizes && now - this.sizes.at < SIZE_TTL_MS)
			return this.sizes.value;
		try {
			const value = await this.h.docker.volumeSizes();
			this.sizes = { at: now, value };
			return value;
		} catch {
			return this.sizes?.value ?? {};
		}
	}

	/** The last sizes of a box's volumes; new ones are asked for in the background (they take long, and a box may be away). */
	private sizesOf(box: BoxId): Record<string, number> {
		let entry = this.boxSizes.get(box);
		if (!entry) {
			entry = { at: Number.NEGATIVE_INFINITY, asking: false, value: {} };
			this.boxSizes.set(box, entry);
		}
		const { boxes, clock } = this.h;
		const current = entry;
		if (boxes && !current.asking && clock() - current.at >= SIZE_TTL_MS) {
			current.asking = true;
			void (async () => boxes.on(box).volumeSizes())()
				.then((value) => {
					current.value = value;
					current.at = clock();
				})
				.catch(() => {})
				.finally(() => {
					current.asking = false;
				});
		}
		return current.value;
	}

	/** This server's volumes; with `boxes`, those of the other boxes after them. */
	async list(o: { boxes?: boolean } = {}): Promise<DockerVolume[]> {
		const [here, away] = await Promise.all([
			this.listHere(),
			o.boxes ? this.ofBoxes() : [],
		]);
		return this.shown("volumes", DockerVolume, [...here, ...away]);
	}

	/**
	 * The volumes of the other boxes. `stack` is the compose project on that box, so that a volume of one is not taken for a free
	 * one; there is no backup of them yet.
	 */
	private async ofBoxes(): Promise<DockerVolume[]> {
		if (!this.h.boxes) return [];
		const [volumes, containers] = await Promise.all([
			this.h.boxes.remote.volumes(),
			this.h.boxes.remote.containers({ all: true }),
		]);
		return volumes
			.map((v): DockerVolume => {
				const project = v.labels["com.docker.compose.project"] ?? null;
				const nas = v.labels[SYSTEM_LABELS.nas];
				return {
					name: v.name,
					driver: v.driver,
					nfs: nas ? { mount: nas, subdir: subdirOf(v) } : null,
					stack: project as StackName | null,
					mountpoint: v.mountpoint,
					sizeBytes: v.offline ? null : (this.sizesOf(v.box)[v.name] ?? null),
					createdAt: v.createdAt,
					inUse:
						project !== null &&
						containers.some((c) => c.box === v.box && c.project === project),
					backup: null,
					box: v.box,
					offline: v.offline,
					...(v.seenAt === null ? {} : { seenAt: v.seenAt }),
				};
			})
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	private async listHere(): Promise<DockerVolume[]> {
		const [volumes, containers, sizes] = await Promise.all([
			this.h.docker.volumes(),
			this.h.docker.containers({ all: true }),
			this.sizesNow(),
		]);
		const projects = new Set(
			containers.map((c) => c.project).filter((p) => p !== null),
		);
		return volumes
			.map((v): DockerVolume => {
				const project = v.labels["com.docker.compose.project"] ?? null;
				const nas = v.labels[SYSTEM_LABELS.nas];
				const data = this.h.dataOf?.(v.name);
				return {
					name: v.name,
					driver: v.driver,
					nfs: nas ? { mount: nas, subdir: subdirOf(v) } : null,
					stack: project as StackName | null,
					mountpoint: v.mountpoint,
					sizeBytes: sizes[v.name] ?? null,
					...(data ? { data } : {}),
					createdAt: v.createdAt,
					// a volume of a compose project is in use while the project has a container (any state)
					inUse: data
						? data.state === "used" && projects.has(data.stack)
						: project !== null && projects.has(project),
					backup:
						this.h.backupOf?.({
							name: v.name,
							stack: project as StackName | null,
							nfs: Boolean(nas),
						}) ?? null,
				};
			})
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	async create(input: VolumeCreateInput): Promise<void> {
		const labels = { [SYSTEM_LABELS.managed]: "1" };
		if (input.driver === "local") {
			await this.h.docker.createVolume({
				name: input.name,
				driver: "local",
				options: {},
				labels,
			});
			return;
		}
		if (!input.nfs || !this.h.nfsVolume)
			throw new NeoError(
				"UNAVAILABLE",
				"NAS volumes are not set up on this host",
			);
		const spec = await this.h.nfsVolume(input.name, input.nfs);
		await this.h.docker.createVolume({
			...spec,
			labels: { ...spec.labels, ...labels },
		});
		this.sizes = null;
	}

	/** The name typed must be the volume's; a volume a container uses is refused by Docker (CONFLICT). */
	async remove(name: string, confirm: string, box?: BoxId): Promise<void> {
		if (confirm !== name)
			throw new NeoError("INVALID", "Type the volume's name to confirm");
		const docker = driverOf(this.h.docker, this.h.boxes, box);
		const volumes = await docker.volumes();
		const volume = volumes.find((v) => v.name === name);
		if (!volume) throw new NeoError("NOT_FOUND", "No such volume");
		const data = otherBox(box) ? null : this.h.dataOf?.(name);
		if (data)
			throw new NeoError(
				"CONFLICT",
				data.state === "used"
					? `This is the data of the app ${data.stack}, which neod put on ${data.placeName}. It goes when the app is deleted with its data`
					: `This is an old copy of the data of the app ${data.stack}. The owner deletes it with "Delete the old copy"`,
			);
		const project = volume.labels["com.docker.compose.project"];
		if (project) {
			const using = (await docker.containers({ all: true })).some(
				(c) => c.project === project,
			);
			if (using)
				throw new NeoError(
					"CONFLICT",
					`The volume belongs to the ${otherBox(box) ? "project" : "stack"} ${project}, which has containers; remove ${otherBox(box) ? "them" : "the stack's containers"} first`,
				);
		}
		await docker.removeVolume(name);
		if (otherBox(box)) this.boxSizes.delete(box as BoxId);
		else this.sizes = null;
	}
}

/** The share subfolder of an NFS volume: the part of `device` after the export (`:/export/sub`). */
function subdirOf(v: VolumeRecord): string {
	const device = v.options.device ?? "";
	const rest = device.replace(/^:/, "");
	return v.labels["dev.neo.nas-subdir"] ?? rest.split("/").slice(2).join("/");
}
