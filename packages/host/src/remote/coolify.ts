import { COOLIFY_DEPLOY_DIR, coolifyFolderCandidates } from "@neo/shared";
import type { RemoteConn, RemoteProject, RemoteServerDriver } from "./types.js";

// Coolify deploys an app from `/artifacts/<deployment>` and removes that folder afterwards, but the compose label `working_dir` of
// the app's containers keeps naming it. The app's own folder (its compose file and config) is `/data/coolify/applications/<id>`
// (or `/data/coolify/services/<id>` for a service), `<id>` being the compose project's name.

/** How many paths one call asks the server about. */
const BATCH = 100;

/**
 * The projects with the working folder that exists: of an app Coolify deployed from `/artifacts`, the first of its own folders that
 * is on the server, or none (null) when neither is (or the name is no Coolify id). Every other project is returned as it was.
 * One read-only `test -d` per candidate, only when such an app exists. A server that does not answer leaves the folders as they were:
 * not knowing is not the same as the folder being gone (the caller does not repoint what is saved on that).
 */
export async function resolveCoolifyFolders(
	remote: Pick<RemoteServerDriver, "directories">,
	conn: RemoteConn,
	projects: readonly RemoteProject[],
	access: {
		/** Read as root: `sudo -n` when the SSH user is not root but may use it, as a backup does. */
		sudo: boolean;
		/** The check can see /data/coolify (root, or sudo works): only then a folder that is not found is not there. */
		trusted: boolean;
	},
	signal?: AbortSignal,
): Promise<RemoteProject[]> {
	const deployed = (p: RemoteProject) =>
		p.coolify !== null &&
		p.workingDir !== null &&
		COOLIFY_DEPLOY_DIR.test(p.workingDir);
	const wanted = [
		...new Set(
			projects
				.filter(deployed)
				.flatMap((p) => coolifyFolderCandidates(p.project)),
		),
	];
	const there = new Set<string>();
	try {
		for (let i = 0; i < wanted.length; i += BATCH)
			for (const path of await remote.directories(
				conn,
				wanted.slice(i, i + BATCH),
				access.sudo,
				signal,
			))
				there.add(path);
	} catch {
		return [...projects];
	}
	return projects.map((p) =>
		deployed(p)
			? {
					...p,
					workingDir:
						coolifyFolderCandidates(p.project).find((c) => there.has(c)) ??
						// not found: gone when the check could see /data/coolify (or the name is no Coolify id, so there is nothing
						// to look for); otherwise it stays as it was (unknown)
						(access.trusted || coolifyFolderCandidates(p.project).length === 0
							? null
							: p.workingDir),
				}
			: p,
	);
}
