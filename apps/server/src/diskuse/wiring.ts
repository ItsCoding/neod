import type { HostDrivers } from "@neo/host";
import { type BoxId, NeoError } from "@neo/shared";
import type { BoxService } from "../boxes/service.js";
import type { Db } from "../db/open.js";
import { listDrives } from "../disk/drives.js";
import { type BoxSource, DiskUseService } from "./service.js";

// Where the counting gets its numbers: this box from the host drivers (no root; the drive list from the helper), a box over its
// connection. `app.ts` makes it once, always (also without the feature `activity`: the days are there when it is switched on).

const HELPER_TIMEOUT_MS = 30_000;

export interface DiskUseWiringDeps {
	db: Db;
	host: Pick<HostDrivers, "activity" | "docker" | "dockers" | "helper">;
	/** Without it only this server is counted, and no box's rows are removed. */
	boxes?: Pick<BoxService, "list" | "connection" | "onChange"> | undefined;
	clock: () => number;
	log(line: string): void;
	onError(what: string, error: unknown): void;
}

export interface DiskUse {
	service: DiskUseService;
	start(): void;
	stop(): void;
}

export function createDiskUse(deps: DiskUseWiringDeps): DiskUse {
	const { host, boxes } = deps;
	const local: BoxSource = {
		counters: () => host.activity.diskCounters(),
		drives: () => listDrives(host.helper),
		containers: () => host.docker.containers({ all: true }),
	};
	const remote = (id: string): BoxSource => {
		const connection = () => {
			if (!boxes) throw new NeoError("UNAVAILABLE", "There are no other boxes");
			return boxes.connection(id);
		};
		return {
			counters: async () => await connection().request("disk.counters", {}),
			drives: async () =>
				await connection().call(
					"helper.call",
					{ op: "disk.drives", args: {} },
					{ signal: AbortSignal.timeout(HELPER_TIMEOUT_MS) },
				),
			// async: a box whose Docker is not attached throws from `on`
			containers: async () =>
				await host.dockers.on(id as BoxId).containers({ all: true }),
		};
	};
	const service = new DiskUseService({
		db: deps.db,
		source: (id) => (id === "local" ? local : remote(id)),
		boxes: () =>
			boxes
				? boxes.list().map((b) => ({ id: b.id, online: b.link === "online" }))
				: [{ id: "local", online: true }],
		removes: boxes !== undefined,
		clock: deps.clock,
		log: deps.log,
		onError: deps.onError,
	});
	let off: (() => void) | undefined;
	return {
		service,
		start() {
			service.start();
			off = boxes?.onChange(() => service.boxesChanged());
		},
		stop() {
			off?.();
			service.stop();
		},
	};
}
