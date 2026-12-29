import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash.js";

// Stage 72 builds the iCloud worker's image only when no image of an installed release is the one for this tag, and removes
// only images that no installed release names. The block runs here against a fake Docker (bin/fake-icloud-docker) that keeps a
// list of images; the ID of a build is sha256:...01, ...02, in the order of the builds.

const INSTALL = fileURLToPath(new URL("../../install/", import.meta.url));
const FAKE = fileURLToPath(new URL("./bin/", import.meta.url));
const stage = readFileSync(`${INSTALL}stages/72-docker.sh`, "utf8");
const from = stage.indexOf("# ---- the iCloud worker");
const block = stage.slice(
	from,
	stage.indexOf('if [ "$docker_changed" -eq 0 ]', from),
);
const base = mkdtempSync(join(tmpdir(), "neo-icloud-reuse-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const TAG = "0123456789ab";
const OLD = "ffffffffffff";
const id = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
const BUILT = id(1);

/** `[id, label ("-": none), name ("-": nameless)]` */
type Image = [string, string, string];
interface Setup {
	/** The releases that are installed: folder name to the tag and the ID they recorded. */
	releases: Record<string, { tag: string; id?: string }>;
	images: Image[];
	running?: string[];
	buildFails?: boolean;
}
const NOW = "9.9.9";

function install(setup: Setup) {
	const root = mkdtempSync(join(base, "case-"));
	for (const [version, release] of Object.entries({
		[NOW]: { tag: TAG },
		...setup.releases,
	})) {
		const dir = join(root, "opt/releases", version, "app/icloud");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "IMAGE_TAG"), `${release.tag}\n`);
		const given = (setup.releases[version] ?? release) as { id?: string };
		if (given.id) writeFileSync(join(dir, "IMAGE_ID"), `${given.id}\n`);
	}
	const state = join(root, "state");
	mkdirSync(state);
	writeFileSync(
		join(state, "images"),
		setup.images.map((i) => `${i.join(" ")}\n`).join(""),
	);
	if (setup.running)
		writeFileSync(join(state, "running"), setup.running.join("\n"));
	if (setup.buildFails) writeFileSync(join(state, "build-fails"), "");
	const bin = join(root, "bin");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "docker"),
		`#!/bin/sh\nexec '${TEST_BASH}' '${FAKE}fake-icloud-docker' "$@"\n`,
		{ mode: 0o755 },
	);
	return { root, state, bin };
}

function run(setup: Setup) {
	const { root, state, bin } = install(setup);
	const script = [
		"set -euo pipefail",
		`export PATH='${bin}':$PATH FAKE_ICLOUD_DIR='${state}'`,
		`NEO_OPT='${root}/opt' VERSION=${NOW}`,
		"docker_changed=0 docker_away=",
		'log() { echo "log $*"; }; warn() { echo "warn $*"; }; die() { echo "die $*"; exit 1; }',
		block,
		'echo "changed=$docker_changed"',
	].join("\n");
	const out = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
	expect(out.stderr).toBe("");
	const file = (name: string) =>
		existsSync(join(state, name))
			? readFileSync(join(state, name), "utf8")
			: "";
	const idFile = join(root, "opt/releases", NOW, "app/icloud/IMAGE_ID");
	return {
		out,
		recorded: existsSync(idFile) ? readFileSync(idFile, "utf8").trim() : null,
		builds: Number(file("builds") || 0),
		images: file("images")
			.split("\n")
			.filter(Boolean)
			.map((l) => l.split(" ") as Image),
		log: file("docker.log"),
	};
}
const names = (r: { images: Image[] }) =>
	[...new Set(r.images.map((i) => i[0]))].sort();

