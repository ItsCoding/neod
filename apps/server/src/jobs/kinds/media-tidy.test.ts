import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { fixtureProbe } from "../../media/fixtures.js";
import { emulateFs, jobCtx, mediaRig } from "../../media/test-support.js";
import { verdictOf } from "../../media/tv-profile.js";
import { createMediaTidyJob, MediaTidyParams } from "./media-tidy.js";

let root: string;
const rigs: Array<() => void> = [];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-tidy-"));
});
afterEach(() => {
	for (const c of rigs.splice(0)) c();
	rmSync(root, { recursive: true, force: true });
});

function setup() {
	const r = mediaRig({ binds: [root] });
	rigs.push(r.close);
	r.respond((spec) => emulateFs(spec) ?? {});
	const job = createMediaTidyJob(() => r.deps);
	/** A loose movie (and sidecars) below `dir` of the bind, in the store. */
	const seed = (rel: string, sidecars: string[] = []) => {
		const abs = join(root, rel);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, "");
		truncateSync(abs, 2 * 1024 * 1024);
		for (const s of sidecars) writeFileSync(join(dirname(abs), s), "s");
		const st = statSync(abs);
		const probe = fixtureProbe("audio-truehd");
		return r.store.upsert({
			stack: "jellyfin",
			bindHost: root,
			relPath: rel,
			size: st.size,
			mtimeMs: Math.floor(st.mtimeMs),
			probe,
			verdict: verdictOf(probe),
			status: "needs",
		});
	};
	const run = (items: string[]) => {
		const c = jobCtx(
			MediaTidyParams.parse({ stack: "jellyfin", items }),
			"tidyjobaaaaa",
		);
		return {
			...c,
			done: job.run(c.ctx as never) as Promise<{
				moved: { id: string; to: string }[];
				refused: { id: string; reason: string }[];
			}>,
		};
	};
	const mvCalls = () => r.calls.filter((c) => c.entrypoint === "/bin/mv");
	return { ...r, seed, run, mvCalls };
}

const ls = (dir: string) => readdirSync(dir).sort();

describe("MediaTidyParams", () => {
	test("a stack and 1 to 200 ids", () => {
		expect(
			MediaTidyParams.safeParse({ stack: "jellyfin", items: ["a"] }).success,
		).toBe(true);
		expect(
			MediaTidyParams.safeParse({ stack: "jellyfin", items: [] }).success,
		).toBe(false);
		expect(
			MediaTidyParams.safeParse({
				stack: "jellyfin",
				items: Array(201).fill("a"),
			}).success,
		).toBe(false);
	});
});

