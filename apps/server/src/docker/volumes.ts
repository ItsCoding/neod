import type { DockerDriver, VolumeRecord, VolumeSpec } from "@neo/host";
import {
	type DockerVolume,
	NeoError,
	type StackName,
	type VolumeCreateInput,
} from "@neo/shared";

const SIZE_TTL_MS = 5 * 60_000;
const SYSTEM_LABELS = {
	managed: "dev.neo.managed",
	nas: "dev.neo.nas",
} as const;

export interface VolumeHost {
	docker: DockerDriver;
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
}

/** Volumes: list with sizes (slow, cached 5 minutes), owner stack, NFS info; create local or NFS; remove with a typed name. */
export class VolumeService {
	private sizes: { at: number; value: Record<string, number> } | null = null;

	constructor(private readonly h: VolumeHost) {}

	private async sizesNow(): Promise<Record<string, number>> {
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

	async list(): Promise<DockerVolume[]> {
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
				return {
					name: v.name,
					driver: v.driver,
					nfs: nas ? { mount: nas, subdir: subdirOf(v) } : null,
					stack: project as StackName | null,
					mountpoint: v.mountpoint,
					sizeBytes: sizes[v.name] ?? null,
					createdAt: v.createdAt,
					// a volume of a compose project is in use while the project has a container (any state)
					inUse: project !== null && projects.has(project),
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
	async remove(name: string, confirm: string): Promise<void> {
		if (confirm !== name)
			throw new NeoError("INVALID", "Type the volume's name to confirm");
		const volumes = await this.h.docker.volumes();
		const volume = volumes.find((v) => v.name === name);
		if (!volume) throw new NeoError("NOT_FOUND", "No such volume");
		const project = volume.labels["com.docker.compose.project"];
		if (project) {
			const using = (await this.h.docker.containers({ all: true })).some(
				(c) => c.project === project,
			);
			if (using)
				throw new NeoError(
					"CONFLICT",
					`The volume belongs to the stack ${project}, which has containers; remove the stack's containers first`,
				);
		}
		await this.h.docker.removeVolume(name);
		this.sizes = null;
	}
}

/** The share subfolder of an NFS volume: the part of `device` after the export (`:/export/sub`). */
function subdirOf(v: VolumeRecord): string {
	const device = v.options.device ?? "";
	const rest = device.replace(/^:/, "");
	return v.labels["dev.neo.nas-subdir"] ?? rest.split("/").slice(2).join("/");
}