describe("stage 72: the iCloud worker's image is built only when it changed", () => {
	test("an image that a kept release recorded for this tag is reused, nothing is built", () => {
		const r = run({
			releases: { "9.0.0": { tag: TAG, id: id(0xa1) } },
			images: [[id(0xa1), TAG, `local/neo-icloud:${TAG}`]],
		});
		expect(r.out.stderr).toBe("");
		expect(r.recorded).toBe(id(0xa1));
		expect(r.builds).toBe(0);
		expect(r.log).not.toContain("build ");
		expect(r.out.stdout).toContain("not built again");
		expect(names(r)).toEqual([id(0xa1)]);
	});

	test("the same release run again reuses the image it recorded", () => {
		const r = run({
			releases: { [NOW]: { tag: TAG, id: id(0xa1) } },
			images: [[id(0xa1), TAG, `local/neo-icloud:${TAG}`]],
		});
		expect(r.builds).toBe(0);
		expect(r.recorded).toBe(id(0xa1));
		expect(r.out.stdout).toContain("changed=0");
	});

	test("a changed tag builds, with the label of the new tag, and keeps the image of the kept release", () => {
		const r = run({
			releases: { "9.0.0": { tag: OLD, id: id(0xa1) } },
			images: [[id(0xa1), OLD, `local/neo-icloud:${OLD}`]],
		});
		expect(r.builds).toBe(1);
		expect(r.recorded).toBe(BUILT);
		expect(r.log).toContain(`--label neo.icloud.tag=${TAG}`);
		expect(r.log).toContain("--iidfile");
		// the rollback target keeps its worker
		expect(names(r)).toEqual([id(0xa1), BUILT].sort());
		expect(r.out.stdout).toContain("changed=1");
	});

	test("an image that is gone is built again", () => {
		const r = run({
			releases: { "9.0.0": { tag: TAG, id: id(0xa1) } },
			images: [],
		});
		expect(r.builds).toBe(1);
		expect(r.recorded).toBe(BUILT);
	});

	test("an image without the label is built again, and the old one keeps a name for the release that runs it", () => {
		const r = run({
			releases: { "9.0.0": { tag: TAG, id: id(0xa1) } },
			images: [[id(0xa1), "-", `local/neo-icloud:${TAG}`]],
		});
		expect(r.builds).toBe(1);
		expect(r.recorded).toBe(BUILT);
		// the name went to the new image; the old one is not nameless, which a plain `docker image prune` removes
		expect(r.images).toContainEqual([
			id(0xa1),
			"-",
			`local/neo-icloud:kept-${id(0xa1).slice(7)}`,
		]);
		expect(r.images).toContainEqual([BUILT, TAG, `local/neo-icloud:${TAG}`]);
	});

	// the first update with the label: the image of the release that is kept has none, and the new build takes its tag
	test("names the image of a kept release before the build takes its tag, so it is never without a name", () => {
		const r = run({
			releases: { "9.0.0": { tag: TAG, id: id(0xa1) } },
			images: [[id(0xa1), "-", `local/neo-icloud:${TAG}`]],
		});
		const keptName = `local/neo-icloud:kept-${id(0xa1).slice(7)}`;
		const calls = r.log.split("\n");
		const tagged = calls.findIndex((l) => l === `tag ${id(0xa1)} ${keptName}`);
		const built = calls.findIndex((l) => l.startsWith("build "));
		expect(tagged).toBeGreaterThanOrEqual(0);
		expect(built).toBeGreaterThan(tagged);
		expect(names(r)).toEqual([id(0xa1), BUILT].sort());
		// and it stays while the release names it, whatever neo's own cleanup does
		expect(r.images).toContainEqual([id(0xa1), "-", keptName]);
	});

	test("an image with the label of another tag is not the one for this tag", () => {
		const r = run({
			releases: { "9.0.0": { tag: TAG, id: id(0xa1) } },
			images: [[id(0xa1), OLD, `local/neo-icloud:${TAG}`]],
		});
		expect(r.builds).toBe(1);
	});

	// the name is one that anybody with Docker rights can give to an image; only an ID of a release file counts
	test("an image that carries the name and the label, but is in no release's file, is not reused", () => {
		const r = run({
			releases: { "9.0.0": { tag: TAG } },
			images: [[id(0xee), TAG, `local/neo-icloud:${TAG}`]],
		});
		expect(r.builds).toBe(1);
		expect(r.recorded).toBe(BUILT);
	});

	test("a build that fails still reuses what a release has, and says so when there is nothing", () => {
		const reused = run({
			releases: { "9.0.0": { tag: TAG, id: id(0xa1) } },
			images: [[id(0xa1), TAG, `local/neo-icloud:${TAG}`]],
			buildFails: true,
		});
		expect(reused.recorded).toBe(id(0xa1));
		expect(reused.out.stdout).not.toContain("warn");
		const none = run({ releases: {}, images: [], buildFails: true });
		expect(none.recorded).toBeNull();
		expect(none.out.stdout).toMatch(/warn could not build the iCloud worker/);
	});
});

describe("stage 72: what is removed of the iCloud workers", () => {
	test("keeps every image that an installed release names, and removes the others", () => {
		const r = run({
			releases: {
				"9.0.0": { tag: OLD, id: id(0xa1) },
				"9.1.0": { tag: TAG, id: id(0xa2) },
			},
			images: [
				[id(0xa1), OLD, `local/neo-icloud:${OLD}`],
				[id(0xa2), TAG, `local/neo-icloud:${TAG}`],
				// no release names these: an old worker with its name, one nameless with the label, one of nobody's
				[id(0xb1), "1", "local/neo-icloud:111111111111"],
				[id(0xb2), "2", "-"],
				[id(0xb3), "-", "local/neo-icloud:222222222222"],
			],
		});
		expect(names(r)).toEqual([id(0xa1), id(0xa2)]);
		expect(r.builds).toBe(0);
		expect(r.recorded).toBe(id(0xa2));
	});

	test("never removes an image that a container runs", () => {
		const r = run({
			releases: { "9.1.0": { tag: TAG, id: id(0xa2) } },
			images: [
				[id(0xa2), TAG, `local/neo-icloud:${TAG}`],
				[id(0xb1), "1", "local/neo-icloud:111111111111"],
				[id(0xb2), "2", "-"],
			],
			running: [id(0xb1), id(0xb2)],
		});
		expect(names(r)).toEqual([id(0xa2), id(0xb1), id(0xb2)]);
	});

	test("removes nothing when there is no image to run by (the build failed, nothing recorded)", () => {
		const r = run({
			releases: {},
			images: [[id(0xb1), "1", "local/neo-icloud:111111111111"]],
			buildFails: true,
		});
		expect(names(r)).toEqual([id(0xb1)]);
	});
});
