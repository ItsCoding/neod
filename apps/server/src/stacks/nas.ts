import { isIPv4 } from "node:net";
import type { VolumeSpec } from "@neo/host";
import { MOUNT_ROOT, MountName, type NasMount, NeoError } from "@neo/shared";
import { safeLookup } from "../iso/ssrf.js";
import type { StorageService } from "../storage/service.js";
import { resolveInside } from "./paths.js";
import type { StackStorageDep, StorageGate } from "./storage-gate.js";

/**
 * What Docker takes from 2c's StorageService: the shares, their paths, mounting, change notices and "who uses a share".
 * The state of a share comes from the root helper (the host's mount namespace), never from this process's own mount
 * table: neo.service runs with ProtectSystem=strict and keeps showing a mount the host has unmounted since.
 */
export type NasStorage = Pick<
	StorageService,
	"list" | "pathOf" | "ensureMounted" | "onChange" | "registerUser" | "inUse"
>;

// 3.18: what a stack may take from a NAS share. A folder of a share is a host path into root containers, so every piece
// is checked here and nowhere else: the share must be one Docker may use, the folder is a plain relative path that stays
// inside the share after symlinks, the share root itself is mounted only read-only from a read-only share (NG), and a share that is not mounted is `nas-down`
// (a missing mount must never turn into an empty local directory).

const SEGMENT = /^[^\0\n\r\\/]{1,255}$/;
const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export const NOT_WHOLE_SHARE =
	"Mount a folder inside the share, not the whole share";

/**
 * NG: the root of a share is the one exception to "a folder inside the share", and only for a share that is read-only in
 * neo and a mount that is read-only itself. Why that is safe: nothing can be written through it (the share is mounted
 * `ro` by the root helper, and the container mount is `ro` as well), and it exposes no sibling share, because a share is
 * one NFS export with its own mount point. Returns the reason the root may not be mounted, or null.
 */
export function rootProblem(
	share: Pick<NasMount, "spec">,
	readOnly: boolean,
): string | null {
	if (!share.spec.readOnly) return NOT_WHOLE_SHARE;
	if (!readOnly)
		return `The whole share ${share.spec.name} is read-only: mount it read-only (:ro)`;
	return null;
}

/**
 * `a/b/c` -> `["a","b","c"]`; refuses the share root (unless `allowRoot`: the caller then judges the root itself, see
 * `rootProblem`), `.` and `..`, absolute paths and odd characters.
 */
export function subdirSegments(
	subdir: string,
	opts: { allowRoot?: boolean } = {},
): string[] {
	if (
		typeof subdir !== "string" ||
		subdir.length > 1024 ||
		subdir.startsWith("/")
	)
		throw new NeoError("INVALID", "Choose a folder inside the share");
	const segments = subdir.split("/").filter((s) => s !== "");
	if (segments.length === 0 && !opts.allowRoot)
		throw new NeoError("INVALID", NOT_WHOLE_SHARE);
	for (const s of segments)
		if (s === "." || s === ".." || !SEGMENT.test(s))
			throw new NeoError("INVALID", "That folder name is not allowed");
	return segments;
}

/** The share a host path lives on (`/mnt/neo/<name>/...`), or null. */
export function isOnNas<T extends Pick<NasMount, "spec">>(
	path: string,
	shares: T[],
	root: string = MOUNT_ROOT,
): T | null {
	if (!path.startsWith(`${root}/`)) return null;
	const name = path.slice(root.length + 1).split("/")[0] ?? "";
	return shares.find((s) => s.spec.name === name) ?? null;
}

function shareNamed(shares: NasMount[], mount: string): NasMount {
	const parsed = MountName.safeParse(mount);
	const share = parsed.success
		? shares.find((s) => s.spec.name === parsed.data)
		: undefined;
	if (!share) throw new NeoError("NOT_FOUND", `There is no NAS share ${mount}`);
	if (!share.purposes.includes("docker"))
		throw new NeoError(
			"INVALID",
			`The NAS share ${mount} is not set up for Docker (Disk > NAS shares, purpose Docker)`,
		);
	return share;
}

/**
 * The host path of a folder of a share, for a bind mount. The folder may not exist yet (the deploy then fails instead of
 * creating it on the local disk), but nothing on its way may lead out of the share.
 */
