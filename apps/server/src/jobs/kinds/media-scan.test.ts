import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	jobCtx,
	mediaRig,
	probedPath,
	probeResponder,
} from "../../media/test-support.js";
import { createMediaScanJob, MediaScanParams } from "./media-scan.js";

let root: string;
let outside: string;
const rigs: Array<() => void> = [];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-scan-"));
	outside = mkdtempSync(join(tmpdir(), "neo-scan-out-"));
});
afterEach(() => {
	for (const c of rigs.splice(0)) c();
	rmSync(root, { recursive: true, force: true });
	rmSync(outside, { recursive: true, force: true });
});

const big = (path: string, bytes = 2 * 1024 * 1024) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, "");
	truncateSync(path, bytes);
};

function tree() {
	big(join(root, "Dune (2021)", "Dune (2021).mkv"));
	big(join(root, "Dune (2021)", "Dune (2021) - TV.mkv"));
	big(join(root, "Loose Movie.mkv"));
	big(join(root, "Plays (2020)", "Plays (2020).mkv"));
	big(join(root, "Refused (2019)", "Refused (2019).mkv"));
	// things the scan must skip
	big(join(root, ".hidden.mkv"));
	big(join(root, "Other (2018)", "Other (2018).mkv.part"));
	big(join(root, "Other (2018)", ".Other (2018) - TV.mkv"));
	big(join(root, "Notes", "readme.txt"));
	writeFileSync(join(root, "tiny.mkv"), "0123456789");
	big(join(outside, "Elsewhere.mkv"));
	symlinkSync(join(outside, "Elsewhere.mkv"), join(root, "Link.mkv"));
	symlinkSync(outside, join(root, "LinkedFolder"));
}

const FIXTURES: Record<string, string> = {
	"Dune (2021)/Dune (2021).mkv": "av1-hdr10",
	"Loose Movie.mkv": "audio-truehd",
	"Plays (2020)/Plays (2020).mkv": "h264-8bit",
	"Refused (2019)/Refused (2019).mkv": "hevc-dv5",
};

function setup(binds = [root]) {
	const r = mediaRig({ binds });
	rigs.push(r.close);
	r.respond(probeResponder(FIXTURES));
	const job = createMediaScanJob(() => r.deps);
	const run = (stack = "jellyfin") => {
		const c = jobCtx(MediaScanParams.parse({ stack }));
		return { ...c, done: job.run(c.ctx as never) };
	};
	const probes = () =>
		r.calls.map(probedPath).filter((p): p is string => p !== null);
	return { ...r, job, run, probes };
}

describe("MediaScanParams", () => {
	test("a stack name and nothing else", () => {
		expect(MediaScanParams.safeParse({ stack: "jellyfin" }).success).toBe(true);
		expect(MediaScanParams.safeParse({ stack: "Bad Name" }).success).toBe(
			false,
		);
		expect(MediaScanParams.safeParse({ stack: "jellyfin", x: 1 }).success).toBe(
			false,
		);
		expect(MediaScanParams.safeParse({}).success).toBe(false);
	});
});

