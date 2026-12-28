import type { BoxedDocker, DockerDriver, VolumeSpec } from "@neo/host";
import {
	type BoxId,
	type DockerInfoView,
	type StackName,
	shownRows,
	VOLUME_FILES,
	VolumePlace,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import { Tickets } from "../files/tickets.js";
import type { JobService } from "../jobs/service.js";
import type { SecretStore } from "../secrets/store.js";
import { StackStore } from "../stacks/store.js";
import { ContainerService } from "./containers.js";
import { type ImageHost, ImageService } from "./images.js";
import { LogHub, type LogHubOptions } from "./logs-stream.js";
import { NetworkService } from "./networks.js";
import { Registries } from "./registries.js";
import type { RegistryOptions, remoteDigest } from "./registry.js";
import { ImageUpdates } from "./update-check.js";
import { FirstListings, VolumeFiles } from "./volume-files.js";
import { type VolumeShare, volumePlaces } from "./volume-places.js";
import { type VolumeHost, VolumeService } from "./volumes.js";

/** What a download link of a volume file stands for. */
export interface VolumeTicketValue {
	volume: string;
	path: string;
	/** The name looked like a secret when the link was made. */
	secret: boolean;
	/** A picture the page shows: the link answers `inline` with the type of the name, not as a download. */
	show?: boolean;
}

/** What the link of a video, a sound or a PDF stands for: one version of one file, for one session, more than once. */
export interface VolumeViewTicketValue {
	volume: string;
	path: string;
	size: number;
	/** Says which version of the file it was; another one is refused. */
	version: string;
	/** The audit row of opening it is written. */
	opened: boolean;
	/** The audit row of a failure to open it is written. */
	failed: boolean;
}

export interface DockerServicesOptions {
	db: Db;
	docker: DockerDriver;
	/** The Docker of the other boxes: their things are listed and operated when a call names a box. */
	boxes?: BoxedDocker;
	jobs: JobService;
	secrets: SecretStore;
	clock: () => number;
	proxySubnet: string;
	/** Deploys a stack once an image it runs was updated (the auto trigger, gated on new risks). */
	redeploy: (stack: string) => Promise<unknown>;
	/** `NEO_TEST_REGISTRY=1` and test seams for the registry client. */
	net?: Pick<RegistryOptions, "testRegistry" | "isSafe">;
	/** Replaces the registry call of the update check (the mock host's stand-in). */
	remote?: typeof remoteDigest;
	/** Base images of the image projects: checked by the registry pass besides what containers run. */
	extraRefs?: () => string[] | Promise<string[]>;
	/** 3.18: the spec of an NFS volume on a NAS share. */
	nfsVolume?: (
		name: string,
		nfs: { mount: string; subdir: string },
	) => Promise<VolumeSpec>;
	/** The image the volume browser's throwaway container runs (`NEO_RESTIC_IMAGE`); without it the browser says it is not set up. */
	volumeImage?: () => string | undefined;
	/** The configured NAS shares, for Files' list of volumes: what a volume of one mounts and whether it answers. */
	volumeShares?: () => VolumeShare[];
	/** 4.4: what the volume list shows about a volume's backup. */
	backupOf?: VolumeHost["backupOf"];
	dataOf?: VolumeHost["dataOf"];
	onError?: (error: unknown) => void;
	/** Images that a prune leaves alone (see `ImageHost.keepImages`). */
	keepImages?: ImageHost["keepImages"];
	/** Test seams of the log hub (grace and prime times). */
	logs?: Pick<LogHubOptions, "graceMs" | "primeMs" | "batchMs">;
}

/** The Docker lists of the panel (images, volumes, networks, containers, registries), built once per app. */
export class DockerServices {
	private readonly boxes: BoxedDocker | undefined;
	/** What the lists of the other boxes lack (nothing with one box). */
	leftOut() {
		return this.boxes?.leftOut() ?? [];
	}
	readonly registries: Registries;
	readonly updates: ImageUpdates;
	readonly images: ImageService;
	readonly volumes: VolumeService;
	/** This server's volumes as Files lists them: who each belongs to and what opens it. */
	readonly volumePlaces: () => Promise<VolumePlace[]>;
	/** Looking into a volume (read only) and the one-time links of its downloads. */
	readonly volumeFiles: VolumeFiles;
	/** Which volumes a session has looked into (the audit row of opening a volume is written once). */
	readonly volumeListed = new FirstListings();
	readonly volumeTickets = new Tickets<VolumeTicketValue>({
		clock: () => this.o.clock(),
	});
	/** The links of players, which stay: a new one pushes out the oldest, so that opening a file never fails for them. */
	readonly volumeViews = new Tickets<VolumeViewTicketValue>({
		clock: () => this.o.clock(),
		ttlMs: VOLUME_FILES.VIEW_TICKET_MS,
		max: 64,
		dropOldest: true,
	});
	readonly networks: NetworkService;
	readonly containers: ContainerService;
	readonly logs: LogHub;
	/** What the logs of this server and of the boxes are read through (the log view and the download). */
	readonly logDocker: ReturnType<BoxedDocker["routed"]>;

	constructor(private readonly o: DockerServicesOptions) {
		const rows = new StackStore(o.db);
		// a container of another box is read from that box, and a stack on a box has its containers there
		this.logDocker =
			o.boxes?.routed(o.docker, (project) => {
				const row = rows.byName(project);
				return row?.box ? { box: row.box as BoxId, stackId: row.id } : null;
			}) ?? o.docker;
		this.logs = new LogHub({
			docker: this.logDocker,
			clock: o.clock,
			...(o.logs ?? {}),
			...(o.onError ? { onError: o.onError } : {}),
		});
		// one odd row of a Docker list is left out of it, not the list: said in neod's log
		this.boxes = o.boxes;
		const shown = shownRows((what, leftOut) =>
			o.onError?.(
				new Error(
					`${what}: ${leftOut} ${leftOut === 1 ? "entry could not be read and is" : "entries could not be read and are"} left out`,
				),
			),
		);
		this.registries = new Registries(o.db, o.secrets, o.clock, o.net);
		this.updates = new ImageUpdates({
			db: o.db,
			docker: o.docker,
			boxes: o.boxes,
			boxApps: () =>
				rows
					.list()
					.flatMap((r) =>
						r.box ? [{ id: r.id, name: r.name, box: r.box as BoxId }] : [],
					),
			registries: this.registries,
			clock: o.clock,
			net: o.net,
			remote: o.remote,
			extraRefs: o.extraRefs,
			onError: o.onError,
		});
		this.images = new ImageService({
			shown,
			docker: o.docker,
			boxes: o.boxes,
			jobs: o.jobs,
			updates: this.updates,
			clock: o.clock,
			redeploy: o.redeploy,
			onError: o.onError,
			...(o.keepImages ? { keepImages: o.keepImages } : {}),
		});
		this.volumes = new VolumeService({
			shown,
			docker: o.docker,
			boxes: o.boxes,
			clock: o.clock,
			nfsVolume: o.nfsVolume,
			backupOf: o.backupOf,
			dataOf: o.dataOf,
		});
		this.volumePlaces = async () => {
			const [volumes, containers] = await Promise.all([
				o.docker.volumes(),
				o.docker.containers({ all: true }),
			]);
			return shown(
				"volumes",
				VolumePlace,
				volumePlaces({
					volumes,
					containers,
					isStackHere: (name) => {
						const row = rows.byName(name);
						return row !== null && !row.box;
					},
					shares: o.volumeShares?.() ?? [],
				}),
			);
		};
		this.volumeFiles = new VolumeFiles({
			docker: o.docker,
			image: o.volumeImage ?? (() => undefined),
		});
		this.networks = new NetworkService(o.docker, o.boxes, shown);
		this.containers = new ContainerService({
			// D3: a container of a box is a stack's only when the box, the project and the stack's id all fit
			stackOfFar: (c) => {
				const row = rows.byId(c.labels["dev.neo.stack"] ?? "");
				return row && row.box === c.box && row.name === c.project
					? (row.name as StackName)
					: null;
			},
			shown,
			docker: o.docker,
			boxes: o.boxes,
			clock: o.clock,
			onError: o.onError,
		});
	}

	start(): void {
		this.updates.start();
		// The stored image checks follow what pulls, stack deploys and auto-update runs do (Maintenance would offer a done update).
		this.updates.watchJobs(this.o.jobs);
		// A neo that stopped during a volume download leaves its throwaway container behind: remove such leftovers.
		void this.o.docker
			.removeVolumeReaders()
			.catch((error) => this.o.onError?.(error));
	}

	stop(): void {
		this.updates.stop();
		this.containers.stop();
		this.logs.stop();
	}

	async info(): Promise<DockerInfoView> {
		const empty: DockerInfoView = {
			available: false,
			version: null,
			composeVersion: null,
			firewallBackend: null,
			proxySubnet: this.o.proxySubnet,
			diskUsage: null,
		};
		try {
			const info = await this.o.docker.info();
			let diskUsage: DockerInfoView["diskUsage"] = null;
			try {
				diskUsage = await this.o.docker.diskUsage();
			} catch {
				// the numbers are slow and optional
			}
			return {
				available: info.available,
				version: info.serverVersion,
				composeVersion: info.composeVersion,
				firewallBackend: info.firewallBackend,
				proxySubnet: this.o.proxySubnet,
				diskUsage,
			};
		} catch {
			return empty;
		}
	}
}
