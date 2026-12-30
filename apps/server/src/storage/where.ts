import { constants, existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import { dirname, posix } from "node:path";
import type { ContainerRecord, ParsedDomain } from "@neo/host";
import {
	type BackedUp,
	DropTarget,
	excludesFor,
	HostFoldersConfig,
	ICLOUD_LOCAL_ROOT,
	IMAGE_PROJECTS,
	isDeniedHostPath,
	MountName,
	NOTES_NAS_FOLDER,
	NOTES_NAS_PATH,
	type PathRef,
	StackBackupConfig,
	StackSource,
	type StorageKind,
	TAKEOUT_LOCAL_ROOT,
	type UsedFolder,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { OFFLOAD_FOLDER } from "../apps/contract.js";
import { stackBackupProjectDir } from "../backups/docker/eligibility.js";
import { readDockerBackup, stackBackupOn } from "../backups/docker/settings.js";
import { hostFolderDenied, withoutNested } from "../backups/folders/paths.js";
import { ItemStore } from "../backups/items/store.js";
import { BackupStore } from "../backups/store.js";
import type { Db } from "../db/open.js";
import {
	backupItem,
	backupSchedule,
	backupStack,
	boxMachine,
	imageProject,
	nasMount,
	setting,
	stack,
	stackEnv,
	stackMount,
	vmBackup,
} from "../db/schema.js";
import { plannedBinds } from "../disk/owners.js";
import { DiskStore } from "../disk/store.js";
import { findNode } from "../disk/tree.js";
import { inTime, isIn, LOOK_MS, walk } from "../files/walk.js";
import { parseDotenv } from "../stacks/dotenv.js";
import { stackLayout } from "../stacks/layout.js";
import { readStackFile } from "../stacks/stack-file.js";
import { readLayout } from "./layout.js";
import type { StorageService } from "./service.js";

// The registry behind Disk > Where things are, the Files sidebar's marks, the defaults of new folders and the one-time move: which
// folders neod uses, who uses each, and every place a path is written (docs/storage-order.md).
//
// `pathRefs` reads every place where a share path, a `/srv` path or a home path is stored: setting rows, table columns, the
// compose file and `.env` of the inline stacks, the libvirt disks. A place that cannot be read or understood is reported as a
// reference with `unreadable: true`, never skipped. `usedFolders` groups the references by folder, adds the fixed system folders,
// the home folder and the roles of the layout, and fills in sizes (last space scan) and whether a backup covers the folder.
//
// Nothing here writes, and nothing here follows a path onto a disk except the optional existence check of the legacy folders.

export interface WhereDeps {
	db: Db;
	storage: Pick<StorageService, "list" | "pathOf">;
	env: {
		/** `NEO_STACKS_ROOT` (`/srv/stacks`). */
		stacksRoot: string;
		/** `NEO_STACKS_STATE` (`/var/lib/neo/stacks`). */
		stacksState: string;
		/** The login user's home folder, or null when this host has none. */
		loginHome: string | null;
		/** The folders the installer made before the storage rule; listed only when they exist. Default `/srv/data`, `/srv/icloud`, `/srv/takeout`. */
		legacyRoots?: string[];
		/** Whether a legacy folder is there (default: the file system). */
		exists?(path: string): boolean;
		/** The host name the folder of this box is made from while none is stored (default: the machine's). */
		hostname?: () => string;
	};
	machines?: {
		/** `uuid`: what a backup schedule is kept under. Without it, no schedule is taken for one of a deleted machine. */
		list(): Promise<({ name: string; uuid?: string } & MachinePaths)[]>;
	};
	/** The containers of this server and of the second computer (`folderUses` only); absent without Docker. */
	containers?: {
		list(): Promise<
			(Pick<ContainerRecord, "name" | "project" | "mounts"> & {
				box: string;
				labels?: Record<string, string>;
			})[]
		>;
	};
	/** This server's volumes (`folderUses` only): the folder behind a share or bind volume, and its compose project. */
	volumes?: {
		list(): Promise<
			{ name: string; folder: string | null; project: string | null }[]
		>;
		/** One of neod's own throwaway containers (a backup, the volume reader): it is no user of the folder. */
		helper(labels: Record<string, string>): boolean;
	};
	/** The folders of shares that do not answer (`silentFolders`): no stack file is read from one. */
	avoid?: readonly string[];
	/** The space scans (default: a store over `db`). */
	disk?: Pick<DiskStore, "roots" | "latest" | "tree">;
}

type UserType = UsedFolder["users"][number]["type"];
interface Found {
	ref: PathRef;
	user: { type: UserType; name: string };
	/** Unreadable because its share is configured no more: no folder of this server is behind it. */
	gone?: true;
}

/** What of this server's files a machine's definition names. */
export interface MachinePaths {
	/** Disk files, the files behind them included: the folder of each is in use. */
	disks: string[];
	/** CD images and shared folders: each is in use itself. */
	paths?: string[];
	/** A disk or image could not be placed. */
	unread?: true;
}

/** The paths a machine's definition names; a volume without a file path is looked up in its pool. */
export async function machinePaths(
	domain: Pick<ParsedDomain, "disks" | "cdroms" | "filesystems">,
	pools: () => Promise<{ name: string; path: string }[]>,
): Promise<MachinePaths> {
	const disks: string[] = [];
	const paths: string[] = [];
	let unread = false;
	const inPool = async (
		pool: string | null,
		volume: string,
	): Promise<string | null> => {
		const dir = (await pools()).find((p) => p.name === pool)?.path;
		if (dir) return posix.join(dir, volume);
		unread = true;
		return null;
	};
	for (const d of domain.disks) {
		const file = d.path || (d.volume ? await inPool(d.pool, d.volume) : null);
		disks.push(...(file ? [file] : []), ...d.backing);
	}
	for (const c of domain.cdroms) {
		const file =
			c.path || (c.image ? await inPool(c.image.pool, c.image.volume) : null);
		if (file) paths.push(file);
	}
	paths.push(...domain.filesystems.map((f) => f.source));
	return { disks, paths, ...(unread ? { unread } : {}) };
}

const DEFAULT_LEGACY_ROOTS = [
	"/srv/data",
	ICLOUD_LOCAL_ROOT,
	TAKEOUT_LOCAL_ROOT,
];
// A path in a `.env` or compose text is listed only when it is the WHOLE value of a key (quotes and blanks trimmed; a `${NAME:-default}`
// or `${NAME-default}` is read as its default first) or the whole source of a compose bind (`/srv/x:/data`). Never a piece of a longer
// value: a secret that holds `=`, `,`, a quote or a space before `/srv` shows nothing of itself.
const PATH_VALUE = /^(?:\/mnt\/neo|\/srv|\/home)\/[^\s"'`:,}\]#]+$/;
// The same with blanks in it and USB drives, for the question of the Files sidebar (`folderUses`), which shows who uses a
// folder and never the text of a file.
const PATH_WITH_BLANKS =
	/^(?:\/mnt\/neo|\/srv|\/home|\/media)\/[^"'`:,}\]#\r\n\t]+$/;
// Where a bind of a stack or a container is named in the question: the shares, `/srv`, homes and USB drives, the folder
// itself included (`/mnt/neo:/data`). Anything else is a system folder, which is asked about anyway.
const BOUND = /^\/(?:mnt|srv|home|media)(?:\/|$)/;
// A default that holds no `$`, `{` or `}`; a nested `${A:-${B:-/srv/n}}` is not read (it lists nothing).
const DEFAULTED = /\$\{[A-Za-z_]\w*:?-([^${}]*)\}/g;
const ASSIGNED = /^[A-Za-z_][\w.-]*=(.*)$/;
const MAPPED = /^["']?[A-Za-z_][\w.-]*["']?:(?:\s+(.*))?$/;

/** The index of the quote that closes a value opened with `q` at 0: `\q` (double quotes) and `''` (single quotes) do not close it. */
function closingQuote(v: string, q: string): number {
	for (let i = 1; i < v.length; i++) {
		const c = v[i];
		if (q === '"' && c === "\\") i++;
		else if (c === q) {
			if (q === "'" && v[i + 1] === "'") i++;
			else return i;
		}
	}
	return -1;
}

/**
 * A value without its quotes and trailing comment. An unterminated quote, or anything but blanks or a comment after the closing quote,
 * gives nothing. An escaped or doubled quote stays in the text (so that it is no path).
 */
function scalarOf(raw: string): string {
	const v = raw.trim();
	const q = v[0];
	if (q === '"' || q === "'" || q === "`") {
		const end = closingQuote(v, q);
		if (end < 0) return "";
		const rest = v.slice(end + 1);
		if (rest.trim() !== "" && !/^\s+#/.test(rest)) return "";
		return v.slice(1, end).trim();
	}
	return v.replace(/\s#.*$/, "").trim();
}

/** The path a value is, when the whole value is one (`bind`: the source of `source:target[:options]`). */
function wholePath(
	raw: string,
	bind: boolean,
	is: RegExp = PATH_VALUE,
): string | null {
	// the defaults first, so that `${DATA:-/srv/data}/media:/media` is the bind source `/srv/data/media`
	let v = scalarOf(raw).replace(DEFAULTED, "$1");
	if (bind) v = v.split(":")[0] ?? "";
	return is.test(v) ? v : null;
}

/** One list entry or flow element: `KEY=value` (an environment entry) or a bind. */
function entryPath(raw: string, is?: RegExp): string | null {
	const u = scalarOf(raw);
	const a = ASSIGNED.exec(u);
	return a ? wholePath(a[1] ?? "", false, is) : wholePath(u, true, is);
}

/** The paths of a `.env` text: the whole value of each `KEY=value` line. */
function envPaths(text: string, is?: RegExp): string[] {
	const out: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const m = /^\s*(?:export\s+)?[A-Za-z_][\w.-]*\s*=(.*)$/.exec(line);
		const p = m ? wholePath(m[1] ?? "", false, is) : null;
		if (p) out.push(p);
	}
	return out;
}

/** The paths of a compose text: whole values of keys, `KEY=value` entries and bind sources. */
function composePaths(text: string, is?: RegExp): string[] {
	const out: string[] = [];
	const push = (p: string | null): void => {
		if (p) out.push(p);
	};
	for (const line of text.split(/\r?\n/)) {
		let l = line.trim();
		if (l === "" || l.startsWith("#")) continue;
		const listed = /^-(\s+|$)/.test(l);
		if (listed) l = l.slice(1).trim();
		const key = MAPPED.exec(l);
		if (key) {
			const v = (key[1] ?? "").trim();
			if (v.startsWith("[") && v.endsWith("]"))
				for (const e of v.slice(1, -1).split(",")) push(entryPath(e, is));
			else if (v.startsWith("{") && v.endsWith("}"))
				for (const e of v.slice(1, -1).split(",")) {
					const kv = MAPPED.exec(e.trim());
					if (kv) push(wholePath(kv[1] ?? "", false, is));
				}
			else push(wholePath(v, false, is));
		} else if (listed) push(entryPath(l, is));
	}
	return out;
}

const ShareFolder = z.looseObject({
	mount: MountName,
	folder: z.string(),
});
const MaybeShareFolder = ShareFolder.nullable();
const IcloudTarget = z.looseObject({
	place: z.enum(["home", "share"]),
	share: MountName.nullable(),
	folder: z.string(),
});
const HostOrShare = z.looseObject({
	share: MountName.nullable(),
	folder: z.string(),
});
/** A Takeout folder: a row stored before the storage order has no `place` (`share: null` is then `/srv/takeout`). */
const TakeoutFolder = z.looseObject({
	place: z.enum(["home", "share"]).optional(),
	share: MountName.nullable(),
	folder: z.string(),
});

const normal = (path: string): string => {
	const n = posix.normalize(path);
	return n.length > 1 ? n.replace(/\/+$/, "") : n;
};
const inside = (root: string, path: string): boolean =>
	path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

/** Every place a path is written, with whose it is. */
async function collect(
	deps: WhereDeps,
	{
		stackFiles = true,
		onMachines,
	}: {
		stackFiles?: boolean;
		onMachines?: (list: { name: string; uuid?: string }[]) => void;
	} = {},
): Promise<Found[]> {
	const found: Found[] = [];
	const configured = new Set<string>(
		deps.db
			.select({ name: nasMount.name })
			.from(nasMount)
			.all()
			.map((m) => m.name),
	);
	const add = (
		user: Found["user"],
		where: PathRef["where"],
		key: string,
		field: string,
		value: string,
	): void => {
		found.push({ user, ref: { where, key, field, value: normal(value) } });
	};
	const broken = (
		user: Found["user"],
		where: PathRef["where"],
		key: string,
		field: string,
		gone = false,
	): void => {
		found.push({
			user,
			ref: { where, key, field, value: "", unreadable: true },
			...(gone ? { gone } : {}),
		});
	};
	const pathOf = (share: string, folder: string): string | null => {
		try {
			return deps.storage.pathOf(share as MountName, folder);
		} catch {
			return null;
		}
	};

	/** A share and folder pair as one reference; the share not being configured any more is a reference that cannot be read. */
	const shareRef = (
		user: Found["user"],
		where: PathRef["where"],
		key: string,
		field: string,
		share: string,
		folder: string,
	): void => {
		const path = pathOf(share, folder);
		if (path === null) broken(user, where, key, field, !configured.has(share));
		else add(user, where, key, field, path);
	};

	/** A setting row: absent is nothing, present and not in the expected shape is an unreadable reference. */
	const row = (key: string): { present: boolean; value: unknown } => {
		const r = deps.db
			.select()
			.from(setting)
			.all()
			.find((s) => s.key === key);
		return { present: r !== undefined, value: r?.value };
	};
	const setting_ = (
		key: string,
		user: Found["user"],
		read: (value: unknown) => boolean,
	): void => {
		const r = row(key);
		if (!r.present) return;
		let ok = false;
		try {
			ok = read(r.value);
		} catch {
			ok = false;
		}
		if (!ok) broken(user, "setting", key, "");
	};

	// ---- settings ----
	const dockerBackups = { type: "backup", name: "Docker backups" } as const;
	setting_("backups.docker", dockerBackups, (value) => {
		const p = z.looseObject({ target: MaybeShareFolder }).safeParse(value);
		if (!p.success) return false;
		if (p.data.target)
			shareRef(
				dockerBackups,
				"setting",
				"backups.docker",
				"target",
				p.data.target.mount,
				p.data.target.folder,
			);
		return true;
	});
	const vmDefaults = { type: "backup", name: "VM backup defaults" } as const;
	setting_("backup.defaults", vmDefaults, (value) => {
		const p = z
			.looseObject({ target: MaybeShareFolder.optional() })
			.safeParse(value);
		if (!p.success) return false;
		if (p.data.target)
			shareRef(
				vmDefaults,
				"setting",
				"backup.defaults",
				"target",
				p.data.target.mount,
				p.data.target.folder,
			);
		return true;
	});
	const isoUser = { type: "iso", name: "ISO folder" } as const;
	setting_("nas", isoUser, (value) => {
		const p = z
			.looseObject({ mount: MountName.nullable(), folder: z.string() })
			.safeParse(value);
		if (!p.success) return false;
		if (p.data.mount)
			shareRef(
				isoUser,
				"setting",
				"nas",
				"folder",
				p.data.mount,
				p.data.folder,
			);
		return true;
	});
	const notesUser = { type: "notes", name: "Notes" } as const;
	setting_("notes.storage", notesUser, (value) => {
		const p = z.looseObject({ share: MountName.nullable() }).safeParse(value);
		if (!p.success) return false;
		if (p.data.share)
			shareRef(
				notesUser,
				"setting",
				"notes.storage",
				"share",
				p.data.share,
				NOTES_NAS_FOLDER,
			);
		return true;
	});
	// Memory's stored conversations, when they are (or are still being moved from or to) a NAS
	const memoryUser = { type: "neod", name: "Memory" } as const;
	setting_("memory.raw", memoryUser, (value) => {
		const place = z.looseObject({
			location: z.enum(["disk", "nas"]),
			share: MountName.optional(),
			folder: z.string().optional(),
		});
		const p = z
			.looseObject({
				at: place,
				moving: place.optional(),
				leftover: place.optional(),
			})
			.safeParse(value);
		if (!p.success) return false;
		for (const field of ["at", "moving", "leftover"] as const) {
			const { location, share, folder } = p.data[field] ?? {
				location: "disk" as const,
			};
			if (location !== "nas") continue;
			if (!share || !folder) return false;
			shareRef(memoryUser, "setting", "memory.raw", field, share, folder);
		}
		return true;
	});
	const appsUser = { type: "apps", name: "App builder" } as const;
	setting_("apps.root", appsUser, (value) => {
		const p = z.looseObject({ path: z.string().nullable() }).safeParse(value);
		if (!p.success) return false;
		if (p.data.path) add(appsUser, "setting", "apps.root", "path", p.data.path);
		return true;
	});
	setting_("apps.offload", appsUser, (value) => {
		const p = z.looseObject({ share: z.string().nullable() }).safeParse(value);
		if (!p.success) return false;
		if (p.data.share)
			shareRef(
				appsUser,
				"setting",
				"apps.offload",
				"share",
				p.data.share,
				OFFLOAD_FOLDER,
			);
		return true;
	});
	const dropUser = { type: "drop", name: "neo Drop" } as const;
	setting_("drop.settings", dropUser, (value) => {
		const p = z.looseObject({ target: DropTarget }).safeParse(value);
		if (!p.success) return false;
		// a local target is in neod's own folder
		if (p.data.target.kind === "nas")
			shareRef(
				dropUser,
				"setting",
				"drop.settings",
				"target",
				p.data.target.share,
				p.data.target.subdir,
			);
		return true;
	});
	const takeoutUser = { type: "takeout", name: "Google Takeout" } as const;
	setting_("backups.takeout", takeoutUser, (value) => {
		const p = z
			.looseObject({
				settings: z
					.looseObject({ source: TakeoutFolder, archive: TakeoutFolder })
					.nullable(),
			})
			.safeParse(value);
		if (!p.success) return false;
		for (const field of ["source", "archive"] as const) {
			const loc = p.data.settings?.[field];
			if (!loc) continue;
			if (loc.place === "home") {
				// in the login user's home folder; without a known home folder the path cannot be named
				if (deps.env.loginHome)
					add(
						takeoutUser,
						"setting",
						"backups.takeout",
						`settings.${field}`,
						`${deps.env.loginHome}/${loc.folder}`,
					);
				else
					broken(
						takeoutUser,
						"setting",
						"backups.takeout",
						`settings.${field}`,
					);
			} else if (loc.share === null)
				add(
					takeoutUser,
					"setting",
					"backups.takeout",
					`settings.${field}`,
					`${TAKEOUT_LOCAL_ROOT}/${loc.folder}`,
				);
			else
				shareRef(
					takeoutUser,
					"setting",
					"backups.takeout",
					`settings.${field}`,
					loc.share,
					loc.folder,
				);
		}
		return true;
	});

	// ---- tables ----
	for (const m of deps.db.select().from(nasMount).all()) {
		const user = { type: "neod", name: `Share ${m.name}` } as const;
		const path = pathOf(m.name, "");
		if (path === null) broken(user, "table", `nas_mount:${m.name}`, "name");
		else add(user, "table", `nas_mount:${m.name}`, "name", path);
	}

	for (const r of deps.db.select().from(backupSchedule).all()) {
		const user = { type: "backup", name: "VM backups" } as const;
		const key = `backup_schedule:${r.machineUuid}`;
		const p = ShareFolder.safeParse(r.target);
		if (p.success)
			shareRef(user, "table", key, "target", p.data.mount, p.data.folder);
		else broken(user, "table", key, "target");
	}

	const seenBackups = new Set<string>();
	for (const r of deps.db.select().from(vmBackup).all()) {
		if (r.state === "failed") continue;
		const user = {
			type: "backup",
			name: `Backups of ${r.machineName}`,
		} as const;
		const key = `vm_backup:${r.machineName}`;
		if (r.format === "restic") {
			if (r.repoDir === null) continue;
			const id = `${key}|repo|${r.repoDir}`;
			if (seenBackups.has(id)) continue;
			seenBackups.add(id);
			add(user, "table", key, "repo_dir", r.repoDir);
			continue;
		}
		// `<folder>/<machine dir>/<yyyymmdd-hhmmss>`: the folder is what the owner chose
		const parts = r.path.split("/");
		const folder = parts.length >= 3 ? parts.slice(0, -2).join("/") : null;
		const id = `${key}|${r.mount}|${folder}`;
		if (seenBackups.has(id)) continue;
		seenBackups.add(id);
		if (folder === null) broken(user, "table", key, "path");
		else shareRef(user, "table", key, "path", r.mount, folder);
	}

	for (const r of deps.db.select().from(backupItem).all()) {
		const key = `backup_item:${r.id}`;
		const config = z.looseObject({}).safeParse(r.config);
		if (!config.success) {
			broken({ type: "backup", name: r.name }, "table", key, "config");
			continue;
		}
		const c = config.data as Record<string, unknown>;
		// the kind is the row's, never in its config; the rows of a stack, a machine or another server name no folder of this one
		switch (r.kind) {
			case "icloud": {
				const user = { type: "icloud", name: "iCloud" } as const;
				// an account made before Drive and Photos had folders of their own has one `destination`; a newer one a `drive` and a
				// `photos` folder, each in the home folder or on a share
				for (const field of ["drive", "photos"] as const) {
					const t = c[field];
					if (t === undefined || t === null) continue;
					const target = IcloudTarget.safeParse(t);
					if (!target.success) {
						broken(user, "table", key, `config.${field}`);
					} else if (target.data.place === "share" && target.data.share) {
						shareRef(
							user,
							"table",
							key,
							`config.${field}`,
							target.data.share,
							target.data.folder,
						);
					} else if (deps.env.loginHome) {
						add(
							user,
							"table",
							key,
							`config.${field}`,
							`${deps.env.loginHome}/${target.data.folder}`,
						);
					}
				}
				if (
					c.destination === undefined &&
					(c.drive !== undefined || c.photos !== undefined)
				)
					break;
				const p = HostOrShare.safeParse(c.destination);
				if (!p.success) {
					broken(user, "table", key, "config.destination");
					break;
				}
				if (p.data.share === null)
					add(
						user,
						"table",
						key,
						"config.destination",
						`${ICLOUD_LOCAL_ROOT}/${p.data.folder}`,
					);
				else
					shareRef(
						user,
						"table",
						key,
						"config.destination",
						p.data.share,
						p.data.folder,
					);
				break;
			}
			case "host-folders": {
				const user = { type: "backup", name: r.name } as const;
				const p = z.array(z.string()).safeParse(c.paths);
				if (!p.success) broken(user, "table", key, "config.paths");
				else
					for (const [i, path] of p.data.entries())
						add(user, "table", key, `config.paths.${i}`, path);
				break;
			}
			default:
		}
	}

	const stackNames = new Map(
		deps.db
			.select()
			.from(stack)
			.all()
			.map((s) => [s.id, s.name]),
	);
	for (const m of deps.db.select().from(stackMount).all()) {
		if (m.kind !== "bind" && m.kind !== "nas") continue;
		const name = stackNames.get(m.stackId) ?? m.stackId;
		add(
			{ type: "stack", name },
			"stack_mount",
			name,
			`${m.service}:${m.target}`,
			m.source,
		);
	}

	for (const p of deps.db.select().from(imageProject).all()) {
		const user = { type: "apps", name: p.name } as const;
		const key = `image_project:${p.name}`;
		// null: the usual place (`ImageProjectService.folderOf`)
		add(
			user,
			"table",
			key,
			"folder",
			p.folder ??
				posix.join(deps.env.stacksRoot, IMAGE_PROJECTS.FOLDER, p.name),
		);
		if (p.offloadShare)
			shareRef(
				user,
				"table",
				key,
				"offload_share",
				p.offloadShare,
				OFFLOAD_FOLDER,
			);
	}

	// ---- the compose file and .env of every inline stack ----
	for (const s of stackFiles ? deps.db.select().from(stack).all() : []) {
		if (s.sourceKind !== "inline") continue;
		const user = { type: "stack", name: s.name } as const;
		let layout: ReturnType<typeof stackLayout>;
		try {
			layout = stackLayout(
				{ projects: deps.env.stacksRoot, state: deps.env.stacksState },
				{ id: s.id, name: s.name, source: StackSource.parse(s.source) },
			);
		} catch {
			broken(user, "compose", s.name, "compose.yaml");
			continue;
		}
		for (const [where, file, field] of [
			["compose", layout.composeFile, "compose.yaml"],
			["env", layout.dotEnv, ".env"],
		] as const) {
			// Looked at first, one link after the other: the read below is synchronous, and a link into a share that went
			// silent would hold up the whole server.
			const at = await walk(file, {
				disk: (path) => path,
				avoid: deps.avoid ?? [],
				ms: LOOK_MS,
			});
			if (at.type === "silent" || at.type === "avoided") {
				broken(user, where, s.name, field);
				continue;
			}
			let text: string | null;
			try {
				text = readStackFile(file, {
					root: layout.projectDir,
					home: deps.env.loginHome ?? null,
				});
			} catch {
				// also a file neod does not read: what it names cannot be told
				broken(user, where, s.name, field);
				continue;
			}
			if (text === null) {
				// a folder where the file belongs
				if (existsSync(file)) broken(user, where, s.name, field);
				continue;
			}
			const paths = where === "env" ? envPaths(text) : composePaths(text);
			for (const token of new Set(paths))
				add(user, where, s.name, field, token);
		}
	}

	// ---- libvirt disks ----
	if (deps.machines) {
		let list: ({ name: string; uuid?: string } & MachinePaths)[] | null = null;
		try {
			list = await deps.machines.list();
			onMachines?.(list);
		} catch {
			broken(
				{ type: "machine", name: "Machines" },
				"libvirt",
				"machines",
				"disks",
			);
		}
		for (const m of list ?? []) {
			const user = { type: "machine", name: m.name } as const;
			for (const disk of m.disks) add(user, "libvirt", m.name, "disk", disk);
			for (const path of m.paths ?? [])
				add(user, "libvirt", m.name, "path", path);
			if (m.unread) broken(user, "libvirt", m.name, "disk");
		}
	}

	return found;
}

/** One use of a folder, with where it is written (`field` of a stack's own project folder: `project`). */
export interface FolderUseRef {
	path: string;
	type: UserType;
	name: string;
	field: string;
	/** A stack or a container of the second computer. */
	second?: true;
}

/** A compose or `.env` file larger than this is not one a person wrote. */
const STACK_TEXT_BYTES = 1024 * 1024;

/**
 * The text of a stack's file, or null when there is none. A link is followed only while it stays in the stack's folder
 * (a repository may bring one; a container may put one there), and nothing in a folder of `avoid` is touched. Anything
 * else, and what is no regular file of a sane size or gives no answer, throws.
 */
async function stackText(
	folder: string,
	file: string,
	avoid: readonly string[],
): Promise<string | null> {
	const look = (path: string) =>
		walk(path, { disk: (p) => p, avoid, ms: LOOK_MS });
	const at = await look(file);
	if (at.type === "missing") return null;
	const root = await look(folder);
	if (at.type !== "file" || root.type !== "dir" || !isIn(root.real, at.real))
		throw new Error("not a file of this stack");
	const read = async (): Promise<string> => {
		const handle = await open(
			at.real,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const st = await handle.stat();
			if (!st.isFile() || st.size > STACK_TEXT_BYTES)
				throw new Error("not a plain file");
			return await handle.readFile("utf8");
		} finally {
			await handle.close();
		}
	};
	const text = await inTime<string | null>(read(), LOOK_MS, () => null);
	if (text === null) throw new Error("no answer");
	return text;
}

// `${NAME}`, `${NAME:-default}` and `$NAME`; `$$` is a dollar and stays
const VARIABLE =
	/\$\$|\$\{([A-Za-z_]\w*)(?::?[-?][^${}]*)?\}|\$([A-Za-z_]\w*)/g;
// a value that can be a part of a path (none is longer) and cannot change what the text around it says
const PATH_PART = /^[^\r\n"'`{}[\]#:]{1,4096}$/;

/**
 * Fills in the variables of one stack that have such a value, as Compose does it; the rest stays as written. A stack whose
 * variables add more than a stack file may hold throws.
 */
function filler(values: ReadonlyMap<string, string>): (text: string) => string {
	let room = STACK_TEXT_BYTES;
	return (text) =>
		text.replace(VARIABLE, (all, braced?: string, bare?: string) => {
			const value = values.get(braced ?? bare ?? "");
			if (value === undefined || !PATH_PART.test(value)) return all;
			room -= value.length;
			if (room < 0) throw new Error("too much to fill in");
			return value;
		});
}

/**
 * What one stack uses: its project folder, and what its compose file and `.env` name, more generously than `pathRefs`: a
 * path with blanks counts, and so does a folder of a USB drive, a relative bind and a bind made of variables (the `.env`
 * and the plain variables neod keeps; never a secret). Of a stack on the second computer this server has no files: its
 * compose text is the one it was saved with, and a `.env` there is not read.
 */
async function stackUses(
	deps: WhereDeps,
	s: typeof stack.$inferSelect,
	/** The path is on a share or a drive, whose files are gone while it is not there. */
	mayBeAway: (path: string) => boolean,
	unread: () => void,
): Promise<FolderUseRef[]> {
	const uses: FolderUseRef[] = [];
	const add = (path: string, field: string) =>
		uses.push({ path: normal(path), type: "stack", name: s.name, field });
	try {
		const layout = stackLayout(
			{ projects: deps.env.stacksRoot, state: deps.env.stacksState },
			{ id: s.id, name: s.name, source: StackSource.parse(s.source) },
		);
		add(layout.projectDir, "project");
		const text = async (file: string) =>
			s.box === "local"
				? stackText(layout.projectDir, file, deps.avoid ?? [])
				: null;
		const saved =
			s.box === "local" ? await text(layout.composeFile) : s.composeDraft;
		// a share that is disconnected is an empty folder: what the file there binds is not known
		if (saved === null && mayBeAway(layout.projectDir)) unread();
		const compose = saved ?? "";
		// a `.env` may be a link into the home folder, which neod itself cannot enter: that matters when the compose file needs it
		const env = await text(layout.dotEnv).then(
			(written) => written ?? "",
			() => null,
		);

		const values = new Map<string, string>();
		const filled = filler(values);
		for (const { key, value } of parseDotenv(env ?? "").entries)
			values.set(key, filled(value));
		for (const row of deps.db
			.select()
			.from(stackEnv)
			.where(eq(stackEnv.stackId, s.id))
			.all())
			if (row.kind === "plain" && row.valuePlain !== null)
				values.set(row.key, row.valuePlain);

		// parsed as written and filled in afterwards, as Compose does it: a value may be anything but YAML
		const binds = plannedBinds(
			compose,
			layout.composeDir,
			filled,
			STACK_TEXT_BYTES,
		);
		const full = filled(compose);
		// not YAML: the lines below still count, but what it binds is not known
		if (binds === null) unread();
		else if (env === null && full.replaceAll("$$", "").includes("$")) unread();
		const paths = [
			...composePaths(full, PATH_WITH_BLANKS),
			...envPaths(filled(env ?? ""), PATH_WITH_BLANKS),
			// a relative bind stays listed: a link in the stack's folder may lead anywhere
			...(binds ?? [])
				.map((b) => b.source)
				.filter((p) => BOUND.test(p) || isIn(layout.projectDir, p)),
		];
		for (const path of new Set(paths)) add(path, "compose");
	} catch {
		unread();
	}
	return uses;
}

/** A folder that a backup only reads: it is not listed. */
const ONLY_READ = /^config\.paths\b/;

/**
 * The folders neod fills or an app uses, one entry per use: what the Files sidebar marks and asks about. Unlike
 * `usedFolders` nothing is grouped or measured, a stack on this server also uses its own project folder, and a folder that
 * a backup only reads is not listed (the backup does not manage it; `folderBackups`). `unread` is told when something that
 * may name any folder could not be read.
 */
export async function folderUses(
	deps: WhereDeps,
	unread: () => void = () => {},
): Promise<FolderUseRef[]> {
	// asked first: Docker answers while the rest is read
	const listed = deps.containers?.list().catch(() => null);
	const listedVolumes = deps.volumes?.list().catch(() => null);
	const stacks = deps.db.select().from(stack).all();
	const boxOf = new Map<string | null, string>(
		stacks.map((s) => [s.name, s.box]),
	);
	const shares = deps.db
		.select({ name: nasMount.name })
		.from(nasMount)
		.all()
		.map(({ name }) => deps.storage.pathOf(name as MountName));

	const onShare = (path: string) => shares.some((share) => inside(share, path));

	const uses: FolderUseRef[] = [];
	/** Of the second computer only what it uses of a share counts: its other paths are folders of that computer. */
	const add = (use: FolderUseRef, box = "local"): void => {
		if (box === "local") uses.push(use);
		else if (onShare(use.path)) uses.push({ ...use, second: true });
	};

	for (const { ref, user, gone } of await collect(deps, {
		stackFiles: false,
	})) {
		if (ref.unreadable) {
			if (!gone && !ONLY_READ.test(ref.field)) unread();
			continue;
		}
		if (ref.key.startsWith("nas_mount:") || ONLY_READ.test(ref.field)) continue;
		add(
			{
				path:
					ref.where === "libvirt" && ref.field === "disk"
						? dirname(ref.value)
						: ref.value,
				type: user.type,
				name: user.name,
				field: ref.field,
			},
			user.type === "stack" ? boxOf.get(user.name) : undefined,
		);
	}
	const mayBeAway = (path: string) =>
		onShare(path) || inside("/media/neo", path);
	for (const s of stacks)
		for (const use of await stackUses(deps, s, mayBeAway, unread))
			add(use, s.box);

	// what is bound right now, whoever wrote it: also containers neod did not start
	const containers = await listed;
	if (containers === null) unread();
	// a named volume can be a folder (a NAS share, a bind): Docker says of its mount only the volume's own `_data`
	const volumes = await listedVolumes;
	if (volumes === null) unread();
	const folders = new Map<string, string>();
	for (const v of volumes ?? []) {
		if (!v.folder || !BOUND.test(v.folder)) continue;
		folders.set(v.name, normal(v.folder));
		// a stopped stack ran `compose down`: its volume has no container and is still its own
		if (v.project !== null && boxOf.get(v.project) === "local")
			add({
				path: normal(v.folder),
				type: "stack",
				name: v.project,
				field: "container",
			});
	}
	for (const c of containers ?? []) {
		// a stack's containers are on the computer the stack is on; elsewhere the project only has the same name
		const owner =
			c.project !== null && boxOf.get(c.project) === c.box
				? ({ type: "stack", name: c.project } as const)
				: ({ type: "container", name: c.name } as const);
		const helper = deps.volumes?.helper(c.labels ?? {}) === true;
		for (const m of c.mounts ?? []) {
			const path =
				m.type === "bind"
					? BOUND.test(m.source) && normal(m.source)
					: // a volume of the same name on the second computer is another volume
						c.box === "local" && !helper && folders.get(m.volume ?? "");
			if (path) add({ path, ...owner, field: "container" }, c.box);
		}
	}
	return uses;
}

/**
 * The folders the folder backups copy, with the backup's name. One that lies in another of the same backup is left out:
 * the backup copies it with that one, and goes on without it.
 */
export function folderBackups(db: Db): { name: string; path: string }[] {
	return db
		.select()
		.from(backupItem)
		.where(eq(backupItem.kind, "host-folders"))
		.all()
		.flatMap(({ name, config }) => {
			const c = z.looseObject({ paths: z.array(z.string()) }).safeParse(config);
			return withoutNested(c.data?.paths ?? []).map((path) => ({
				name,
				path: normal(path),
			}));
		});
}

/** Every place a share path, a `/srv` path or a home path is written. A place that cannot be read is there with `unreadable: true`. */
export async function pathRefs(deps: WhereDeps): Promise<PathRef[]> {
	return (await collect(deps)).map((f) => f.ref);
}

// ---- used folders ----

const KIND_ORDER: StorageKind[] = ["yours", "apps", "neod"];

const PURPOSE: Record<UserType, string> = {
	stack: "Files of a Docker stack",
	machine: "Disks of virtual machines",
	backup: "Backups",
	icloud: "Copy of iCloud",
	takeout: "Google Takeout",
	notes: "Notes",
	iso: "Installation images",
	apps: "Apps built in neod",
	drop: "neo Drop",
	neod: "A NAS share neod mounts",
	container: "Files of a Docker container",
};

const KIND_OF_USER: Record<UserType, StorageKind> = {
	stack: "apps",
	machine: "neod",
	backup: "neod",
	icloud: "yours",
	takeout: "yours",
	notes: "neod",
	iso: "neod",
	apps: "apps",
	drop: "apps",
	neod: "neod",
	container: "apps",
};

interface Entry {
	path: string;
	kind: StorageKind | null;
	purpose: string | null;
	fixed: boolean;
	users: Map<string, UsedFolder["users"][number]>;
}

/** The text a user shows in "used by": the same name and type once, with all its references. */
function addUser(entry: Entry, found: Found): void {
	const id = `${found.user.type}|${found.user.name}`;
	const user = entry.users.get(id) ?? {
		type: found.user.type,
		name: found.user.name,
		refs: [],
	};
	user.refs.push(found.ref);
	entry.users.set(id, user);
}

export async function usedFolders(deps: WhereDeps): Promise<UsedFolder[]> {
	const { env } = deps;
	const hostname = env.hostname ?? osHostname;
	const exists = env.exists ?? existsSync;
	const layout = readLayout(deps.db, hostname);
	const entries = new Map<string, Entry>();
	const entry = (path: string): Entry => {
		let e = entries.get(path);
		if (!e) {
			e = { path, kind: null, purpose: null, fixed: false, users: new Map() };
			entries.set(path, e);
		}
		return e;
	};

	// fixed system folders: the installer, the helper or the self-update expect them here
	const fixed: [string, StorageKind, string][] = [
		["/opt/neo", "neod", "neod's program files and its releases"],
		["/var/lib/neo", "neod", "neod's database, key, jobs and state"],
		["/etc/neo", "neod", "neod's settings and update keys"],
		[
			"/var/lib/neo-update",
			"neod",
			"The update packages neod keeps for the next update and the way back",
		],
		["/var/lib/libvirt", "neod", "Virtual machines: their disks and settings"],
		[normal(env.stacksRoot), "apps", "The project files of the Docker stacks"],
		[
			NOTES_NAS_PATH,
			"neod",
			"Where the Notes folder of the NAS is bound for neod",
		],
		[
			"/var/lib/neomemorynas",
			"neod",
			"Where the Memory folder of the NAS is bound for neod",
		],
		["/media/neo", "neod", "Where USB drives are mounted"],
	];
	for (const [path, kind, purpose] of fixed)
		Object.assign(entry(path), { kind, purpose, fixed: true });
	const fixedPaths = fixed.map(([p]) => p).sort((a, b) => b.length - a.length);

	// legacy folders of the installer, only when they are there
	for (const path of env.legacyRoots ?? DEFAULT_LEGACY_ROOTS)
		if (exists(path))
			Object.assign(entry(normal(path)), {
				kind: "yours",
				purpose: "A folder from before the storage rule, to be moved",
			});

	if (env.loginHome)
		Object.assign(entry(normal(env.loginHome)), {
			kind: "yours",
			purpose: "The home folder of the login user",
		});

	// the roles of the layout
	const neoMount = layout.neoShare ? safePathOf(deps, layout.neoShare) : null;
	const homeMount = layout.homeShare
		? safePathOf(deps, layout.homeShare)
		: null;
	if (layout.neoShare && neoMount) {
		const box = layout.boxFolders.local;
		if (box)
			Object.assign(entry(normal(`${neoMount}/${box}`)), {
				kind: "neod",
				purpose: "This server's folder on neod's share",
			});
	}
	if (homeMount)
		Object.assign(entry(normal(homeMount)), {
			kind: "yours",
			purpose: "The Home share: your files on the NAS",
		});

	// everything that is written somewhere
	/** The machines of this server that exist (name to uuid), when that can be told. */
	let machines: Map<string, string> | null = null;
	const written = await collect(deps, {
		onMachines: (list) => {
			if (list.every((m) => m.uuid))
				machines = new Map(list.map((m) => [m.name, m.uuid as string]));
		},
	});
	for (const found of written) {
		if (found.ref.unreadable) continue;
		// a share's own mount point is not a folder somebody uses
		if (found.ref.where === "table" && found.ref.key.startsWith("nas_mount:"))
			continue;
		const raw =
			found.ref.where === "libvirt"
				? dirname(found.ref.value)
				: found.ref.value;
		const path = normal(raw);
		const owner = fixedPaths.find((f) => inside(f, path));
		const e = entry(owner ?? path);
		addUser(e, found);
	}

	const disk = deps.disk ?? new DiskStore(deps.db);
	const sizes = await sizesOf(disk, [...entries.keys()]);
	const cover = coverageOf(deps, machines);

	const out: UsedFolder[] = [];
	for (const e of entries.values()) {
		const users = [...e.users.values()];
		if (e.kind === null && users.length === 0) continue;
		// a backup that copies a folder does not make it neod's
		const using = users.filter((u) =>
			u.refs.some((ref) => !ONLY_READ.test(ref.field)),
		);
		const copied = users.length > 0 && using.length === 0;
		const first = using[0]?.type;
		// what lies in the home folder is the owner's, whoever else copies it
		const home = env.loginHome && inside(normal(env.loginHome), e.path);
		const kind =
			e.kind ??
			(copied && home
				? "yours"
				: kindOf(e.path, using, layout, neoMount, homeMount));
		out.push({
			path: e.path,
			kind,
			purpose:
				e.purpose ??
				(first
					? PURPOSE[first]
					: copied
						? "A folder a backup copies"
						: "A folder neod uses"),
			users,
			backedUp: cover(e.path, e.fixed, users, stacksAround(e.path, entries)),
			sizeBytes: sizes.get(e.path)?.size ?? null,
			sizeAt: sizes.get(e.path)?.at ?? null,
			fixed: e.fixed,
		});
	}
	return out.sort(
		(a, b) =>
			KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
			(a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
	);
}

function safePathOf(deps: WhereDeps, share: string): string | null {
	try {
		return deps.storage.pathOf(share as MountName);
	} catch {
		return null;
	}
}

/** The kind of a folder that no fixed rule names: below the home share it is yours; below `<neo share>/<box>/docker` it is apps. */
function kindOf(
	path: string,
	users: UsedFolder["users"],
	layout: ReturnType<typeof readLayout>,
	neoMount: string | null,
	homeMount: string | null,
): StorageKind {
	if (homeMount && inside(normal(homeMount), path)) return "yours";
	if (neoMount && inside(normal(neoMount), path)) {
		const rest = path.slice(normal(neoMount).length + 1).split("/");
		if (rest[1] === "docker") return "apps";
		if (layout.neoShare) return "neod";
	}
	const first = users[0];
	return first ? KIND_OF_USER[first.type] : "neod";
}

/** Sizes from the newest scan that contains the folder: the scan of the deepest root that holds it. */
async function sizesOf(
	disk: Pick<DiskStore, "roots" | "latest" | "tree">,
	paths: string[],
): Promise<Map<string, { size: number; at: number }>> {
	const out = new Map<string, { size: number; at: number }>();
	const roots = disk.roots("local").sort((a, b) => b.length - a.length);
	for (const path of paths) {
		for (const root of roots) {
			if (!inside(root, path)) continue;
			const scan = disk.latest("local", root);
			const tree = scan ? await disk.tree(scan.id) : undefined;
			const node = tree ? findNode(tree, path) : undefined;
			if (scan && node) {
				out.set(path, {
					size: node.size,
					at: scan.finishedAt ?? scan.startedAt,
				});
				break;
			}
		}
	}
	return out;
}

/** The apps that use a folder around `path`: their backup copies all that lies below what they use. */
function stacksAround(
	path: string,
	entries: ReadonlyMap<
		string,
		{ path: string; users: ReadonlyMap<string, UsedFolder["users"][number]> }
	>,
): UsedFolder["users"] {
	return [...entries.values()]
		.filter((e) => e.path !== path && inside(e.path, path))
		.flatMap((e) => [...e.users.values()])
		.filter((u) => u.type === "stack");
}

/**
 * Whether a backup that is switched on holds a folder. "yes" only when nothing at or below it is left out, judged by what the
 * jobs copy:
 *   - a folder backup copies what it lists, without its excludes, neod's own folders, Docker's data and mounted shares and
 *     drives (`folders/jobs.ts`). A drive the owner mounted below a listed folder by hand is not seen here;
 *   - the backup of neod copies all of `/srv/stacks` and parts of `/var/lib/neo` and `/etc/neo` (`neo-self/paths.ts`);
 *   - the backup of a stack copies its project folder, one of those below `/srv/stacks` unless it was made from a folder;
 *   - the backup of a machine copies its disks and definition, not the other files below `/var/lib/libvirt`.
 * Without a repository only machines are backed up. A folder that only holds backups is in none; anything else is not known,
 * and so is a folder that a folder backup leaves out while a stack or a machine uses it (a stack also a folder around it)
 * whose own backup runs: it may hold it.
 */
function coverageOf(
	deps: WhereDeps,
	machines: ReadonlyMap<string, string> | null,
): (
	path: string,
	fixed: boolean,
	users: UsedFolder["users"],
	around: UsedFolder["users"],
) => BackedUp {
	const { db } = deps;
	const stacksRoot = normal(deps.env.stacksRoot);
	const ownFolderBelow = (s: typeof stack.$inferSelect): boolean => {
		try {
			const { projectDir } = stackLayout(
				{ projects: deps.env.stacksRoot, state: deps.env.stacksState },
				{ id: s.id, name: s.name, source: StackSource.parse(s.source) },
			);
			return inside(stacksRoot, normal(projectDir));
		} catch {
			return false;
		}
	};
	const docker = readDockerBackup(db);
	const items =
		docker.target && docker.initialised
			? new ItemStore(db).all().filter((i) => i.enabled)
			: [];
	const neoOn = items.some((i) => i.kind === "neo");
	const folders = items.flatMap((i) => {
		const config = HostFoldersConfig.safeParse(i.config);
		return i.kind === "host-folders" && config.success ? [config.data] : [];
	});
	const denied = hostFolderDenied(null);

	/** What the folder backups hold of a folder; null when none reaches it. */
	const copied = (path: string): BackedUp | null => {
		// the Notes folder of the NAS is a mount, and no backup goes into one
		if (path === NOTES_NAS_PATH || isDeniedHostPath(path, denied)) return null;
		let held: BackedUp | null = null;
		for (const { paths, excludes } of folders) {
			const whole = paths.some((p) => inside(normal(p), path));
			if (!whole && !paths.some((p) => inside(path, normal(p)))) continue;
			if (whole && !excludes.length && !excludesFor(path, denied).length)
				return "yes";
			// restic leaves out a folder with that name wherever it is, and all below it
			if (whole && excludes.some((e) => path.split("/").includes(e)))
				held ??= "no";
			else held = "partly";
		}
		return held;
	};
	/** The apps of this server whose own backup runs. */
	const backedUpStacks =
		docker.target && docker.initialised
			? db
					.select()
					.from(stack)
					.all()
					.filter(
						(s) =>
							s.box === "local" &&
							s.deployedRev !== null &&
							stackBackupOn(docker, new ItemStore(db).overlay(s.id)),
					)
			: [];
	const schedules = new BackupStore(db).enabledSchedules();
	const stacksHeld = (): BackedUp => {
		if (neoOn) return "yes";
		const configs = new Map(
			db
				.select()
				.from(backupStack)
				.all()
				.map((r) => [r.stackId, StackBackupConfig.safeParse(r.config).data]),
		);
		const on = backedUpStacks.some(
			(s) =>
				ownFolderBelow(s) && stackBackupProjectDir(configs.get(s.id) ?? null),
		);
		return on ? "partly" : "no";
	};
	/** Whether the app or the machine has a backup of its own that runs. */
	const ownBackupOn = (user: UsedFolder["users"][number]): boolean => {
		if (user.type === "stack")
			return backedUpStacks.some((s) => s.name === user.name);
		if (user.type !== "machine") return false;
		// which machine a schedule is for cannot be told: any of them may be this one's
		if (!machines) return schedules.length > 0;
		return schedules.some((m) => m.uuid === machines.get(user.name));
	};
	const fixedHeld = (path: string): BackedUp => {
		if (path === "/var/lib/neo" || path === "/etc/neo")
			return neoOn ? "partly" : "no";
		if (path === stacksRoot) return stacksHeld();
		if (path === "/var/lib/libvirt") {
			// a machine of the second computer has its disks there
			const away = db.select().from(boxMachine).all();
			const here = machines && new Set(machines.values());
			return schedules.some(
				(m) =>
					here?.has(m.uuid) !== false &&
					!away.some((box) => box.machines.includes(m.uuid)),
			)
				? "partly"
				: "no";
		}
		return "no";
	};
	return (path, fixed, users, around) => {
		const held = copied(path);
		if (held === "yes") return held;
		if (fixed) {
			const own = fixedHeld(path);
			return own === "no" ? (held ?? "no") : own;
		}
		// the backup of the app or the machine that uses it may hold what a folder backup leaves out
		if (held === "no" && [...users, ...around].some(ownBackupOn))
			return "unknown";
		if (held) return held;
		if (users.length > 0 && users.every((u) => u.type === "backup"))
			return "no";
		return "unknown";
	};
}