export async function nasPathFor(
	input: { mount: string; subdir: string; readOnly?: boolean },
	storage: Pick<NasStorage, "list" | "pathOf">,
): Promise<string> {
	const segments = subdirSegments(input.subdir, { allowRoot: true });
	const share = shareNamed(await storage.list(), input.mount);
	if (segments.length === 0) {
		const problem = rootProblem(share, input.readOnly === true);
		if (problem) throw new NeoError("INVALID", problem);
	}
	if (share.status.state !== "mounted")
		throw new NeoError(
			"CONFLICT",
			`nas-down: ${share.spec.name} is not mounted; the stack starts when it is back`,
		);
	const rel = segments.join("/");
	const wanted = storage.pathOf(share.spec.name, rel);
	const base = storage.pathOf(share.spec.name);
	// The folder may not exist yet; its deepest existing part is what a symlink could redirect.
	let real = "";
	for (let i = segments.length; i >= 1 && real === ""; i--) {
		try {
			real = await resolveInside(base, segments.slice(0, i).join("/"));
		} catch (error) {
			if (error instanceof NeoError)
				throw new NeoError("INVALID", "That folder leads out of the share");
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	const realBase = await resolveInside(base, "");
	if (segments.length === 0) {
		// the root of a read-only share: the mount point itself, not a link to somewhere else
		if (realBase !== base)
			throw new NeoError("INVALID", "The share folder is a link, not a mount");
		return base;
	}
	if (real === realBase) throw new NeoError("INVALID", NOT_WHOLE_SHARE);
	return wanted;
}

export type Resolve4 = (host: string) => Promise<string>;

const resolveOnce: Resolve4 = (host) =>
	new Promise((resolve, reject) => {
		// the NAS is on the LAN: private addresses are fine, loopback, link-local and the like are not
		safeLookup(true)(host, { family: 4 }, (error, address) => {
			if (error) return reject(error);
			resolve(String(address));
		});
	});

/** The options of an NFS volume: the fixed list, the share's version and read-only flag, never text from the owner. */
export function nfsOptions(addr: string, share: NasMount): string {
	const v = share.spec.version;
	return [
		`addr=${addr}`,
		`vers=${v}`,
		share.spec.readOnly ? "ro" : "rw",
		"hard",
		"timeo=150",
		"retrans=3",
		"noexec",
		"nosuid",
		"nodev",
		// many NAS devices speak v3 only, and v3 needs these two to work without rpcbind and lockd
		...(v === "3" ? ["proto=tcp", "nolock"] : []),
	].join(",");
}

/** The Docker volume (local driver, type nfs) of a folder of a share. */
export async function nfsVolumeSpec(
	name: string,
	input: { mount: string; subdir: string },
	storage: Pick<NasStorage, "list">,
	resolve: Resolve4 = resolveOnce,
): Promise<VolumeSpec> {
	if (!VOLUME_NAME.test(name))
		throw new NeoError("INVALID", "That volume name is not valid");
	const segments = subdirSegments(input.subdir);
	const share = shareNamed(await storage.list(), input.mount);
	const server = share.spec.server;
	const addr = isIPv4(server) ? server : await resolve(server);
	if (!isIPv4(addr))
		throw new NeoError("INVALID", `${server} has no IPv4 address`);
	const exported = share.spec.export.replace(/\/+$/, "");
	return {
		name,
		driver: "local",
		options: {
			type: "nfs",
			o: nfsOptions(addr, share),
			device: `:${exported}/${segments.join("/")}`,
		},
		labels: {
			"dev.neo.managed": "1",
			"dev.neo.nas": share.spec.name,
			"dev.neo.nas-addr": addr,
		},
	};
}

/** `/mnt/neo/<name>/...` anywhere in a path, written either way (`..` is resolved only in the second reading). */
const NAS_PREFIX = /^\/mnt\/neo\/([a-z][a-z0-9]{0,30})(?:\/|$)/;

/** The one NAS gate: a stack that uses a share waits for it, and starts when the share is mounted again. */
export function createNasGate(storage: NasStorage): StorageGate {
	return {
		depsOf(paths) {
			const found = new Map<string, StackStorageDep>();
			for (const path of paths)
				for (const form of [path, normalise(path)]) {
					const match = NAS_PREFIX.exec(form);
					if (match?.[1]) found.set(match[1], { kind: "nas", share: match[1] });
				}
			return [...found.values()];
		},
		async ready(dep, opts) {
			if (dep.kind !== "nas") return { ok: true, message: null };
			const share = (await storage.list()).find(
				(s) => s.spec.name === dep.share,
			);
			if (!share)
				return {
					ok: false,
					message: `nas-down: ${dep.share} is not a NAS share of this host`,
				};
			if (!dep.folderOnly && !share.purposes.includes("docker"))
				return {
					ok: false,
					message: `nas-down: ${dep.share} is not set up for Docker`,
				};
			if (share.status.state !== "mounted" && opts?.start !== false)
				await storage.ensureMounted(share.spec.name).catch(() => {});
			const again = (await storage.list()).find(
				(s) => s.spec.name === dep.share,
			);
			return again?.status.state === "mounted"
				? { ok: true, message: null }
				: {
						ok: false,
						message: `nas-down: ${dep.share} is not mounted; the stack starts when it is back`,
					};
		},
		onReady(listener) {
			return storage.onChange((mount) => {
				if (mount.status.state === "mounted")
					listener({ kind: "nas", share: mount.spec.name });
			});
		},
	};
}

function normalise(path: string): string {
	const out: string[] = [];
	for (const part of path.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") out.pop();
		else out.push(part);
	}
	return `/${out.join("/")}`;
}