describe("media.tidy", () => {
	test("a loose movie and its sidecars move into a folder of their own; the row follows", async () => {
		const t = setup();
		const row = t.seed("Dune (2021).mkv", [
			"Dune (2021).en.srt",
			"Dune (2021).nfo",
			"Dune (2021)-poster.jpg",
			"Other.mkv",
			"Other.srt",
		]);
		const out = await t.run([row.id]).done;
		expect(ls(root)).toEqual(["Dune (2021)", "Other.mkv", "Other.srt"]);
		expect(ls(join(root, "Dune (2021)"))).toEqual(
			[
				"Dune (2021) en.srt".replace(" en", ".en"),
				"Dune (2021).mkv",
				"Dune (2021).nfo",
				"Dune (2021)-poster.jpg",
			].sort(),
		);
		expect(out.moved).toEqual([
			{ id: row.id, title: "Dune (2021)", to: "Dune (2021)/Dune (2021).mkv" },
		]);
		expect(t.store.get(row.id)?.relPath).toBe("Dune (2021)/Dune (2021).mkv");
		// the container: the movie's folder read-write at /work, as the service's user, no network, labelled
		const mv = t.mvCalls()[0];
		expect(mv).toMatchObject({
			user: "1000:1000",
			network: "none",
			image: t.svc.image,
			labels: { "dev.neo.media": "1", "dev.neo.job": "tidyjobaaaaa" },
			mounts: [
				{ source: root, target: "/work", readOnly: false, type: "bind" },
			],
		});
		expect(mv?.args).toEqual([
			"-n",
			"-T",
			"--",
			"/work/Dune (2021).mkv",
			"/work/Dune (2021)/Dune (2021).mkv",
		]);
		const mkdir = t.calls.find((c) => c.entrypoint === "/bin/mkdir");
		expect(mkdir?.args).toEqual(["--", "/work/Dune (2021)"]);
	});

	test("a loose movie's TV version moves along and keeps its name, which is the folder rule's name in the new folder", async () => {
		const t = setup();
		const row = t.seed("Dune (2021).mkv", [
			"Dune (2021) - TV.mkv",
			"Dune (2021).srt",
			"Arrival (2016) - TV.mkv",
		]);
		const out = await t.run([row.id]).done;
		expect(out.refused).toEqual([]);
		expect(ls(root)).toEqual(["Arrival (2016) - TV.mkv", "Dune (2021)"]);
		expect(ls(join(root, "Dune (2021)"))).toEqual([
			"Dune (2021) - TV.mkv",
			"Dune (2021).mkv",
			"Dune (2021).srt",
		]);
		expect(t.store.get(row.id)?.relPath).toBe("Dune (2021)/Dune (2021).mkv");
		expect(t.mvCalls().map((c) => c.args.slice(3))).toContainEqual([
			"/work/Dune (2021) - TV.mkv",
			"/work/Dune (2021)/Dune (2021) - TV.mkv",
		]);
	});

	test("a TV version that cannot move puts everything back", async () => {
		const t = setup();
		const row = t.seed("Dune (2021).mkv", ["Dune (2021) - TV.mkv"]);
		const base = emulateFs;
		t.respond((spec) =>
			spec.args.includes("/work/Dune (2021) - TV.mkv")
				? { code: 1, lines: ["mv: Permission denied"] }
				: (base(spec) ?? {}),
		);
		const out = await t.run([row.id]).done;
		expect(out.refused).toHaveLength(1);
		expect(ls(root)).toEqual(["Dune (2021) - TV.mkv", "Dune (2021).mkv"]);
		expect(t.store.get(row.id)?.relPath).toBe("Dune (2021).mkv");
	});

	test("a movie in a subfolder of the bind keeps its place below it", async () => {
		const t = setup();
		const row = t.seed("Action/Heat (1995).mkv");
		const out = await t.run([row.id]).done;
		expect(
			existsSync(join(root, "Action", "Heat (1995)", "Heat (1995).mkv")),
		).toBe(true);
		expect(out.moved[0]?.to).toBe("Action/Heat (1995)/Heat (1995).mkv");
		expect(
			t.calls.find((c) => c.entrypoint === "/bin/mkdir")?.mounts[0]?.source,
		).toBe(join(root, "Action"));
	});

	test("a target folder that exists refuses the movie before anything moves", async () => {
		const t = setup();
		const row = t.seed("Dune (2021).mkv");
		mkdirSync(join(root, "Dune (2021)"));
		const out = await t.run([row.id]).done;
		expect(out.refused).toEqual([
			{
				id: row.id,
				title: "Dune (2021)",
				reason: expect.stringMatching(/already exists/),
			},
		]);
		expect(t.calls).toHaveLength(0);
		expect(ls(root)).toEqual(["Dune (2021)", "Dune (2021).mkv"]);
	});

	test("a symlinked sidecar refuses the whole movie", async () => {
		const t = setup();
		const row = t.seed("Dune (2021).mkv", ["Dune (2021).nfo"]);
		symlinkSync("/etc/hosts", join(root, "Dune (2021).srt"));
		const out = await t.run([row.id]).done;
		expect(out.refused[0]?.reason).toMatch(/symbolic link/);
		expect(t.calls).toHaveLength(0);
		expect(ls(root)).toEqual([
			"Dune (2021).mkv",
			"Dune (2021).nfo",
			"Dune (2021).srt",
		]);
	});

	test("a failing third rename moves the files already moved back and removes the new folder", async () => {
		const t = setup();
		const row = t.seed("Dune (2021).mkv", [
			"Dune (2021).en.srt",
			"Dune (2021).nfo",
		]);
		let n = 0;
		t.respond((spec) => {
			if (
				spec.entrypoint === "/bin/mv" &&
				spec.args.includes("/work/Dune (2021)/Dune (2021).nfo")
			)
				return { code: 1, lines: ["mv: cannot move: Input/output error"] };
			if (spec.entrypoint === "/bin/mv") n += 1;
			return emulateFs(spec) ?? {};
		});
		const out = await t.run([row.id]).done;
		expect(out.moved).toEqual([]);
		expect(out.refused[0]?.reason).toMatch(
			/Input\/output error.*everything was moved back/,
		);
		expect(ls(root)).toEqual([
			"Dune (2021).en.srt",
			"Dune (2021).mkv",
			"Dune (2021).nfo",
		]);
		expect(t.store.get(row.id)?.relPath).toBe("Dune (2021).mkv");
		// two renames, then the same two back
		expect(n).toBe(4);
	});

	test("an mv that exits 0 without moving (the target appeared) is a failure that is rolled back", async () => {
		const t = setup();
		const row = t.seed("Dune (2021).mkv", ["Dune (2021).srt"]);
		t.respond((spec) => {
			// the second file's target shows up just before its rename: mv -n then does nothing
			if (
				spec.entrypoint === "/bin/mv" &&
				spec.args.includes("/work/Dune (2021)/Dune (2021).srt")
			)
				writeFileSync(
					join(root, "Dune (2021)", "Dune (2021).srt"),
					"someone else's",
				);
			return emulateFs(spec) ?? {};
		});
		const out = await t.run([row.id]).done;
		expect(out.refused[0]?.reason).toMatch(/was not moved/);
		expect(existsSync(join(root, "Dune (2021).mkv"))).toBe(true);
		expect(readFileOf(join(root, "Dune (2021)", "Dune (2021).srt"))).toBe(
			"someone else's",
		);
	});

	test("two items: one is refused, the other moves", async () => {
		const t = setup();
		const a = t.seed("A (2020).mkv");
		const b = t.seed("B (2020).mkv");
		mkdirSync(join(root, "A (2020)"));
		const out = await t.run([a.id, b.id]).done;
		expect(out.moved.map((m) => m.id)).toEqual([b.id]);
		expect(out.refused.map((m) => m.id)).toEqual([a.id]);
		expect(existsSync(join(root, "B (2020)", "B (2020).mkv"))).toBe(true);
	});

	test("a movie already in its own folder, a queued movie, an unknown id and a row of another stack are refused", async () => {
		const t = setup();
		const own = t.seed("Dune (2021)/Dune (2021).mkv");
		const queued = t.seed("Q (2020).mkv");
		t.store.queue([queued.id]);
		const foreign = t.store.upsert({
			...t.store.get(queued.id)!,
			stack: "other",
			relPath: "F.mkv",
			status: "needs",
		});
		const out = await t.run([own.id, queued.id, "nope", foreign.id]).done;
		expect(out.moved).toEqual([]);
		expect(out.refused.map((r) => r.reason)).toEqual([
			"that movie is not in this stack's list",
			"that movie is not in this stack's list",
			"it is already in its own folder",
			"it is queued or converting",
		]);
		expect(t.calls).toHaveLength(0);
	});

	test("a movie whose path passes through a link is refused", async () => {
		const t = setup();
		const outside = mkdtempSync(join(tmpdir(), "neo-tidy-out-"));
		try {
			writeFileSync(join(outside, "X (2020).mkv"), "x");
			symlinkSync(outside, join(root, "linked"));
			const st = statSync(join(outside, "X (2020).mkv"));
			const probe = fixtureProbe("audio-truehd");
			const row = t.store.upsert({
				stack: "jellyfin",
				bindHost: root,
				relPath: "linked/X (2020).mkv",
				size: st.size,
				mtimeMs: Math.floor(st.mtimeMs),
				probe,
				verdict: verdictOf(probe),
				status: "needs",
			});
			const out = await t.run([row.id]).done;
			expect(out.refused[0]?.reason).toMatch(/symbolic link/);
			expect(t.calls).toHaveLength(0);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});
});

import { readFileSync } from "node:fs";

const readFileOf = (p: string) => readFileSync(p, "utf8");
