import "@/test/locale-en-gb";
import { describe, expect, it } from "vitest";
import { file, IMMICH, KB, MB, NFS, PG1, proc } from "./fixtures";
import {
	APP_KIND,
	appLabel,
	chipText,
	cpuText,
	detailFiles,
	fileLine,
	networkLine,
	rateText,
	runningSince,
	sizeText,
} from "./texts";

describe("numbers", () => {
	it.each([
		[0, "–"],
		[499, "–"],
		[500, "500 B/s"],
		[8 * KB, "8 kB/s"],
		[310 * KB, "310 kB/s"],
		[1.1 * MB, "1.1 MB/s"],
		[12.4 * MB, "12.4 MB/s"],
		[12 * MB, "12 MB/s"],
		[140 * MB, "140 MB/s"],
	])("a rate of %s is %s", (value, text) => {
		expect(rateText(value)).toBe(text);
	});

	it("a size keeps one decimal", () => {
		expect(sizeText(9 * MB)).toBe("9.0 MB");
		expect(sizeText(4_100 * MB)).toBe("4.1 GB");
	});

	it("CPU below what a decimal shows is unknown-looking, never 0.0%", () => {
		expect(cpuText(0.02)).toBe("–");
		expect(cpuText(115.1)).toBe("115.1%");
	});
});

it("counts files or folders on a chip", () => {
	expect(chipText({ share: "photos", count: 12, folders: false })).toBe(
		"photos · 12 files",
	);
	expect(chipText({ share: "media", count: 1, folders: true })).toBe(
		"media · 1 folder",
	);
});

describe("a file line", () => {
	it("is share and path, In use when its position moved", () => {
		expect(
			fileLine(
				file({ inside: "/app/x.HEIC", movedBytes: 24 * MB }),
				"photos",
				"likely",
			),
		).toEqual({
			head: "photos › /2024/IMG_0412.HEIC",
			inUse:
				"Its read or write position moved 24 MB since the last look. Reads from memory count here too.",
			sub: "inside the app as /app/x.HEIC",
		});
	});

	it("says no In use for a holder that is only open, or for a file that did not move", () => {
		expect(
			fileLine(file({ movedBytes: MB }), "photos", "open").inUse,
		).toBeNull();
		expect(
			fileLine(file({ movedBytes: 0 }), "photos", "likely").inUse,
		).toBeNull();
		expect(
			fileLine(file({ movedBytes: null }), "photos", "possible").inUse,
		).toBeNull();
	});

	it("says folder, also for a working folder, joined with the rest", () => {
		expect(
			fileLine(
				file({ kind: "folder", path: "/2024", inside: "/u/2024" }),
				"photos",
				"open",
			).sub,
		).toBe("folder · inside the app as /u/2024");
		expect(fileLine(file({ kind: "cwd" }), "photos", "open").sub).toBe(
			"folder",
		);
	});

	it("an unmapped file is shown as the app sees it", () => {
		expect(
			fileLine(file({ path: "/srv/beach.mov", place: "app" }), "media", "open"),
		).toEqual({
			head: "media: /srv/beach.mov",
			inUse: null,
			sub: "the path as the app sees it; its place inside the share is not known",
		});
	});

	it("a deleted file has no name", () => {
		expect(
			fileLine(file({ path: null, deleted: true }), "photos", "likely"),
		).toEqual({
			head: "photos › (deleted)",
			inUse: null,
			sub: "deleted while still open; the NAS no longer tells its name",
		});
	});

	it("at most 5 files, and the rest counted, over all shares", () => {
		const two = [
			...IMMICH.nas,
			{
				share: "media",
				certainty: "open" as const,
				folders: false,
				more: 1,
				files: [file(), file({ path: "/b" })],
			},
		];
		const { lines, more } = detailFiles(two);
		expect(lines).toHaveLength(5);
		expect(more).toBe(10);
	});
});

describe("the network line of the details", () => {
	it("gives the rates, TCP only for a program of the host", () => {
		expect(networkLine(IMMICH)).toBe("Network: ↓ 42 kB/s ↑ 1.1 MB/s");
		expect(
			networkLine(
				proc({
					pid: 1,
					name: "node",
					net: { rxBps: 6 * KB, txBps: 100, basis: "tcp" },
				}),
			),
		).toBe("Network: ↓ 6 kB/s ↑ – · TCP only");
		expect(networkLine(NFS)).toBe("Network: ↓ 12.3 MB/s ↑ 180 kB/s");
	});

	it("is the shared-network sentence for a process that shares it, and – when unknown", () => {
		expect(networkLine(PG1)).toBe(
			"This process shares its network with 2 others in immich › database. Turn on Group by app to see it.",
		);
		expect(networkLine(proc({ pid: 1, name: "p" }))).toBe("Network: –");
	});
});

describe("the app of a program that was never described", () => {
	it("is – , for the history that has such", () => {
		const unknown = { kind: "unknown" as const, name: "", service: null };
		expect(appLabel(unknown)).toBe("–");
		expect(APP_KIND[unknown.kind]).toBe("–");
	});
});

describe("running since", () => {
	const now = new Date(2026, 11, 23, 14, 0).getTime();

	it("says today with the time", () => {
		expect(runningSince(new Date(2026, 11, 23, 8, 12).getTime(), now)).toMatch(
			/^today 0?8:12/,
		);
	});

	it("says the day before that", () => {
		const text = runningSince(new Date(2026, 11, 21, 22, 4).getTime(), now);
		expect(text).toMatch(/Mon/);
		expect(text).toMatch(/21/);
		expect(text).toMatch(/Dec/);
		expect(text).toMatch(/04/);
	});

	it("is the host's clock, not the browser's", () => {
		const at = Date.UTC(2026, 11, 22, 23, 30);
		const later = Date.UTC(2026, 11, 23, 12, 0);
		expect(runningSince(at, later, "Asia/Tokyo")).toMatch(/^today 0?8:30/);
		expect(runningSince(at, later, "UTC")).toMatch(/Tue.*22.*(23:30|11:30)/);
	});

	it("is – when not known", () => {
		expect(runningSince(null, now)).toBe("–");
	});
});
