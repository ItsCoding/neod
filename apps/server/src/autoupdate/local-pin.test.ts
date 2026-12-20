import type { ContainerRecord, ImageRecord } from "@neo/host";
import { describe, expect, test } from "vitest";
import { pinLocalImages } from "./local-pin.js";

// The stack runs `local/mine:latest` from an older build; a newer build moved the tag. The pin remembers what runs now.

const OLD = "sha256:old";
const NEW = "sha256:new";

const container = (over: Partial<ContainerRecord>): ContainerRecord =>
	({
		id: "c1",
		name: "web-mine-1",
		state: "running",
		image: "local/mine:latest",
		imageId: OLD,
		...over,
	}) as ContainerRecord;

const image = (id: string, repoTags: string[]): ImageRecord =>
	({ id, repoTags }) as ImageRecord;

function rig(o: {
	containers?: ContainerRecord[];
	images?: ImageRecord[];
	tagFails?: boolean;
}) {
	const tags: string[] = [];
	const removed: string[] = [];
	const deps = {
		containers: async () =>
			o.containers ?? [container({}), container({ id: "c2", name: "web-2" })],
		images: async () =>
			o.images ?? [
				image(OLD, ["local/mine:b3"]),
				image(NEW, ["local/mine:b4", "local/mine:latest"]),
			],
		tagImage: async (source: string, target: string) => {
			if (o.tagFails) throw new Error("docker is away");
			tags.push(`${source} -> ${target}`);
		},
		removeImageTag: async (ref: string) => {
			removed.push(ref);
		},
	};
	return { deps, tags, removed };
}

const RUN = "6f1c1d0e-5b7a-4c1e-9d55-0a1b2c3d4e5f";

describe("pinLocalImages", () => {
	test("tags the image the containers run now with a name of this run, from its bN tag", async () => {
		const r = rig({});
		const out = await pinLocalImages(r.deps, "web", ["local/mine:latest"], RUN);
		expect(out).toEqual({
			ok: true,
			pins: [
				{
					ref: "local/mine:latest",
					tag: "local/mine:autoupdate-6f1c1d0e",
					imageId: OLD,
					from: "local/mine:b3",
				},
			],
		});
		expect(r.tags).toEqual(["local/mine:b3 -> local/mine:autoupdate-6f1c1d0e"]);
	});

	test("a ref without a tag is the tag latest", async () => {
		const r = rig({
			containers: [container({ image: "local/mine" })],
		});
		const out = await pinLocalImages(r.deps, "web", ["local/mine"], RUN);
		expect(out).toMatchObject({
			ok: true,
			pins: [{ ref: "local/mine:latest" }],
		});
	});

	test.each([
		["no container runs it", { containers: [] }],
		[
			"the containers run different images",
			{
				containers: [
					container({}),
					container({ id: "c2", imageId: NEW, name: "web-2" }),
				],
			},
		],
		[
			"the running image has no local tag to pin from",
			{ images: [image(OLD, []), image(NEW, ["local/mine:latest"])] },
		],
		[
			"the running image is only known by the tag that moved",
			{ images: [image(OLD, ["local/mine:latest"])] },
		],
		["docker refuses the tag", { tagFails: true }],
	])("cannot be pinned when %s", async (_label, over) => {
		const r = rig(over as Parameters<typeof rig>[0]);
		const out = await pinLocalImages(r.deps, "web", ["local/mine:latest"], RUN);
		expect(out.ok).toBe(false);
		expect(out).toMatchObject({ reason: expect.any(String) });
	});

	test("one ref that cannot be pinned fails the lot, and the pins already made are removed again", async () => {
		const r = rig({
			containers: [
				container({}),
				container({
					id: "c9",
					image: "local/other:latest",
					imageId: "sha256:x",
				}),
			],
			images: [
				image(OLD, ["local/mine:b3"]),
				image("sha256:x", []),
				image(NEW, ["local/mine:latest"]),
			],
		});
		const out = await pinLocalImages(
			r.deps,
			"web",
			["local/mine:latest", "local/other:latest"],
			RUN,
		);
		expect(out.ok).toBe(false);
		expect(r.removed).toEqual(["local/mine:autoupdate-6f1c1d0e"]);
	});
});