describe("media.scan", () => {
	test("lists, probes and stores the movies; skips links, hidden files, .part files and tiny files; TV versions get no row", async () => {
		tree();
		const t = setup();
		const result = await t.run().done;
		expect(t.probes().sort()).toEqual(Object.keys(FIXTURES).sort());
		const rows = t.store.list("jellyfin");
		expect(rows.map((r) => [r.relPath, r.status, r.verdict.kind])).toEqual([
			["Dune (2021)/Dune (2021).mkv", "done", "video"],
			["Loose Movie.mkv", "needs", "audio"],
			["Plays (2020)/Plays (2020).mkv", "plays", "plays"],
			["Refused (2019)/Refused (2019).mkv", "refused", "refused"],
		]);
		expect(rows[0]).toMatchObject({ bindHost: root, size: 2 * 1024 * 1024 });
		expect(result).toMatchObject({ files: 4, probed: 4, unreadable: 0 });
	});

	test("the probe containers: read-only /media, the service's image and user, no network, no device, labelled", async () => {
		tree();
		const t = setup();
		await t.run().done;
		const spec = t.calls.find((c) => probedPath(c) === "Loose Movie.mkv");
		expect(spec).toMatchObject({
			image: t.svc.image,
			entrypoint: "/usr/lib/jellyfin-ffmpeg/ffprobe",
			user: "1000:1000",
			network: "none",
			mounts: [
				{ source: root, target: "/media", readOnly: true, type: "bind" },
			],
			labels: { "dev.neo.media": "1", "dev.neo.job": "jobaaaaaaaaa" },
		});
		expect(spec?.devices).toBeUndefined();
		expect(spec?.groupAdd).toBeUndefined();
		expect(spec?.args.at(-1)).toBe("/media/Loose Movie.mkv");
	});

	test("a second scan with nothing changed probes nothing", async () => {
		tree();
		const t = setup();
		await t.run().done;
		t.calls.length = 0;
		const result = await t.run().done;
		expect(t.calls).toHaveLength(0);
		expect(result).toMatchObject({ files: 4, probed: 0 });
		expect(t.store.list("jellyfin")).toHaveLength(4);
	});

	test("a changed file is probed again, a removed file drops its row", async () => {
		tree();
		const t = setup();
		await t.run().done;
		t.calls.length = 0;
		const loose = join(root, "Loose Movie.mkv");
		utimesSync(loose, new Date(), new Date(Date.now() + 60_000));
		rmSync(join(root, "Plays (2020)"), { recursive: true });
		const result = await t.run().done;
		expect(t.probes()).toEqual(["Loose Movie.mkv"]);
		expect(result).toMatchObject({ removed: 1 });
		expect(t.store.list("jellyfin").map((r) => r.relPath)).not.toContain(
			"Plays (2020)/Plays (2020).mkv",
		);
	});

	test("a TV version that appears or disappears changes the status without a probe", async () => {
		tree();
		const t = setup();
		await t.run().done;
		const dune = () =>
			t.store.list("jellyfin").find((r) => r.relPath.startsWith("Dune"));
		expect(dune()?.status).toBe("done");
		rmSync(join(root, "Dune (2021)", "Dune (2021) - TV.mkv"));
		t.calls.length = 0;
		await t.run().done;
		expect(t.calls).toHaveLength(0);
		expect(dune()?.status).toBe("needs");
		// a loose movie's TV version is named after the movie itself
		big(join(root, "Loose Movie - TV.mkv"));
		await t.run().done;
		expect(
			t.store.list("jellyfin").find((r) => r.relPath === "Loose Movie.mkv")
				?.status,
		).toBe("done");
		expect(t.store.list("jellyfin")).toHaveLength(4);
	});

	test("a failed row stays failed until its TV version appears", async () => {
		tree();
		const t = setup();
		await t.run().done;
		const loose = t.store
			.list("jellyfin")
			.find((r) => r.relPath === "Loose Movie.mkv");
		t.store.update(loose?.id ?? "", { status: "failed", statusDetail: "boom" });
		await t.run().done;
		expect(t.store.get(loose?.id ?? "")).toMatchObject({
			status: "failed",
			statusDetail: "boom",
		});
	});

	test("queued and converting rows are left alone by a rescan", async () => {
		tree();
		const t = setup();
		await t.run().done;
		const loose = t.store
			.list("jellyfin")
			.find((r) => r.relPath === "Loose Movie.mkv");
		t.store.queue([loose?.id ?? ""]);
		utimesSync(
			join(root, "Loose Movie.mkv"),
			new Date(),
			new Date(Date.now() + 60_000),
		);
		await t.run().done;
		expect(t.store.get(loose?.id ?? "")?.status).toBe("queued");
	});

	test("a file that cannot be probed is logged and skipped, the scan goes on", async () => {
		tree();
		const t = setup();
		t.respond((spec) =>
			probedPath(spec) === "Loose Movie.mkv"
				? { code: 1, lines: ["Invalid data found when processing input"] }
				: probeResponder(FIXTURES)(spec),
		);
		const c = t.run();
		const result = await c.done;
		expect(result).toMatchObject({ files: 4, probed: 4, unreadable: 1 });
		expect(t.store.list("jellyfin")).toHaveLength(3);
		expect(
			c.logs.some(
				(l) => l.includes("Loose Movie.mkv") && l.includes("not probed"),
			),
		).toBe(true);
	});

	test("progress counts files probed over files to probe", async () => {
		tree();
		const t = setup();
		const c = t.run();
		await c.done;
		const last = c.progress.at(-1);
		expect(last?.percent).toBe(100);
		expect(c.progress.some((p) => p.message === "Probed 2 of 4 files")).toBe(
			true,
		);
		expect(c.steps).toEqual([
			[0, "running"],
			[0, "done"],
			[1, "running"],
			[1, "done"],
			[2, "running"],
			[2, "done"],
		]);
	});

	test("no more than four probes run at once", async () => {
		for (let i = 0; i < 12; i++) big(join(root, `M${i}`, `M${i}.mkv`));
		const t = setup();
		let running = 0;
		let peak = 0;
		t.respond(async (spec) => {
			if (probedPath(spec) === null) return {};
			running += 1;
			peak = Math.max(peak, running);
			await new Promise((r) => setTimeout(r, 5));
			running -= 1;
			return probeResponder({})(spec);
		});
		await t.run().done;
		expect(peak).toBeGreaterThan(1);
		expect(peak).toBeLessThanOrEqual(4);
		expect(t.store.list("jellyfin")).toHaveLength(12);
	});

	test("an unreadable bind keeps its rows; a bind the stack no longer has loses them", async () => {
		tree();
		const t = setup();
		await t.run().done;
		const gone = join(root, "missing-bind");
		t.svc.mediaBinds = [
			{ host: root, container: "/media", readOnly: false },
			{ host: gone, container: "/x", readOnly: false },
		];
		await t.run().done;
		expect(t.store.list("jellyfin")).toHaveLength(4);
		t.svc.mediaBinds = [{ host: gone, container: "/x", readOnly: false }];
		await expect(t.run().done).rejects.toThrow(/none of the media folders/);
		expect(t.store.list("jellyfin")).toHaveLength(4);
		const other = mkdtempSync(join(tmpdir(), "neo-scan-other-"));
		try {
			t.svc.mediaBinds = [{ host: other, container: "/x", readOnly: false }];
			await t.run().done;
			expect(t.store.list("jellyfin")).toHaveLength(0);
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	});

	test("a stack without Jellyfin and a Jellyfin without media folders fail with a reason", async () => {
		const t = setup([]);
		await expect(t.run("web").done).rejects.toThrow(/no Jellyfin service/);
		await expect(t.run().done).rejects.toThrow(/no media folder/);
	});

	test("Stop ends the scan without pruning", async () => {
		tree();
		const t = setup();
		await t.run().done;
		const c = jobCtx(MediaScanParams.parse({ stack: "jellyfin" }));
		c.controller.abort();
		await t.job.run(c.ctx as never);
		expect(t.store.list("jellyfin")).toHaveLength(4);
	});
});
