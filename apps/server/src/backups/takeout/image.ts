import { fileURLToPath } from "node:url";
import type { DockerDriver } from "@neo/host";
import { TAKEOUT_IMAGE_LABEL, TAKEOUT_IMAGE_NAME } from "@neo/shared";
import {
	ensureWorkerImage,
	type ImageTrust,
	workerImageRef,
	workerImageTag,
} from "../worker-image.js";

// The Google Photos import worker's image: the pin logic is shared with the iCloud worker (`../worker-image.ts`). This one reads
// untrusted archives and is handed no secret except, in mode `immich`, the Immich key.

/** The folder of the worker below the server's code (`<release>/app/dist/backups/takeout/image.js` -> `<release>/app/takeout/`). */
export const takeoutContextOf = (moduleUrl: string) =>
	fileURLToPath(new URL("../../../takeout/", moduleUrl));

export const TAKEOUT_CONTEXT = takeoutContextOf(import.meta.url);

export const takeoutImageTag = (context = TAKEOUT_CONTEXT): Promise<string> =>
	workerImageTag(context);

export const takeoutImageRef = (context = TAKEOUT_CONTEXT) =>
	workerImageRef({ name: TAKEOUT_IMAGE_NAME, context });

/** The ID of the worker's image to run: a trusted one that is still there, else a new build (recorded as the trusted one). */
export function ensureTakeoutImage(
	docker: Pick<DockerDriver, "images" | "buildImage">,
	trust: ImageTrust,
	opts: {
		onLine?: (line: string) => void;
		signal?: AbortSignal;
		context?: string;
	} = {},
): Promise<string> {
	const { context, ...rest } = opts;
	return ensureWorkerImage(
		docker,
		trust,
		{
			name: TAKEOUT_IMAGE_NAME,
			context: context ?? TAKEOUT_CONTEXT,
			label: TAKEOUT_IMAGE_LABEL,
			buildingLine:
				"Building the Google Photos import worker (once after an update)",
		},
		rest,
	);
}
