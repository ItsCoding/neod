import { NeoError } from "@neo/shared";
import { RateLimiter } from "../auth/ratelimit.js";
import type { Auth } from "../auth/sessions.js";
import type { DropParts } from "../context.js";
import type { Db } from "../db/open.js";
import { readDropSettings } from "../settings/drop.js";
import type { StorageService } from "../storage/service.js";
import { type AddressSecrets, DropAddresses } from "./addresses.js";
import { DropCleanup } from "./cleanup.js";
import { DropDevices } from "./devices.js";
import { DropEvents } from "./events.js";
import {
	type DropDisks,
	SystemdPlacement,
	TargetResolver,
} from "./files/target.js";
import { DropItems } from "./items.js";
import { DropLinks } from "./links.js";
import { DropRooms } from "./rooms.js";
import { DropStorage } from "./storage.js";
import { DropUploads } from "./uploads.js";

export interface DropWiringDeps {
	db: Db;
	auth: Pick<Auth, "isActive">;
	/** The NAS shares; absent when the storage feature is off (a NAS target is then UNAVAILABLE). */
	storage?: Pick<StorageService, "ensureMounted" | "pathOf">;
	/** The data disks; absent: a target on one is UNAVAILABLE. */
	disks?: DropDisks;
	clock: () => number;
	/** neod's secret store, for the addresses of open links and rooms; without it none is kept. */
	secrets?: AddressSecrets;
	/** Why no upload is taken right now (neod is about to restart), or null. */
	held?: () => string | null;
	/** Where the local Drop folder is (`NEO_DROP_DIR`, default `/var/lib/neo/drop`). */
	root?: string;
	/** Tests point this at a file that does (not) exist. */
	stateLockConf?: string;
	/**
	 * Production: the file process is the confined `neo-drop-files` unit, restarted through `restart`. Absent (dev, tests): the
	 * same file server runs inside neo.
	 */
	files?: { runDir?: string; restart: () => Promise<void> };
	/** Told after each whole download of a link. */
	onDownloaded?: (link: { id: string; title: string }) => void;
	/** Parts a test supplies instead. */
	override?: Partial<DropParts>;
	/** Where a failed clean-up says so. */
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

const noNas: Pick<StorageService, "ensureMounted" | "pathOf"> = {
	ensureMounted: async () => {
		throw new NeoError("UNAVAILABLE", "NAS shares are not available");
	},
	pathOf: () => {
		throw new NeoError("UNAVAILABLE", "NAS shares are not available");
	},
};

/** The Drop module's parts, put together in one place; `app.ts` calls this once. */
export function createDrop(deps: DropWiringDeps): DropParts {
	const events = deps.override?.events ?? new DropEvents();
	const settings = () => readDropSettings(deps.db);
	const nas = deps.storage ?? noNas;
	const storage =
		deps.override?.storage ??
		new DropStorage({
			db: deps.db,
			settings,
			storage: nas,
			disks: deps.disks,
			log: deps.log,
			localRoot: deps.root,
			stateLockConf: deps.stateLockConf,
			files: deps.files
				? new SystemdPlacement({
						resolver: new TargetResolver({
							settings,
							storage: nas,
							disks: deps.disks,
							log: deps.log,
							localRoot: deps.root,
							stateLockConf: deps.stateLockConf,
						}),
						runDir: deps.files.runDir,
						restart: deps.files.restart,
					})
				: undefined,
			clock: deps.clock,
		});
	const uploads =
		deps.override?.uploads ??
		new DropUploads({
			db: deps.db,
			storage,
			events,
			clock: deps.clock,
			log: deps.log,
			held: deps.held,
		});
	const devices =
		deps.override?.devices ??
		new DropDevices({
			db: deps.db,
			events,
			isActive: (id) => deps.auth.isActive(id),
			clock: deps.clock,
		});
	const items =
		deps.override?.items ??
		new DropItems({
			db: deps.db,
			storage,
			events,
			clock: deps.clock,
			sendsOf: (ids) => devices.sendsOf(ids),
		});
	// One password limit for everything a guest can open: the tries of an address are counted over links and rooms together.
	const limiter = new RateLimiter(5, 15 * 60 * 1000);
	const targetLimiter = new RateLimiter(5, 15 * 60 * 1000);
	const addresses = new DropAddresses(deps.secrets);
	/** An expired guest item stays while an open link hands it out or a send to a device waits for it. */
	const keeps = (itemId: string): boolean =>
		links.handsOut(itemId) || devices.waitsFor(itemId);
	const links =
		deps.override?.links ??
		new DropLinks({
			db: deps.db,
			items,
			uploads,
			settings,
			clock: deps.clock,
			limiter,
			linkLimiter: targetLimiter,
			log: deps.log,
			events,
			addresses,
			onDownloaded: deps.onDownloaded,
		});
	const rooms =
		deps.override?.rooms ??
		new DropRooms({
			db: deps.db,
			items,
			uploads,
			events,
			settings,
			clock: deps.clock,
			limiter,
			roomLimiter: targetLimiter,
			log: deps.log,
			addresses,
			keeps,
		});
	const cleanup =
		deps.override?.cleanup ??
		new DropCleanup({
			before: (now) => {
				rooms.holdEnded(now);
				links.holdEnded(now);
			},
			keeps,
			hooks: [
				{
					name: "guest uploads",
					run: async () => {
						await uploads.releaseIdle();
						return 0;
					},
				},
				{ name: "frozen copies", run: () => links.sweepFrozen() },
				{ name: "rooms", run: (now) => rooms.sweep(now) },
				{
					name: "ended",
					run: async (now) =>
						links.forgetEnded(now) + (await rooms.forgetEnded(now)),
				},
				{
					name: "addresses",
					run: async () => links.sweepAddresses() + rooms.sweepAddresses(),
				},
			],
			db: deps.db,
			storage,
			items,
			uploads,
			isActive: (id) => deps.auth.isActive(id),
			clock: deps.clock,
			log: deps.log,
		});
	return { events, storage, uploads, items, devices, cleanup, links, rooms };
}
