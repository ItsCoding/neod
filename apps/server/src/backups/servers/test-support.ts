import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ContainerRecord, MockRemote } from "@neo/host";
import type { ServerAddInput } from "@neo/shared";
import type { JobImpl } from "../../jobs/service.js";
import {
	type DockerBackupRig,
	dockerBackupRig,
} from "../docker/test-support.js";
import { FakeDatabases } from "../dumps/mock-databases.js";
import type { ItemsService } from "../items/service.js";
import { wireBackupItems } from "../items/wiring.js";
import { createServerBackupJob, createServerRestoreJob } from "./jobs.js";
import type { ServersService } from "./service.js";
import { wireBackupServers } from "./wiring.js";

export interface ServersRig {
	rig: DockerBackupRig;
	items: ItemsService;
	servers: ServersService;
	/** The fake server (the mock host's `remote`). */
	remote: MockRemote;
	/** The fake databases behind the fake server's containers. */
	databases: FakeDatabases;
	hostDir: string;
	mirrorRoot: string;
	restoredRoot: string;
	/** A server added the way the sheet does it: test, trust the key, add. */
	addServer(
		input?: Partial<ServerAddInput> & { name?: string },
	): Promise<{ id: string; items: string[] }>;
	/** Runs a backup to its end; returns the job id. */
	backup(itemId: string): Promise<string>;
	close(): Promise<void>;
}

export const PROJECT_CONFIG = {
	project: "authentik",
	volumes: [{ name: "authentik_db", enabled: true }],
	bindMounts: [{ source: "/srv/media", enabled: true }],
	projectDir: { path: "/opt/authentik", enabled: true },
	stopDuringBackup: false,
	commands: {},
	dumps: [],
} as const;

/** A container the fake server runs with `docker run`: a Postgres with a volume. Everything ticked, as the scan makes it. */
export const CONTAINER_CONFIG = {
	container: "notes-db",
	volumes: [{ name: "notes_pg", enabled: true }],
	bindMounts: [],
	stopDuringBackup: false,
	commands: {},
	dumps: [],
} as const;

/** The Docker backup rig with a fake server behind the items layer, the server jobs registered and the services wired. */
export async function serversRig(): Promise<ServersRig> {
	const hostDir = mkdtempSync(join(process.cwd(), "node_modules", ".neo-b6-"));
	const mirrorRoot = join(hostDir, "mirror");
	const holder: { rig?: DockerBackupRig } = {};
	const jobDeps = () => (holder.rig as DockerBackupRig).jobDeps;
	const rig = await dockerBackupRig({
		extraJobs: [
			createServerBackupJob(jobDeps) as JobImpl<unknown>,
			createServerRestoreJob(jobDeps) as JobImpl<unknown>,
		],
	});
	holder.rig = rig;
	// the host's own disk is not a test's to judge: room is plentiful unless a test says otherwise
	rig.jobDeps.statfs = () => ({
		capacityBytes: 2 ** 40,
		availableBytes: 2 ** 40,
	});
	await rig.setUp();
	const restoredRoot = join(hostDir, "restored");
	mkdirSync(restoredRoot, { recursive: true });
	const clock = () => rig.h.now.value;
	const items = wireBackupItems({
		db: rig.h.db,
		clock,
		zone: () => rig.zone.value,
		jobs: rig.h.jobs,
		dockerBackups: rig.service,
		stacks: rig.h.service.store,
		restoredRoot,
		onError: () => {},
	});
	const remote = rig.h.host.remote as MockRemote;
	const databases = new FakeDatabases({
		containers: async () => [
			...remote.containers().map(
				(c) =>
					({
						id: c.id,
						image: c.image,
						state: c.running ? "running" : "exited",
						service: c.service,
						project: c.project,
					}) as unknown as ContainerRecord,
			),
			// the containers Compose did not start have no project and no service
			...remote.standaloneContainers().map(
				(c) =>
					({
						id: c.id,
						image: c.image,
						state: c.running ? "running" : "exited",
					}) as unknown as ContainerRecord,
			),
		],
	});
	remote.execStream =
		databases.execStream as unknown as MockRemote["execStream"];
	const servers = wireBackupServers(items, {
		db: rig.h.db,
		secrets: rig.h.secrets,
		clock,
		zone: () => rig.zone.value,
		jobs: rig.h.jobs,
		remote,
		dockerBackups: rig.service,
		restoredRoot,
		mirrorRoot,
	}) as ServersService;
	return {
		rig,
		items,
		servers,
		remote,
		databases,
		hostDir,
		mirrorRoot,
		restoredRoot,
		async addServer(input = {}) {
			const key = (
				await remote.scanHostKeys(input.address ?? "example.org", 22)
			)[0];
			const done = await servers.add({
				name: "example-server",
				address: "example.org",
				port: 22,
				user: "backup",
				trustedFingerprint: key?.fingerprint as never,
				projects: [],
				backupNow: false,
				...input,
			} as never);
			return { id: done.server.id, items: done.server.items };
		},
		async backup(itemId) {
			const { jobId } = await items.runNow(itemId);
			await rig.done(jobId);
			rig.h.now.value += 60_000;
			return jobId;
		},
		async close() {
			items.stop();
			await rig.close();
			rmSync(hostDir, { recursive: true, force: true });
			rmSync(remote.root, { recursive: true, force: true });
		},
	};
}
