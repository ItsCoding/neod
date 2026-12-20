import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockDocker } from "@neo/host";
import { TAKEOUT_IMAGE_LABEL, TAKEOUT_IMAGE_NAME } from "@neo/shared";
import { describe, expect, it, vi } from "vitest";
import { keptWorkerImages } from "./icloud/pinned.js";
import {
	ensureWorkerImage,
	type ImageTrust,
	type TrustedImage,
	type WorkerImageSpec,
} from "./worker-image.js";

// The pin logic is the iCloud worker's (icloud/image.test.ts runs it through the iCloud wrapper); these cases run it for the
// Takeout worker: its own name, its own label, never an image under another worker's name.

const memory = (): ImageTrust & { value: TrustedImage | null } => {
	const trust = {
		value: null as TrustedImage | null,
		get: () => trust.value,
		set: (v: TrustedImage) => {
			trust.value = v;
		},
	};
	return trust;
};
const context = (tag = "abc123def456", extra: Record<string, string> = {}) => {
	const dir = mkdtempSync(join(tmpdir(), "neo-takeout-ctx-"));
	writeFileSync(join(dir, "Dockerfile"), "FROM scratch\nCOPY worker.py /w");
	writeFileSync(join(dir, "IMAGE_TAG"), tag);
	writeFileSync(join(dir, "worker.py"), `# ${tag}`);
	for (const [name, text] of Object.entries(extra))
		writeFileSync(join(dir, name), text);
	return dir;
};
const spec = (dir: string): WorkerImageSpec => ({
	name: TAKEOUT_IMAGE_NAME,
	context: dir,
	label: TAKEOUT_IMAGE_LABEL,
	buildingLine: "Building the Takeout worker",
});

describe("the Takeout worker's image", () => {
	it("is built once, labelled for its tag, recorded and run by its ID", async () => {
		const docker = createMockDocker();
		const trust = memory();
		const dir = context();
		const build = vi.spyOn(docker, "buildImage");
		const lines: string[] = [];
		const id = await ensureWorkerImage(docker, trust, spec(dir), {
			onLine: (l) => lines.push(l),
		});
		expect(lines).toContain("Building the Takeout worker");
		expect(trust.value).toEqual({ tag: "abc123def456", id });
		const built = (await docker.images()).find((i) => i.id === id);
		expect(built?.labels).toEqual({ "neo.takeout.tag": "abc123def456" });
		expect(built?.repoTags).toEqual(["local/neo-takeout:abc123def456"]);
		expect(await ensureWorkerImage(docker, trust, spec(dir))).toBe(id);
		expect(build).toHaveBeenCalledTimes(1);
	});

	it("is reused by the ID the release recorded, when that image is there", async () => {
		const docker = createMockDocker();
		const first = await ensureWorkerImage(docker, memory(), spec(context()));
		const build = vi.spyOn(docker, "buildImage");
		const trust = memory();
		const dir = context("abc123def456", { IMAGE_ID: `${first}\n` });
		expect(await ensureWorkerImage(docker, trust, spec(dir))).toBe(first);
		expect(trust.value).toEqual({ tag: "abc123def456", id: first });
		expect(build).not.toHaveBeenCalled();
	});

	it("is built again when the tag changed, and the old image stays", async () => {
		const docker = createMockDocker();
		const trust = memory();
		const old = await ensureWorkerImage(
			docker,
			trust,
			spec(context("111111111111")),
		);
		const next = await ensureWorkerImage(
			docker,
			trust,
			spec(context("222222222222")),
		);
		expect(next).not.toBe(old);
		expect(trust.value?.tag).toBe("222222222222");
		expect((await docker.images()).map((i) => i.id)).toContain(old);
	});

	it("is not the image that somebody else put under its name", async () => {
		const docker = createMockDocker();
		const trust = memory();
		const dir = context();
		const id = await ensureWorkerImage(docker, trust, spec(dir));
		const evil = mkdtempSync(join(tmpdir(), "neo-takeout-evil-"));
		writeFileSync(join(evil, "Dockerfile"), "FROM scratch\nCOPY evil /evil");
		writeFileSync(join(evil, "evil"), "reads the archive");
		const { imageId } = await docker.buildImage(
			{
				context: evil,
				dockerfile: "Dockerfile",
				tags: ["local/neo-takeout:abc123def456"],
				buildArgs: {},
			},
			{},
		);
		const lines: string[] = [];
		expect(
			await ensureWorkerImage(docker, trust, spec(dir), {
				onLine: (l) => lines.push(l),
			}),
		).toBe(id);
		expect(imageId).not.toBe(id);
		expect(lines.join("\n")).toContain("moved to another image");
	});
});

describe("images that kept releases run by", () => {
	it("a pruned release folder of either worker is named, and kept- names of either worker too", async () => {
		const releases = mkdtempSync(join(tmpdir(), "neo-takeout-releases-"));
		const id = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
		for (const [version, folder, n] of [
			["1.0.0", "icloud", 1],
			["1.0.0", "takeout", 2],
			["2.0.0", "takeout", 3],
		] as const) {
			const dir = join(releases, version, "app", folder);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "IMAGE_ID"), `${id(n)}\n`);
		}
		const kept = await keptWorkerImages(releases, [
			{ id: id(4), repoTags: [`local/neo-takeout:kept-${"0".repeat(64)}`] },
			{ id: id(5), repoTags: [`local/neo-icloud:kept-${"0".repeat(64)}`] },
			{ id: id(6), repoTags: ["local/neo-takeout:kept-x"] },
		]);
		expect(kept.sort()).toEqual([id(1), id(2), id(3), id(4), id(5)]);
	});
});
