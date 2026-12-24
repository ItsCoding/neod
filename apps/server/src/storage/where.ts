import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import { dirname, posix } from "node:path";
import {
	type BackedUp,
	ICLOUD_LOCAL_ROOT,
	MountName,
	NOTES_NAS_FOLDER,
	type PathRef,
	StackSource,
	type StorageKind,
	TAKEOUT_LOCAL_ROOT,
	type UsedFolder,
} from "@neo/shared";
import { z } from "zod";
import { OFFLOAD_FOLDER } from "../apps/contract.js";
import type { Db } from "../db/open.js";
import {
	backupItem,
	backupSchedule,
	imageProject,
	nasMount,
	setting,
	stack,
	stackMount,
	vmBackup,
} from "../db/schema.js";
import { DiskStore } from "../disk/store.js";
import { findNode } from "../disk/tree.js";
import { stackLayout } from "../stacks/layout.js";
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
		list(): Promise<{ name: string; disks: string[] }[]>;
	};
	/** The space scans (default: a store over `db`). */
	disk?: Pick<DiskStore, "roots" | "latest" | "tree">;
}

type UserType = UsedFolder["users"][number]["type"];
interface Found {
	ref: PathRef;
	user: { type: UserType; name: string };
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
// The same with blanks in it, for the question of the Files sidebar (`folderUses`), which shows who uses a folder and never
// the text of a file.
const PATH_WITH_BLANKS = /^(?:\/mnt\/neo|\/srv|\/home)\/[^"'`:,}\]#\r\n\t]+$/;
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
async function collect(deps: WhereDeps): Promise<Found[]> {
	const found: Found[] = [];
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
	): void => {
		found.push({
			user,
			ref: { where, key, field, value: "", unreadable: true },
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
		if (path === null) broken(user, where, key, field);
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
		const config = z
			.looseObject({ kind: z.string().optional() })
			.safeParse(r.config);
		if (!config.success) {
			broken({ type: "backup", name: r.name }, "table", key, "config");
			continue;
		}
		const c = config.data as Record<string, unknown>;
		switch (c.kind) {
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
			case "machine": {
				const user = { type: "backup", name: r.name } as const;
				if (c.target === undefined || c.target === null) break;
				const p = ShareFolder.safeParse(c.target);
				if (!p.success) broken(user, "table", key, "config.target");
				else
					shareRef(
						user,
						"table",
						key,
						"config.target",
						p.data.mount,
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
			case "stack": {
				const user = { type: "backup", name: r.name } as const;
				const p = z
					.array(z.looseObject({ source: z.string() }))
					.optional()
					.safeParse(c.bindMounts);
				if (!p.success) broken(user, "table", key, "config.bindMounts");
				else
					for (const [i, m] of (p.data ?? []).entries())
						add(user, "table", key, `config.bindMounts.${i}.source`, m.source);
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
		if (p.folder) add(user, "table", key, "folder", p.folder);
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
	for (const s of deps.db.select().from(stack).all()) {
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
			let text: string;
			try {
				text = await readFile(file, "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT")
					broken(user, where, s.name, field);
				continue;
			}
			const paths = where === "env" ? envPaths(text) : composePaths(text);
			for (const token of new Set(paths))
				add(user, where, s.name, field, token);
		}
	}

	// ---- libvirt disks ----
	if (deps.machines) {
		let list: { name: string; disks: string[] }[] | null = null;
		try {
			list = await deps.machines.list();
		} catch {
			broken(
				{ type: "machine", name: "Machines" },
				"libvirt",
				"machines",
				"disks",
			);
		}
		for (const m of list ?? [])
			for (const disk of m.disks)
				add({ type: "machine", name: m.name }, "libvirt", m.name, "disk", disk);
	}

	return found;
}

/** One use of a folder, with where it is written (`field` of a stack's own project folder: `project`). */
export interface FolderUseRef {
	path: string;
	type: UserType;
	name: string;
	field: string;
	/** A stack of the second computer. */
	second?: true;
}

/** A compose or `.env` file larger than this is not one a person wrote. */
const STACK_TEXT_BYTES = 1024 * 1024;

/**
 * The text of a stack's file, or null when there is none. Nothing is followed: a link on the way (a repository or a
 * container can put one there) or anything but a regular file of a sane size throws.
 */
async function stackText(folder: string, file: string): Promise<string | null> {
	const steps = posix.relative(folder, file).split("/");
	try {
		let at = folder;
		for (const [i, step] of steps.entries()) {
			at = posix.join(at, step);
			const st = await lstat(at);
			if (i < steps.length - 1) {
				if (!st.isDirectory()) throw new Error("not a plain folder");
			} else if (!st.isFile() || st.size > STACK_TEXT_BYTES)
				throw new Error("not a plain file");
		}
		return await readFile(at, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/**
 * What the compose file and `.env` of every inline and git stack name, more generously than `pathRefs`: a path with blanks
 * counts, and so does what a git stack brought along.
 */
async function stackFileUses(
	deps: WhereDeps,
	unread: () => void,
): Promise<FolderUseRef[]> {
	const uses: FolderUseRef[] = [];
	for (const s of deps.db.select().from(stack).all()) {
		if (s.sourceKind !== "inline" && s.sourceKind !== "git") continue;
		try {
			const layout = stackLayout(
				{ projects: deps.env.stacksRoot, state: deps.env.stacksState },
				{ id: s.id, name: s.name, source: StackSource.parse(s.source) },
			);
			for (const [file, field, paths] of [
				[layout.composeFile, "compose.yaml", composePaths],
				[layout.dotEnv, ".env", envPaths],
			] as const) {
				const text = await stackText(layout.projectDir, file);
				for (const path of new Set(paths(text ?? "", PATH_WITH_BLANKS)))
					uses.push({
						path: normal(path),
						type: "stack",
						name: s.name,
						field,
					});
			}
		} catch {
			unread();
		}
	}
	return uses;
}

/** Where a failed read means a folder in use may be missing: the machines and the files of the stacks. */
const UNREAD = new Set<PathRef["where"]>(["libvirt", "compose", "env"]);

/**
 * The folders neod fills or an app uses, one entry per use: what the Files sidebar marks and asks about. Unlike
 * `usedFolders` nothing is grouped or measured, a stack on this server also uses its own project folder, and a folder that
 * a backup only reads is not listed (the backup does not manage it). Of a stack on the second computer only what it uses of
 * a share counts: its other paths are folders of that computer. `unread` is told when the list may be short.
 */
export async function folderUses(
	deps: WhereDeps,
	unread: () => void = () => {},
): Promise<FolderUseRef[]> {
	const uses: FolderUseRef[] = [];
	for (const { ref, user } of await collect(deps)) {
		if (ref.unreadable) {
			if (UNREAD.has(ref.where)) unread();
			continue;
		}
		if (ref.key.startsWith("nas_mount:")) continue;
		if (/^config\.(paths|bindMounts)\./.test(ref.field)) continue;
		uses.push({
			path: ref.where === "libvirt" ? dirname(ref.value) : ref.value,
			type: user.type,
			name: user.name,
			field: ref.field,
		});
	}
	uses.push(...(await stackFileUses(deps, unread)));

	const stacks = deps.db.select().from(stack).all();
	for (const s of stacks) {
		if (s.box !== "local") continue;
		try {
			const { projectDir } = stackLayout(
				{ projects: deps.env.stacksRoot, state: deps.env.stacksState },
				{ id: s.id, name: s.name, source: StackSource.parse(s.source) },
			);
			uses.push({
				path: normal(projectDir),
				type: "stack",
				name: s.name,
				field: "project",
			});
		} catch {
			// a row that names no folder: `pathRefs` reports it
		}
	}

	// names are unique across this server and the second computer
	const away = new Set(
		stacks.filter((s) => s.box !== "local").map((s) => s.name),
	);
	const shares = deps.db
		.select({ name: nasMount.name })
		.from(nasMount)
		.all()
		.map(({ name }) => deps.storage.pathOf(name as MountName));
	return uses.flatMap((use) => {
		if (use.type !== "stack" || !away.has(use.name)) return [use];
		return shares.some((share) => inside(share, use.path))
			? [{ ...use, second: true as const }]
			: [];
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
			"/var/lib/neonotesnas",
			"neod",
			"Where the Notes folder of the NAS is bound for neod",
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
	for (const found of await collect(deps)) {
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
	const cover = coverageOf(deps, env.stacksRoot);

	const out: UsedFolder[] = [];
	for (const e of entries.values()) {
		const users = [...e.users.values()];
		if (e.kind === null && users.length === 0) continue;
		const first = users[0]?.type;
		const kind = e.kind ?? kindOf(e.path, users, layout, neoMount, homeMount);
		out.push({
			path: e.path,
			kind,
			purpose: e.purpose ?? (first ? PURPOSE[first] : "A folder neod uses"),
			users,
			backedUp: cover(e.path, e.fixed, users),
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
	const roots = disk.roots().sort((a, b) => b.length - a.length);
	for (const path of paths) {
		for (const root of roots) {
			if (!inside(root, path)) continue;
			const scan = disk.latest(root);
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

/**
 * Whether a backup of neod covers a folder, judged from the backup items that are switched on: host folders cover what they list,
 * the stack items cover `/srv/stacks` (and a bind folder they list), the machine items cover the libvirt folder, the neod item
 * covers part of neod's own folders. A backup's own folder is not in a backup. Anything else is not known.
 */
function coverageOf(
	deps: WhereDeps,
	stacksRoot: string,
): (path: string, fixed: boolean, users: UsedFolder["users"]) => BackedUp {
	const items = deps.db.select().from(backupItem).all();
	const on = items.filter((i) => i.enabled);
	const listed: string[] = [];
	for (const i of on) {
		const c = i.config as Record<string, unknown> | null;
		if (c?.kind === "host-folders" && Array.isArray(c.paths))
			listed.push(...c.paths.filter((p): p is string => typeof p === "string"));
		if (c?.kind === "stack" && Array.isArray(c.bindMounts))
			for (const m of c.bindMounts as { source?: unknown; enabled?: unknown }[])
				if (m.enabled === true && typeof m.source === "string")
					listed.push(m.source);
	}
	const share = (kind: string): BackedUp => {
		const all = items.filter((i) => i.kind === kind);
		const enabled = all.filter((i) => i.enabled);
		if (enabled.length === 0) return "no";
		return enabled.length === all.length ? "yes" : "partly";
	};
	const neoOn = on.some((i) => i.kind === "neo");
	return (path, fixed, users) => {
		if (listed.some((p) => inside(normal(p), path))) return "yes";
		if (fixed) {
			if (path === "/var/lib/neo" || path === "/etc/neo")
				return neoOn ? "partly" : "no";
			if (path === normal(stacksRoot)) return share("stack");
			if (path === "/var/lib/libvirt") return share("machine");
			return "no";
		}
		if (users.length > 0 && users.every((u) => u.type === "backup"))
			return "no";
		return "unknown";
	};
}
