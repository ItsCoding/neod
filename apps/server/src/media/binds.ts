import { lstat } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { ComposeModel } from "@neo/host";

// What the TV-versions jobs need to know about a Jellyfin stack: the service, its image, the user it runs as, its device and
// groups, and the media folders it mounts. Read from the stack's interpolated compose model (`docker compose config`), the same
// model the stack page's analysis uses.

export interface JellyfinService {
	service: string;
	/** The image as the compose file names it (repo, tag or digest). */
	image: string;
	/** `uid:gid` or a name; the one-off containers run as this user, so files they write belong to the service's user. */
	user: string;
	/** Numeric group ids only (`docker run --group-add` takes names from inside the image, which a one-off cannot resolve). */
	groupAdd: string[];
	/** Host device paths below /dev that the service passes in. */
	devices: string[];
	mediaBinds: { host: string; container: string; readOnly: boolean }[];
}

const JELLYFIN_REPOS = new Set([
	"jellyfin/jellyfin",
	"lscr.io/linuxserver/jellyfin",
]);
const DEFAULT_USER = "1000:1000";
const NON_MEDIA_TARGETS = new Set(["/config", "/cache"]);

/** The repository of an image reference: no tag, no digest, no `docker.io/` prefix, lower case. */
export function imageRepo(image: string): string {
	let ref = image.trim().toLowerCase();
	const at = ref.indexOf("@");
	if (at >= 0) ref = ref.slice(0, at);
	const slash = ref.lastIndexOf("/");
	const colon = ref.lastIndexOf(":");
	if (colon > slash) ref = ref.slice(0, colon);
	return ref.replace(/^(docker\.io|index\.docker\.io)\//, "");
}

export const isJellyfinImage = (image: string): boolean =>
	JELLYFIN_REPOS.has(imageRepo(image));

const asString = (v: unknown): string | null =>
	typeof v === "string" ? v : typeof v === "number" ? String(v) : null;

function userOf(svc: Record<string, unknown>): string {
	const user = asString(svc.user);
	if (user && /^[A-Za-z0-9_.:-]{1,64}$/.test(user)) return user;
	// the linuxserver image starts as root and drops to PUID:PGID
	const env = svc.environment;
	const pick = (key: string): string | null => {
		const v = Array.isArray(env)
			? (env
					.map(asString)
					.find((e) => e?.startsWith(`${key}=`))
					?.slice(key.length + 1) ?? null)
			: env && typeof env === "object"
				? asString((env as Record<string, unknown>)[key])
				: null;
		return v && /^[0-9]{1,10}$/.test(v) ? v : null;
	};
	const puid = pick("PUID");
	const pgid = pick("PGID");
	return puid ? `${puid}:${pgid ?? puid}` : DEFAULT_USER;
}

function devicesOf(svc: Record<string, unknown>): string[] {
	if (!Array.isArray(svc.devices)) return [];
	const found = svc.devices.flatMap((d) => {
		const host =
			typeof d === "string"
				? d.split(":")[0]
				: d && typeof d === "object"
					? asString((d as Record<string, unknown>).source)
					: null;
		// only the GPU's nodes: a `/dev/sda` of the compose file never reaches the ffmpeg container
		if (!host) return [];
		const dir = host.replace(/\/+$/, "");
		// a service that passes the whole directory: VA-API needs a node, the render node of the first GPU
		if (dir === "/dev/dri") return ["/dev/dri/renderD128"];
		return /^\/dev\/dri\/[A-Za-z0-9_.-]+$/.test(host) && !host.includes("..")
			? [host]
			: [];
	});
	return [...new Set(found)];
}

function groupsOf(svc: Record<string, unknown>): string[] {
	if (!Array.isArray(svc.group_add)) return [];
	return svc.group_add
		.map(asString)
		.flatMap((g) => (g !== null && /^[0-9]{1,10}$/.test(g) ? [g] : []));
}

function bindsOf(svc: Record<string, unknown>): JellyfinService["mediaBinds"] {
	if (!Array.isArray(svc.volumes)) return [];
	const out: JellyfinService["mediaBinds"] = [];
	for (const v of svc.volumes) {
		if (!v || typeof v !== "object") continue;
		const m = v as Record<string, unknown>;
		const source = asString(m.source);
		const target = asString(m.target)?.replace(/(.)\/+$/, "$1");
		if (m.type !== "bind" || !source || !target) continue;
		if (!isAbsolute(source) || NON_MEDIA_TARGETS.has(target)) continue;
		out.push({
			host: source.replace(/(.)\/+$/, "$1"),
			container: target,
			readOnly: m.read_only === true,
		});
	}
	return out;
}

/** The Jellyfin service of a stack's compose model; null for a stack without one. */
export function jellyfinService(
	model: Pick<ComposeModel, "services"> | null,
): JellyfinService | null {
	if (!model) return null;
	for (const [name, svc] of Object.entries(model.services)) {
		const image = asString(svc.image);
		if (!image || !isJellyfinImage(image)) continue;
		return {
			service: name,
			image,
			user: userOf(svc),
			groupAdd: groupsOf(svc),
			devices: devicesOf(svc),
			mediaBinds: bindsOf(svc),
		};
	}
	return null;
}

/**
 * `rel` below `root`, as a path. Throws when `rel` is absolute, holds `..` or a NUL, or the result is not inside `root`. This is
 * a check of the text; `assertNoLink` checks the folders on disk.
 */
export function resolveUnder(root: string, rel: string): string {
	if (rel === "" || isAbsolute(rel) || rel.includes("\0"))
		throw new Error("not a path below the media folder");
	if (rel.split("/").includes(".."))
		throw new Error("a path with .. is not below the media folder");
	const base = resolve(root);
	const full = resolve(base, rel);
	if (full !== base && !full.startsWith(base + sep))
		throw new Error("the path leaves the media folder");
	return full;
}

/** Throws when `rel` below `root` is, or passes through, a symbolic link (or is missing). */
export async function assertNoLink(root: string, rel: string): Promise<void> {
	resolveUnder(root, rel);
	let at = resolve(root);
	for (const part of rel.split("/").filter(Boolean)) {
		at = join(at, part);
		const st = await lstat(at);
		if (st.isSymbolicLink()) throw new Error(`${part} is a symbolic link`);
	}
}
