import { DockerPlace } from "@neo/shared";
import { z } from "zod";
import { defineJob } from "../../jobs/service.js";
import type { DockerStore } from "./service.js";

// `docker.images-move`: Docker's images, layers and build cache to another disk of this server (`DockerStore.run`). In neod's own process:
// it needs the helper and the notes. A restart of neod cuts it; the next start settles it.

export const DockerStoreMoveParams = z.object({
	from: DockerPlace,
	to: DockerPlace,
	/** What the owner calls them, for the words of the steps. */
	fromName: z.string().max(100),
	toName: z.string().max(100),
});
export type DockerStoreMoveParams = z.infer<typeof DockerStoreMoveParams>;

export const createDockerStoreMoveJob = (store: () => DockerStore) =>
	defineJob({
		kind: "docker.images-move",
		params: DockerStoreMoveParams,
		inProcess: true,
		steps: (p) => [
			"Stop Docker and all apps",
			`Copy the images to ${p.toName}`,
			"Compare the copy",
			"Switch over",
			"Start Docker and the apps",
		],
		target: (p) => p.toName,
		run: (ctx) => store().run(ctx),
	});
