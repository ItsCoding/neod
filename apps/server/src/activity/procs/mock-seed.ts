import {
	type FeatureId,
	type HistoryNas,
	PROCESS_HISTORY_KEEP_MS,
} from "@neo/shared";
import type { Db } from "../../db/open.js";
import {
	processMinute,
	processRecorded,
	shareMinute,
} from "../../db/schema.js";
import { chunked } from "../tiers.js";
import type { ShareRow, UserRow } from "./history-store.js";

/**
 * Seven scripted days of process history for the mock host (development and e2e), so that the History part has something
 * to show: a backup every night, a library scan, uploads, a film, reads nobody can be named for, the shares away for a
 * while and a gap. Times of day are the server's local ones. The same days as in the approved mock. Never on a real host.
 */

const MINUTE_MS = 60_000;
const K = 1000;
const M = 1_000_000;

const share = (path: string) => ({ path, place: "share" as const });
const RESTIC_FILES = [
	"/neo-host/data/3f/3f9a1c07e4b2",
	"/neo-host/data/3f/3f07b2d91a6c",
	"/neo-host/index/8c41d0f2aa93",
	"/neo-host/locks/51e0aa7b0c2d",
	"/neo-host/snapshots/b7d3e910",
].map(share);
const PHOTO_FILES = [
	"/2024/IMG_0412.HEIC",
	"/2024/IMG_0413.HEIC",
	"/2024/IMG_0415.MOV",
	"/thumbs/3a/IMG_0412-preview.jpeg",
	"/2023/IMG_0101.JPG",
].map(share);
const LEARNING_FILES = ["/2024/IMG_0398.HEIC", "/2024/IMG_0412.HEIC"].map(
	share,
);
const FILM = [share("/Movies/Example Movie (2019)/Example Movie (2019).mkv")];

interface Program {
	appKind: UserRow["appKind"];
	app: string;
	service: string | null;
	program: string;
	processes?: number;
	command: string | null;
}

const stack = (app: string, service: string, program: string): Program => ({
	appKind: "stack",
	app,
	service,
	program,
	command: null,
});
const POSTGRES: Program = {
	...stack("immich", "database", "postgres"),
	processes: 8,
	command: "postgres",
};
const WEB01: Program = {
	appKind: "vm",
	app: "web-01",
	service: null,
	program: "qemu-system-x86",
	command: "qemu-system-x86_64",
};
const NEOD: Program = {
	appKind: "service",
	app: "neo",
	service: null,
	program: "node",
	command: "node dist/main.js",
};
const RESTIC: Program = {
	appKind: "host",
	app: "Host",
	service: null,
	program: "restic",
	command: "restic backup",
};
const IMMICH = stack("immich", "immich-server", "immich-server");
const LEARNING = stack("immich", "machine-learning", "python3");
const JELLYFIN = stack("jellyfin", "jellyfin", "jellyfin");
const CADDY: Program = {
	appKind: "service",
	app: "caddy",
	service: null,
	program: "caddy",
	command: "caddy run",
};

