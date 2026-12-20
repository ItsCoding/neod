import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockDocker } from "@neo/host";
import { describe, expect, it } from "vitest";
import { keptWorkerImages } from "../backups/icloud/pinned.js";
import { ImageService } from "./images.js";

// neo's own "remove unused images" never takes a worker image that an installed release runs by, labelled or not: the first
// update with the label leaves the previous image, built without one, as the image of the release that is still kept.

const build = async (
	docker: ReturnType<typeof createMockDocker>,
	note: string,
	tags: string[],
	labels?: Record<string, string>,
) => {
	const dir = mkdtempSync(join(tmpdir(), "neo-keep-ctx-"));
	writeFileSync(join(dir, "Dockerfile"), `FROM scratch\nCOPY ${note} /x`);
	writeFileSync(join(dir, note), note);
	const { imageId } = await docker.buildImage(
		{ context: dir, dockerfile: "Dockerfile", tags, buildArgs: {}, labels },
		{},
	);
	return imageId;
};

async function scene() {
	const docker = createMockDocker();
	const releases = mkdtempSync(join(tmpdir(), "neo-keep-releases-"));
	const pin = (version: string, id: string) => {
		const dir = join(releases, version, "app", "icloud");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "IMAGE_ID"), `${id}\n`);
	};
	const tag = "local/neo-icloud:0123456789ab";
	// X: the image of the kept release, built before the label existed; Y: the new build of the same tag takes its name
	const x = await build(docker, "x", [tag]);
	const y = await build(docker, "y", [tag], {
		"neo.icloud.tag": "0123456789ab",
	});
	// Z: a nameless image that nobody names
	const z = await build(docker, "z", ["local/other:z"]);
	await build(docker, "z2", ["local/other:z"]);
	pin("1.0.0", x);
	pin("2.0.0", y);
	const service = new ImageService({
		docker,
		jobs: undefined as never,
		updates: undefined as never,
		clock: Date.now,
		redeploy: async () => undefined,
		keepImages: (images) => keptWorkerImages(releases, images),
	});
	const ids = async () => (await docker.images()).map((i) => i.id);
	return { docker, service, x, y, z, ids, releases, pin };
}

describe("neod's own image prune", () => {
	it("leaves the unlabelled image that a kept release names, whole prune or only dangling ones", async () => {
		const { service, x, y, z, ids } = await scene();
		expect(await ids()).toEqual(expect.arrayContaining([x, y, z]));
		await service.prune(false);
		// X is nameless now (Y took the tag) and no label says it is the worker's: only the release file does
		expect(await ids()).toEqual(expect.arrayContaining([x, y]));
		expect(await ids()).not.toContain(z);
		await service.prune(true);
		expect(await ids()).toEqual(expect.arrayContaining([x, y]));
	});

	it("takes the image again when no kept release names it any more", async () => {
		const { service, x, y, ids, releases } = await scene();
		const { rmSync } = await import("node:fs");
		rmSync(join(releases, "1.0.0"), { recursive: true });
		await service.prune(true);
		expect(await ids()).not.toContain(x);
		// the labelled one stays: the installer decides when it goes
		expect(await ids()).toContain(y);
	});

	it("leaves an image with a kept- name of the installer's", async () => {
		const { docker, service, releases } = await scene();
		const { rmSync } = await import("node:fs");
		rmSync(join(releases, "1.0.0"), { recursive: true });
		const named = await build(docker, "named", [
			`local/neo-icloud:kept-${"ab".repeat(32)}`,
		]);
		await service.prune(true);
		expect((await docker.images()).map((i) => i.id)).toContain(named);
	});
});
