import { createReadStream } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { type ExportFile, ExportFileName, NeoError } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import type { NetworkOfRequest } from "../access/network.js";
import type { Auth } from "../auth/sessions.js";

// The files disk exports leave in `/var/lib/neo/exports` (2b.1): list, delete, and the download route. A file name is
// checked against `ExportFileName` before it is ever joined to the directory, and only regular files that are not
// symbolic links are served or removed.

const nameOf = (file: string): string => {
	const parsed = ExportFileName.safeParse(file);
	if (!parsed.success) throw new NeoError("INVALID", "Not an export file name");
	return parsed.data;
};

/** A regular file, not a link, or null. */
async function regularFile(path: string) {
	const info = await lstat(path).catch(() => null);
	return info?.isFile() ? info : null;
}

/** The exports, newest first. A directory that does not exist yet has none. */
export async function listExports(dir: string): Promise<ExportFile[]> {
	const entries = await readdir(dir).catch(() => [] as string[]);
	const found: ExportFile[] = [];
	for (const entry of entries) {
		if (!ExportFileName.safeParse(entry).success) continue;
		const info = await regularFile(join(dir, entry));
		if (info)
			found.push({
				file: entry,
				sizeBytes: info.size,
				createdAt: Math.floor(info.mtimeMs),
			});
	}
	return found.sort(
		(a, b) => b.createdAt - a.createdAt || a.file.localeCompare(b.file),
	);
}

export async function deleteExport(dir: string, file: string): Promise<void> {
	const name = nameOf(file);
	const path = join(dir, name);
	if (!(await regularFile(path)))
		throw new NeoError("NOT_FOUND", `No export named ${name}`);
	await rm(path, { force: true });
}

/**
 * `GET /download/export/<file>`: the owner's browser downloads an export. The session cookie is required (401 without);
 * the name must be an export name (no path, no dots at the front), the file a regular file in the exports directory.
 * Streamed, as an attachment, never cached.
 */
export function registerExportDownload(
	app: FastifyInstance,
	deps: {
		dir: () => string | undefined;
		auth: Auth;
		networkOf: NetworkOfRequest;
		/** False when the owner switched `machines.export` off: the route is closed with the rest of the feature. */
		enabled?: () => boolean;
	},
): void {
	app.get<{ Params: { file: string } }>(
		"/download/export/:file",
		async (request, reply) => {
			const cookie = request.headers.cookie;
			const session = cookie
				? deps.auth.validate(cookie, deps.networkOf(request.raw))
				: null;
			if (!session || !deps.auth.isActive(session.id))
				return reply.code(401).send({ error: "Sign in first" });
			const parsed = ExportFileName.safeParse(request.params.file);
			const dir = deps.dir();
			if (deps.enabled && !deps.enabled())
				return reply.code(404).send({ error: "No such export" });
			if (!parsed.success || !dir)
				return reply.code(404).send({ error: "No such export" });
			const path = join(dir, parsed.data);
			const info = await regularFile(path);
			if (!info) return reply.code(404).send({ error: "No such export" });
			return reply
				.header("content-type", "application/octet-stream")
				.header("content-length", String(info.size))
				.header("content-disposition", `attachment; filename="${parsed.data}"`)
				.header("cache-control", "no-store")
				.send(createReadStream(path));
		},
	);
}