/** One minute of the script; rates are bytes a second. */
function minuteOf(at: number, i: number, today: number) {
	const time = new Date(at);
	const day = Math.round(
		(new Date(time.getFullYear(), time.getMonth(), time.getDate()).getTime() -
			today) /
			86_400_000,
	);
	const hm = time.getHours() * 60 + time.getMinutes();
	const between = (h1: number, m1: number, h2: number, m2: number) =>
		hm >= h1 * 60 + m1 && hm < h2 * 60 + m2;
	if (day === 0 && between(5, 40, 6, 20)) return null;

	const wobble = 1 + 0.22 * Math.sin(i * 0.77) + 0.12 * Math.sin(i * 0.23);
	const mounted = !(day === -1 && between(16, 0, 16, 35));
	const shares = new Map<string, ShareRow>(
		(mounted ? ["photos", "media", "backups"] : []).map((name) => [
			name,
			{
				share: name,
				readBytes: 0,
				writeBytes: 0,
				dataOps: 0,
				listOps: 0,
				checkOps: 1,
				neodChecks: 1,
				named: "nobody",
				partial: false,
			},
		]),
	);
	const users: UserRow[] = [];
	const user = (
		program: Program,
		read: number,
		write: number,
		net = 0,
		nas: HistoryNas | null = null,
	) =>
		users.push({
			...program,
			readBytes: Math.round(read * 60),
			writeBytes: Math.round(write * 60),
			netRxBytes: Math.round(net * 30),
			netTxBytes: Math.round(net * 30),
			cpuMs: 600,
			nas: nas && [nas],
		});
	const move = (
		name: string,
		read: number,
		write: number,
		named: ShareRow["named"] = "likely",
	) => {
		const row = shares.get(name);
		if (!row) return;
		row.readBytes += Math.round(read * 60);
		row.writeBytes += Math.round(write * 60);
		row.dataOps += Math.ceil((read + write) / (128 * K)) * 60;
		row.checkOps += 8;
		row.named = named;
	};
	const holds = (
		name: string,
		certainty: HistoryNas["certainty"],
		files: HistoryNas["files"],
		more = 0,
	): HistoryNas => ({ share: name, certainty, files, more });

	// local programs run whether the shares are there or not
	user(POSTGRES, 4 * K * wobble, 40 * K * wobble);
	user(WEB01, 6 * K, 70 * K * wobble, 24 * K);
	user(NEOD, 2 * K, 22 * K, 20 * K);
	let disk = 480 * K * wobble;
	if (mounted) {
		if (between(3, 0, 3, 24)) {
			move("backups", 170 * K * wobble, 9.4 * M * wobble);
			user(
				RESTIC,
				12.6 * M * wobble,
				9.6 * M * wobble,
				0,
				holds("backups", "likely", RESTIC_FILES, 212),
			);
			disk += 12.4 * M * wobble;
		}
		// a library scan moves no data and can still keep the NAS busy
		const media = shares.get("media");
		if (media && between(3, 10, 3, 14)) {
			media.listOps += 2400;
			media.checkOps += 5200;
			user(JELLYFIN, 0, 0, 4 * K, holds("media", "open", [share("/Movies")]));
		}
		const late = day === 0 && between(14, 21, 14, 30);
		if (
			late ||
			(day === 0 && between(12, 40, 12, 58)) ||
			(day < -1 && between(19, 30, 19, 38))
		) {
			move(
				"photos",
				(late ? 11.6 : 6.8) * M * wobble,
				late ? 0 : 2.9 * M * wobble,
			);
			user(
				IMMICH,
				12 * M * wobble,
				late ? 300 * K : 3 * M * wobble,
				1.1 * M * wobble,
				holds("photos", "likely", PHOTO_FILES, 34),
			);
			user(
				LEARNING,
				900 * K * wobble,
				0,
				0,
				holds("photos", "possible", LEARNING_FILES),
			);
			user(CADDY, 0, 0, 2.2 * M * wobble);
			disk += 700 * K * wobble;
		}
		if (day === -1 && between(20, 5, 21, 52)) {
			move("media", 1.5 * M * wobble, 0);
			user(
				JELLYFIN,
				1.5 * M * wobble,
				20 * K,
				1.6 * M * wobble,
				holds("media", "likely", FILM),
			);
		}
		if (
			(day === 0 && between(9, 16, 9, 27)) ||
			(day === -1 && between(17, 10, 17, 16)) ||
			(day < -2 && between(11, 5, 11, 9))
		)
			move("media", 3 * M * wobble, 0, "nobody");
		// once neod could not look at every process: nobody is named, and it is not the same as nobody
		const unseen = day === -3 && between(11, 5, 11, 9);
		const quiet = shares.get("media");
		if (quiet && unseen) quiet.partial = true;
	}
	return {
		shares: [...shares.values()],
		users,
		disk: Math.round(disk * 60),
		partial: [...shares.values()].some((row) => row.partial),
	};
}

/**
 * Fills the 7 days up to the running minute, which the recorder writes itself. Does nothing unless the host is the mock
 * one, nothing without the feature `activity` (names that nothing would show or prune), and nothing when there is a
 * history already.
 */
export function seedMockHistory(
	db: Db,
	{
		host,
		features,
		now,
	}: { host: string; features: readonly FeatureId[]; now: number },
): void {
	if (host !== "mock" || !features.includes("activity")) return;
	if (db.select().from(processRecorded).limit(1).get()) return;
	const end = now - (now % MINUTE_MS);
	const first = end - PROCESS_HISTORY_KEEP_MS + MINUTE_MS;
	const today = new Date(now);
	const midnight = new Date(
		today.getFullYear(),
		today.getMonth(),
		today.getDate(),
	).getTime();
	const minutes: (typeof processRecorded.$inferInsert)[] = [];
	const shares: (typeof shareMinute.$inferInsert)[] = [];
	const users: (typeof processMinute.$inferInsert)[] = [];
	for (let minute = first, i = 0; minute < end; minute += MINUTE_MS, i += 1) {
		const script = minuteOf(minute, i, midnight);
		if (!script) continue;
		minutes.push({
			minute,
			seconds: 60,
			shareSeconds: 60,
			processSeconds: 60,
			processesPartial: script.partial,
			diskBytes: script.disk,
		});
		for (const row of script.shares) shares.push({ ...row, minute });
		for (const row of script.users) users.push({ ...row, minute });
	}
	db.transaction((tx) => {
		for (const slice of chunked(minutes))
			tx.insert(processRecorded)
				.values([...slice])
				.run();
		for (const slice of chunked(shares))
			tx.insert(shareMinute)
				.values([...slice])
				.run();
		for (const slice of chunked(users))
			tx.insert(processMinute)
				.values([...slice])
				.run();
	});
}
