import { type MockDriveScenario, mockDriveHistory } from "@neo/host";
import type { DiskAppKind } from "@neo/shared";
import { hostZone } from "../backups/time.js";
import { MOCK_BOX_ID } from "../boxes/mock.js";
import type { Db } from "../db/open.js";
import { diskAppDay } from "../db/schema.js";
import { dayKey, shiftDay } from "./days.js";

// What the apps of the mock host and of the mock second box wrote and read before today, for Activity > Disk use: about what
// their drives got (`mockDriveHistory`), split by the fixed shares below. All numbers are invented.

/** Kind, app, share of the writes, share of the reads, parts with their shares of both. */
type MockApp = [
	DiskAppKind,
	string,
	number,
	number,
	...[string, number, number][],
];

const LOCAL: MockApp[] = [
	["machine", "dev-debian-01", 0.31, 0.19],
	[
		"stack",
		"immich",
		0.23,
		0.43,
		["immich_postgres", 0.55, 0.22],
		["immich_server", 0.27, 0.46],
		["immich_machine_learning", 0.14, 0.3],
		["immich_redis", 0.04, 0.02],
	],
	[
		"panel",
		"neod",
		0.125,
		0.05,
		["neo", 0.78, 0.7],
		["neo-helper", 0.12, 0.2],
		["neo-caddy", 0.1, 0.1],
	],
	[
		"stack",
		"nextcloud",
		0.085,
		0.02,
		["nextcloud-app-1", 0.3, 0.55],
		["nextcloud-db-1", 0.68, 0.42],
		["nextcloud-redis-1", 0.02, 0.03],
	],
	["program", "systemd-journald", 0.07, 0.005],
	[
		"stack",
		"jellyfin",
		0.055,
		0.24,
		["jellyfin", 0.97, 0.95],
		["vaapi-helper", 0.03, 0.05],
	],
	["ended", "", 0.04, 0.01],
	[
		"stack",
		"vaultwarden",
		0.03,
		0.015,
		["vaultwarden-vaultwarden-1", 0.8, 0.6],
		["vaultwarden-caddy-1", 0.2, 0.4],
	],
	["program", "smbd", 0.025, 0.015],
	["system", "", 0.02, 0.005],
	["machine", "win11-desktop", 0.01, 0.02],
];

const SECOND: MockApp[] = [
	["machine", "media-server", 0.71, 0.63],
	[
		"stack",
		"uptime",
		0.12,
		0.18,
		["uptime-web-1", 0.75, 0.7],
		["uptime-whoami-1", 0.25, 0.3],
	],
	["panel", "neod", 0.08, 0.11, ["neo", 0.8, 0.7], ["neo-helper", 0.2, 0.3]],
	["ended", "", 0.04, 0.05],
	["program", "systemd-journald", 0.03, 0.01],
	["system", "", 0.02, 0.02],
];

/** Services that next to nothing comes from: the page folds them. */
const TINY = [
	"chrony",
	"cron",
	"dbus",
	"systemd-logind",
	"systemd-networkd",
	"systemd-resolved",
];

/** A container that was removed: its days stay, under the name it had. */
const GONE = { app: "old-transcoder", from: 9, to: 15, bytes: 3e9 };

/**
 * Does nothing unless the host is the mock one, when there are rows already, or with `fresh` (`NEO_MOCK_DISK_USE=fresh`: the
 * page as it is right after the install).
 */
export function seedMockDiskApps(
	db: Db,
	o: {
		host: string;
		scenario: MockDriveScenario;
		/** The mock second box is there (`NEO_MOCK_BOX=1`). */
		secondBox: boolean;
		now: number;
		fresh?: boolean;
	},
): void {
	if (o.host !== "mock" || o.fresh) return;
	if (db.select().from(diskAppDay).limit(1).get()) return;
	const today = dayKey(o.now, hostZone());
	const history = mockDriveHistory(o.scenario);
	db.transaction((tx) => {
		for (const [box, where, apps] of [
			["local", "local", LOCAL],
			[MOCK_BOX_ID, "second", SECOND],
		] as const) {
			if (where === "second" && !o.secondBox) continue;
			const drives = history.filter((h) => h.box === where);
			const count = Math.max(...drives.map((h) => h.days.length));
			for (let i = 0; i < count; i++) {
				const day = shiftDay(today, -(i + 1));
				const add = (
					appKind: DiskAppKind,
					app: string,
					part: string,
					writeBytes: number,
					readBytes: number,
				) =>
					tx
						.insert(diskAppDay)
						.values({
							box,
							day,
							appKind,
							app,
							part,
							writeBytes: Math.round(writeBytes),
							readBytes: Math.round(readBytes),
						})
						.run();
				let written = drives.reduce((sum, h) => sum + (h.days[i] ?? 0), 0);
				const read = written * 0.4;
				if (where === "local" && i >= GONE.from && i < GONE.to) {
					add("container", GONE.app, "", GONE.bytes, GONE.bytes / 2);
					written -= GONE.bytes;
				}
				// the worn drive's situation: the build machine writes four fifths
				const most = o.scenario === "worn" && where === "local";
				const rest = apps.slice(1).reduce((sum, a) => sum + a[2], 0);
				apps.forEach(([kind, app, w, r, ...parts], at) => {
					const share = most ? (at === 0 ? 0.8 : (w / rest) * 0.2) : w;
					if (parts.length === 0) add(kind, app, "", written * share, read * r);
					for (const [part, pw, pr] of parts)
						add(kind, app, part, written * share * pw, read * r * pr);
				});
				for (const unit of TINY) add("program", unit, "", 1e6, 5e5);
			}
		}
	});
}
