import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The app templates shipped in apps/server/templates (spec 1). `blank` is the skeleton the Assistant scaffolds itself. */
export const TEMPLATE_IDS = ["static", "fullstack", "api", "blank"] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

/** The templates folder for a module URL: apps/server/templates from both src/apps and dist/apps (like migrate.ts for drizzle). */
export function resolveTemplatesFolder(moduleUrl: string): string {
	return fileURLToPath(new URL("../../templates", moduleUrl));
}

export function templateDir(id: TemplateId): string {
	return join(resolveTemplatesFolder(import.meta.url), id);
}

/** Folders that are never part of a template, at any depth. */
const SKIPPED_ANYWHERE = new Set(["node_modules"]);
/** Folders that are never part of a template, at the top only (build output, runtime data). */
const SKIPPED_AT_TOP = new Set(["dist", "data"]);

/** Every file of a folder as a relative path (forward slashes, sorted) with its permission bits. */
export async function listFolder(
	root: string,
): Promise<{ path: string; mode: number }[]> {
	const found: { path: string; mode: number }[] = [];
	const walk = async (relative: string): Promise<void> => {
		const entries = await readdir(join(root, relative), {
			withFileTypes: true,
		});
		for (const entry of entries) {
			const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
			if (entry.isDirectory()) {
				if (SKIPPED_ANYWHERE.has(entry.name)) continue;
				if (relative === "" && SKIPPED_AT_TOP.has(entry.name)) continue;
				await walk(path);
			} else if (entry.isFile()) {
				const info = await stat(join(root, path));
				found.push({ path, mode: info.mode & 0o777 });
			}
		}
	};
	await walk("");
	return found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The files of a template to copy into a new app (relative paths, no node_modules, dist or data). */
export function listTemplateFiles(
	id: TemplateId,
): Promise<{ path: string; mode: number }[]> {
	return listFolder(templateDir(id));
}

/** The contract every template keeps, as a few sentences for the tool descriptions the Assistant reads. */
export const TEMPLATE_RULES = [
	"Every app uses Node 26 LTS and npm (image node:26-alpine); package-lock.json is committed.",
	"`npm run dev` serves on 0.0.0.0:5173, `npm test` runs the tests (vitest), `npm run build` builds.",
	"The Dockerfile is multi-stage; the image listens on port 3000 (PORT), answers GET /health with 200 and keeps its data in /data.",
	".gitignore and .dockerignore exclude node_modules, dist and /data.",
	"README.md states these rules; keep it up to date when the app changes.",
].join(" ");
