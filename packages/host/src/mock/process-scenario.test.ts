import {
	ProcFilesResult,
	ProcSampleResult,
	ProcSocketsResult,
} from "@neo/shared";
import { expect, test } from "vitest";
import { createProcessScenario } from "./process-scenario.js";

test("the scripted scene: counters only rise, immich reads while it is busy and rests after", () => {
	let now = 1_700_000_000_000;
	const scene = createProcessScenario(() => now);
	const immich = () => {
		const out = ProcSampleResult.parse(scene.sample([4181]));
		const row = out.processes.find((p) => p.pid === 4181);
		if (!row?.io) throw new Error("no immich-server");
		return { read: row.io.readBytes, ticks: row.ticks, out };
	};
	const seen: string[] = [];
	const reads: number[] = [];
	let before = immich();
	for (let second = 0; second < 180; second += 5) {
		seen.push(scene.phase());
		now += 5000;
		const after = immich();
		expect(after.read).toBeGreaterThanOrEqual(before.read);
		expect(after.ticks).toBeGreaterThanOrEqual(before.ticks);
		reads.push(after.read - before.read);
		before = after;
	}
	expect([...new Set(seen)]).toEqual(["busy", "unnamed", "requests", "idle"]);
	// 5 s of 12 MiB/s in the busy phase, nothing after it
	expect(reads[0]).toBe(60 * 1024 * 1024);
	expect(reads[15]).toBe(0);
	expect(before.out.details).toMatchObject([
		{ pid: 4181, command: "node /usr/src/app/server/dist/main.js" },
	]);
});

test("the files of the scene: immich reads and its position moves, nobody holds media in the unnamed phase", () => {
	let now = 1_700_000_000_000;
	const scene = createProcessScenario(() => now);
	const look = () =>
		ProcFilesResult.parse(scene.files(["photos", "media", "nothing"]));
	const busy = look();
	expect(busy.shares.map((s) => s.device)).toEqual(["0:41", "0:42", null]);
	const immich = (out: typeof busy) =>
		out.holders.find((h) => h.pid === 4181)?.files[0];
	expect(immich(busy)?.below).toBe("/2024/IMG_0412.HEIC");
	now += 5000;
	expect(immich(look())?.pos).toBeGreaterThan(immich(busy)?.pos ?? 0);
	// 30 s in: the unnamed phase, then the folder scan
	now += 25_000;
	expect(scene.phase()).toBe("unnamed");
	expect(look().holders).toEqual([]);
	now += 20_000;
	expect(scene.phase()).toBe("requests");
	expect(look().holders.map((h) => [h.pid, h.files[0]?.kind])).toEqual([
		[2650, "folder"],
		[5120, "file"],
	]);
});

test("the NFS tables of the scene: the three shares are mounted and their counters rise with the script", () => {
	let now = 1_700_000_000_000;
	const scene = createProcessScenario(() => now);
	const look = () => {
		const tables = scene.tables();
		const of = (name: string) => {
			const block =
				tables.mountstats
					.split(/^(?=device )/m)
					.find((b) => b.includes(` mounted on /mnt/neo/${name} `)) ?? "";
			const number = (after: RegExp) => Number(after.exec(block)?.[1] ?? 0);
			return {
				read: number(/bytes:\s+0 0 0 0 (\d+) /),
				list: number(/READDIRPLUS: (\d+)/),
				check: number(/GETATTR: (\d+)/),
			};
		};
		return { tables, photos: of("photos"), media: of("media") };
	};
	const first = look();
	expect(first.tables.shares).toEqual(["photos", "media", "backups"]);
	expect(first.tables.mountinfo).toContain(
		"0:41 / /mnt/neo/photos rw,relatime - nfs4 192.168.1.10:/volume1/photos",
	);
	// busy: immich and its machine learning read photos
	now += 5000;
	const busy = look();
	expect(busy.photos.read - first.photos.read).toBe(
		5 * (12 * 1024 * 1024 + 900 * 1024),
	);
	expect(busy.media).toEqual(first.media);
	// unnamed: media is read; requests: it is listed and checked, no bytes
	now += 25_000;
	const unnamed = look();
	now += 20_000;
	const requests = look();
	now += 5000;
	const later = look();
	expect(unnamed.media.read).toBeLessThan(requests.media.read);
	expect(later.media.read).toBe(requests.media.read);
	expect(later.media.list).toBeGreaterThan(requests.media.list);
	expect(later.media.check).toBeGreaterThan(requests.media.check);
});

test("the sockets of the scene: host programs have some, the NFS connection is nobody's", () => {
	let now = 1_700_000_000_000;
	const scene = createProcessScenario(() => now);
	const nas = ["192.168.1.10"];
	const first = scene.tcp(nas);
	const inodes = first.sockets.map((s) => s.inode);
	const owned = ProcSocketsResult.parse(scene.sockets(inodes)).found;
	const kernel = first.sockets.filter((s) => s.nas);
	expect(kernel).toHaveLength(1);
	expect(owned.map((o) => o.inode).sort()).toEqual(
		inodes.filter((i) => i !== kernel[0]?.inode).sort(),
	);
	const running = scene.sample([]).processes;
	for (const o of owned)
		expect(running).toContainEqual(
			expect.objectContaining({ pid: o.pid, startTime: o.startTime }),
		);
	// asked about one, it says nothing of the others
	expect(scene.sockets([inodes[0] ?? 0]).found).toHaveLength(1);
	// another NAS: nothing of the scene is its connection
	expect(scene.tcp(["192.168.1.11"]).sockets.filter((s) => s.nas)).toEqual([]);

	// busy: the NFS connection receives what photos is read at
	now += 5000;
	const busy = scene.tcp(nas);
	const received = (look: typeof first) =>
		look.sockets.find((s) => s.nas)?.received ?? 0;
	expect(received(busy) - received(first)).toBe(
		5 * (12 * 1024 * 1024 + 900 * 1024),
	);
	for (const [i, s] of busy.sockets.entries()) {
		expect(s.received).toBeGreaterThanOrEqual(first.sockets[i]?.received ?? 0);
		expect(s.sent).toBeGreaterThan(first.sockets[i]?.sent ?? 0);
	}
});
