import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createImageBuildJob } from "../../jobs/kinds/image-build.js";
import type { JobImpl } from "../../jobs/service.js";
import type { StackFiles } from "../../stacks/files-snapshot.js";
import { type StackHarness, stackHarness } from "../../stacks/test-support.js";
import { imageProjectFiles } from "./files.js";
import { ImageProjectService } from "./service.js";
import { ImageProjectStore } from "./store.js";

export interface ImageHarness extends StackHarness {
	images: ImageProjectService;
	store: ImageProjectStore;
	files: StackFiles;
	/** The refs `updates.check` was asked about. */
	checked: string[];
	/** The answers of `updates.status` by ref. */
	status: Map<string, { available: boolean }>;
	errors: unknown[];
}

/** The stack harness plus an image project service over the same mock Docker, jobs, database and folders. */
export function imageHarness(
	extra: Parameters<typeof stackHarness>[0] = {},
): ImageHarness {
	const h = stackHarness(extra);
	const checked: string[] = [];
	const status = new Map<string, { available: boolean }>();
	const errors: unknown[] = [];
	const files = imageProjectFiles(h.dirs.state, () => h.now.value);
	const store = new ImageProjectStore(h.db);
	const images = new ImageProjectService({
		db: h.db,
		docker: h.host.docker,
		jobs: h.jobs,
		roots: { projects: h.dirs.projects, state: h.dirs.state },
		clock: () => h.now.value,
		updates: {
			status: (ref) => {
				const s = status.get(ref);
				return s
					? {
							checkedAt: h.now.value,
							available: s.available,
							remoteDigest: null,
							error: null,
						}
					: null;
			},
			check: async (ref) => {
				checked.push(ref);
				return {
					checkedAt: h.now.value,
					available: status.get(ref)?.available ?? false,
					remoteDigest: null,
					error: null,
				};
			},
		},
		stacks: h.service.store,
		files,
		onError: (error) => errors.push(error),
	});
	h.jobs.register(createImageBuildJob(() => h.jobDeps) as JobImpl<unknown>);
	images.start();
	// the wiring of app.ts: a deploy that succeeded refreshes the stored answer of the local images it runs (N-3)
	h.service.onDeployed((_row, revision) => images.stackDeployed(revision));
	return {
		...h,
		images,
		store,
		files,
		checked,
		status,
		errors,
		async close() {
			images.stop();
			await h.close();
		},
	};
}

/** Writes files into a folder (tests only). */
export function put(dir: string, files: Record<string, string>): void {
	for (const [path, text] of Object.entries(files)) {
		const full = join(dir, path);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, text);
	}
}
