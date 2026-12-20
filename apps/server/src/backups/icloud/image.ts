import { fileURLToPath } from "node:url";
import type { DockerDriver } from "@neo/host";
import { ICLOUD_IMAGE_LABEL, ICLOUD_IMAGE_NAME } from "@neo/shared";
import {
	ensureWorkerImage,
	type ImageTrust,
	type TrustedImage,
	workerImageRef,
	workerImageTag,
} from "../worker-image.js";

// The iCloud worker's image: the pin logic is shared with the other workers (`../worker-image.ts`).
export type { ImageTrust, TrustedImage };

/** The folder of the worker below the server's code (`<release>/app/dist/backups/icloud/image.js` -> `<release>/app/icloud/`). */
export const icloudContextOf = (moduleUrl: string) =>
	fileURLToPath(new URL("../../../icloud/", moduleUrl));

export const ICLOUD_CONTEXT = icloudContextOf(import.meta.url);

export const icloudImageTag = (context = ICLOUD_CONTEXT): Promise<string> =>
	workerImageTag(context);

export const icloudImageRef = (context = ICLOUD_CONTEXT) =>
	workerImageRef({ name: ICLOUD_IMAGE_NAME, context });

/** The ID of the worker's image to run: a trusted one that is still there, else a new build (recorded as the trusted one). */
export function ensureICloudImage(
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
			name: ICLOUD_IMAGE_NAME,
			context: context ?? ICLOUD_CONTEXT,
			label: ICLOUD_IMAGE_LABEL,
			buildingLine: "Building the iCloud worker (once after an update)",
		},
		rest,
	);
}
