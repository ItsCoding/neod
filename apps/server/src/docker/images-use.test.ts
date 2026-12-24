import type { ContainerRecord, ImageRecord } from "@neo/host";
import { describe, expect, it } from "vitest";
import { type ImageHost, ImageService } from "./images.js";

// What holds an image is its id: a name may have moved to a newer image since a container was made from it.

const OLD = `sha256:${"a".repeat(64)}`;
const NEW = `sha256:${"b".repeat(64)}`;
const TWO = `sha256:${"c".repeat(64)}`;

const image = (id: string, repoTags: string[]): ImageRecord =>
	({
		id,
		repoTags,
		repoDigests: [],
		sizeBytes: 1000,
		createdAt: 0,
		labels: {},
	}) as unknown as ImageRecord;

const container = (imageName: string, imageId: string): ContainerRecord =>
	({
		id: "1".repeat(64),
		image: imageName,
		imageId,
		project: "web",
	}) as unknown as ContainerRecord;

const service = (images: ImageRecord[], containers: ContainerRecord[]) =>
	new ImageService({
		docker: {
			images: async () => images,
			containers: async () => containers,
		},
		jobs: {},
		updates: { status: () => null },
		clock: () => 0,
		redeploy: async () => {},
	} as unknown as ImageHost);

describe("who uses an image", () => {
	it("counts the container that was made from it, also when its name moved on", async () => {
		const list = await service(
			[image(OLD, []), image(NEW, ["app:1"])],
			[container("app:1", OLD)],
		).list();
		const of = (id: string) => list.find((i) => i.id === id);
		expect(of(OLD)).toMatchObject({ containers: 1, usedBy: ["web"] });
		// nothing was made from the new image yet; the app that names it is still shown, for an update
		expect(of(NEW)).toMatchObject({ containers: 0, usedBy: ["web"] });
	});

	it("counts it under every name of the image", async () => {
		const list = await service(
			[image(TWO, ["db:16", "db:latest"])],
			[container("db:16", TWO)],
		).list();
		expect(list.map((i) => [i.tag, i.containers, i.usedBy])).toEqual([
			["16", 1, ["web"]],
			["latest", 1, ["web"]],
		]);
	});
});
