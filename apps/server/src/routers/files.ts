import { hostname } from "node:os";
import {
	FileArchiveInput,
	FileArchiveTicket,
	type FileAreas,
	FileCopyInput,
	FileCopyResult,
	FileCount,
	FileCreateInput,
	FileEntry,
	FileExtractInput,
	FileExtractResult,
	FileFavoritesChange,
	FileGrepInput,
	FileGrepResult,
	FileInfo,
	FileListResult,
	FilePathInput,
	FilePlaceInfo,
	FilePlaceInfoInput,
	FileReadInput,
	FileReadResult,
	FileRemoveInput,
	FileRenameInput,
	FileSaveInput,
	FileSaveResult,
	FilesHome,
	FilesMachineInput,
	FilesMachineView,
	FilesWhere,
	FileTreeInput,
	FileTreeResult,
	NeoError,
} from "@neo/shared";
import { checkAccess } from "../access/enforce.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { editFavorites, readFavorites } from "../files/favorites.js";
import { managedFolders } from "../files/managed.js";
import { placeInfo } from "../files/place-info.js";
import { areasOf, shareStates, sidebarPlaces } from "../files/places.js";
import { auditPath } from "../files/routes.js";
import type { AllowShells } from "../files/servers.js";
import type { FilesService } from "../files/service.js";
import { readLayout } from "../storage/layout.js";
import { isPanelSession, router, terminalShellProcedure } from "../trpc.js";
import { Ok } from "./stub.js";

/**
 * Saved servers and machines are shells on other computers: their files need `shells` on this network as well as the
 * files, and only the panel reaches them (no API token, no Assistant run).
 */
const allowShells =
	(ctx: Context): AllowShells =>
	(kind, what) => {
		if (!isPanelSession(ctx))
			throw new NeoError(
				"FORBIDDEN",
				`${what === "server" ? "Saved servers" : "Machines"} are not available to the Assistant.`,
			);
		try {
			checkAccess(ctx, "shells", kind);
		} catch (error) {
			ctx.services.access?.refused(
				`shells ${kind}`,
				ctx.ip,
				auditActor(ctx).actor,
			);
			throw error;
		}
	};

function requireTerminalFeature(ctx: Context): void {
	if (!ctx.deps.config.features.includes("terminal")) {
		throw new NeoError("UNAVAILABLE", "The terminal is not enabled");
	}
}

function machineFilesOf(ctx: Context) {
	const machines = ctx.services.machineFiles;
	if (!machines) throw new NeoError("UNAVAILABLE", "Files are not available");
	return machines;
}

/**
 * The file service of this request, unless the terminal is switched off or the host has no files helper. A call with a
 * terminal session (`where.session`) is about the machine or saved server that session runs on, which the server finds from
 * the session, and a change needs the session's controller (`mutating`). With `where.machine` it is about that machine,
 * with `where.server` about that saved server.
 */
export function filesOf(
	ctx: Context,
	where: FilesWhere = {},
	mutating = false,
): FilesService {
	requireTerminalFeature(ctx);
	// never the host's files for a call that names a session, a server or a machine
	if (
		where.session !== undefined ||
		where.server !== undefined ||
		where.machine !== undefined
	) {
		const machines = machineFilesOf(ctx);
		const service = machines.forCall(where, {
			mutating,
			allow: allowShells(ctx),
		});
		// no terminal entry comes before this way in, so the first look of a sign-in into a machine is audited
		if (
			where.machine !== undefined &&
			machines.opened.first(ctx.session?.id ?? "", where.machine)
		) {
			audit(ctx, "files.machine.open", service.auditAs ?? where.machine);
		}
		return service;
	}
	const service = ctx.services.files;
	if (!service) throw new NeoError("UNAVAILABLE", "Files are not available");
	return service;
}

/**
 * A path as a change's audit row has it. A call that was refused before it had a service still says whose files it named,
 * so that it does not read as a path of this server.
 */
function targetOf(
	service: FilesService | undefined,
	where: FilesWhere,
	path: string,
): string {
	if (service) return auditPath(service, path);
	if (where.machine !== undefined) return `machine ${where.machine}:${path}`;
	if (where.server !== undefined) return `server ${where.server}:${path}`;
	if (where.session !== undefined) return `session ${where.session}:${path}`;
	return path;
}

const audit = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});

/** Runs a change and audits it: `files.<action>` when it worked, `files.<action>.failed` when it did not. Paths only, never contents. */
async function audited<T>(
	ctx: Context,
	action: string,
	target: (service: FilesService | undefined) => string,
	service: () => FilesService,
	run: (service: FilesService) => Promise<T>,
): Promise<T> {
	let found: FilesService | undefined;
	try {
		found = service();
		const result = await run(found);
		audit(ctx, `files.${action}`, target(found));
		return result;
	} catch (error) {
		audit(ctx, `files.${action}.failed`, target(found));
		throw error;
	}
}

/** The sidebar of this server's own files: its places and favorites are the panel's, not an API token's or the Assistant's. */
async function sidebar(ctx: Context, service: FilesService, base: FilesHome) {
	const favorites = readFavorites(ctx.deps.db, base.home);
	const shares = ctx.services.storage?.known() ?? null;
	// a helper that does not answer hides the disks, not the rest of the sidebar
	const disks = await ctx.services.disk?.data?.list().then(
		(found) => found.disks,
		() => [],
	);
	const { places, areas } = await sidebarPlaces(base, {
		layout: readLayout(ctx.deps.db, hostname),
		shares,
		...(disks ? { disks } : {}),
		favorites,
		resolve: (paths) => service.resolve(paths),
		stat: (path) => service.stat(path),
	});
	return {
		...base,
		places,
		favorites,
		areas,
		shares: shareStates(shares ?? []),
	};
}

/** What the marks of the sidebar are made from. No machine is asked: that takes a look at every one of them. */
async function managed(
	ctx: Context,
	home: string,
	areas: FileAreas,
	stacksShown: string | undefined,
) {
	const where = ctx.services.storageWhere;
	if (!where) return [];
	const deps = await where({ home });
	return managedFolders(
		{ ...deps, machines: undefined, avoid: filesOf(ctx).avoided() },
		home,
		areas,
		undefined,
		stacksShown,
	);
}

function panelOnly(ctx: Context) {
	if (!isPanelSession(ctx))
		throw new NeoError("FORBIDDEN", "Only the panel does this.");
}

/**
 * The file browser next to the terminal (docs/files-browser.md). Every call passes the gate of creating a terminal
 * session: a signed-in session, the transport rule, and for a change the CSRF token. The
 * files are those of the login user, with that user's permissions; with a terminal session or a machine in the call,
 * those of that machine and its login user (docs/superpowers/specs/vm-files-as-built.md).
 */
export const filesRouter = router({
	/** A machine by its name: the UUID every later call names it by, and whether its files can be opened. */
	machine: terminalShellProcedure
		.input(FilesMachineInput)
		.output(FilesMachineView)
		.query(({ ctx, input }) => {
			requireTerminalFeature(ctx);
			return machineFilesOf(ctx).state(input.name, { allow: allowShells(ctx) });
		}),

	home: terminalShellProcedure
		.input(FilesWhere.optional())
		.output(FilesHome)
		.query(async ({ ctx, input }) => {
			const service = filesOf(ctx, input);
			const base = await service.home();
			if (base.machine !== undefined || !isPanelSession(ctx)) return base;
			const answer = await sidebar(ctx, service, base);
			return {
				...answer,
				managed: await managed(
					ctx,
					base.home,
					answer.areas,
					service.placePath("stacks"),
				),
			};
		}),

	/** Favorites of the sidebar, the same for every device: one change at a time, made on the list the server has. */
	favorites: router({
		change: terminalShellProcedure
			.input(FileFavoritesChange)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				panelOnly(ctx);
				const home = await filesOf(ctx).homePath();
				const count = editFavorites(ctx.deps.db, home, input, ctx.deps.clock());
				audit(ctx, "files.favorites", `${count} folders`);
				return { ok: true as const };
			}),
	}),

	/**
	 * Who uses these paths of this server, folders they lie in or folders below them: asked before a rename, delete or move
	 * (files/place-info.ts). A read, sent as a mutation: thousands of paths do not fit into the URL of a query. The access
	 * policy judges it as a view (access/map.ts).
	 */
	placeInfo: terminalShellProcedure
		.input(FilePlaceInfoInput)
		.output(FilePlaceInfo)
		.mutation(({ ctx, input }) => {
			panelOnly(ctx);
			const service = filesOf(ctx);
			const where = ctx.services.storageWhere;
			const shares = ctx.services.storage?.known() ?? null;
			return placeInfo(input.paths, {
				service,
				areas: areasOf(
					readLayout(ctx.deps.db, hostname),
					service.placePath("stacks"),
					shares,
				).areas,
				where: where && ((home) => where({ home, definitions: true })),
			});
		}),

	list: terminalShellProcedure
		.input(FilePathInput)
		.output(FileListResult)
		.query(({ ctx, input }) => filesOf(ctx, input).list(input.path)),

	stat: terminalShellProcedure
		.input(FilePathInput)
		.output(FileEntry)
		.query(({ ctx, input }) => filesOf(ctx, input).stat(input.path)),

	/** The details of one entry, with owner and group. Reads only; not audited, like `list`. */
	info: terminalShellProcedure
		.input(FilePathInput)
		.output(FileInfo)
		.query(({ ctx, input }) => filesOf(ctx, input).info(input.path)),

	/** The size of a folder. Reads only; not audited, like `list`. */
	count: terminalShellProcedure
		.input(FilePathInput)
		.output(FileCount)
		.query(({ ctx, input }) => filesOf(ctx, input).count(input.path)),

	read: terminalShellProcedure
		.input(FileReadInput)
		.output(FileReadResult)
		.query(({ ctx, input }) =>
			filesOf(ctx, input).read(input.path, { noFollow: input.noFollow }),
		),

	/** The entries below a folder as relative paths (the Assistant's `files_list`). Reads only; not audited, like `list`. */
	tree: terminalShellProcedure
		.input(FileTreeInput)
		.output(FileTreeResult)
		.query(({ ctx, input }) =>
			filesOf(ctx, input).tree(input.path, input.maxDepth, input.maxEntries),
		),

	/** A search in the text files below a folder (the Assistant's `files_grep`). Reads only; not audited, like `list`. */
	grep: terminalShellProcedure
		.input(FileGrepInput)
		.output(FileGrepResult)
		.query(({ ctx, input }) =>
			filesOf(ctx, input).grep({
				path: input.path,
				pattern: input.pattern,
				literal: input.literal,
				glob: input.glob,
				skip: input.skip,
				skipEnv: input.skipEnv,
				maxMatches: input.maxMatches,
			}),
		),

	save: terminalShellProcedure
		.input(FileSaveInput)
		.output(FileSaveResult)
		.mutation(async ({ ctx, input }) => {
			let service: FilesService | undefined;
			try {
				service = filesOf(ctx, input, true);
				const result = await service.save(input);
				audit(
					ctx,
					result.status === "saved" ? "files.write" : "files.write.conflict",
					auditPath(service, input.path),
				);
				return result;
			} catch (error) {
				audit(ctx, "files.write.failed", targetOf(service, input, input.path));
				throw error;
			}
		}),

	/**
	 * Gets a zip of some entries of a folder ready: the helper plans it (what it holds, what is left out, its exact length),
	 * so a refusal or a permission problem is said here instead of showing up as a failed download, and the answer carries a
	 * ticket for `GET /api/files/archive?ticket=` (see files/tickets.ts). Nothing is written.
	 */
	archivePrepare: terminalShellProcedure
		.input(FileArchiveInput)
		.output(FileArchiveTicket)
		.mutation(async ({ ctx, input }) => {
			let service: FilesService | undefined;
			try {
				service = filesOf(ctx, input, false);
				const tickets = ctx.services.archiveTickets;
				if (!tickets) {
					throw new NeoError("UNAVAILABLE", "Zip downloads are not available");
				}
				const summary = await service.archivePlan({
					dir: input.dir,
					names: input.names,
				});
				const ticket = tickets.issue(ctx.session.id, {
					where: {
						...(input.session === undefined ? {} : { session: input.session }),
						...(input.device === undefined ? {} : { device: input.device }),
						...(input.server === undefined ? {} : { server: input.server }),
						...(input.machine === undefined ? {} : { machine: input.machine }),
					},
					dir: input.dir,
					names: input.names,
				});
				return { ticket, ...summary };
			} catch (error) {
				audit(
					ctx,
					"files.archive.failed",
					`${targetOf(service, input, input.dir)} (${input.names.length} items)`,
				);
				throw error;
			}
		}),

	create: terminalShellProcedure
		.input(FileCreateInput)
		.output(Ok)
		.mutation(({ ctx, input }) =>
			audited(
				ctx,
				input.kind === "dir" ? "mkdir" : "create",
				(service) => targetOf(service, input, input.path),
				() => filesOf(ctx, input, true),
				async (service) => {
					await service.create(input.path, input.kind);
					return { ok: true as const };
				},
			),
		),

	/**
	 * Unpacks a `.zip` of a folder (docs/files-browser.md, "Zip extraction"). The gate and the confinement are those of
	 * `create`. With `onConflict: "ask"` the answer lists the names that exist and nothing is written. The audit row has the
	 * path and the counts: no entry names, no contents.
	 */
	extract: terminalShellProcedure
		.input(FileExtractInput)
		.output(FileExtractResult)
		.mutation(async ({ ctx, input }) => {
			let service: FilesService | undefined;
			try {
				service = filesOf(ctx, input, true);
				const result = await service.extract({
					path: input.path,
					target: input.target,
					onConflict: input.onConflict,
					removeZip: input.removeZip,
				});
				const where = auditPath(service, input.path);
				if (result.status === "done") {
					audit(
						ctx,
						"files.extract",
						`${where} (${result.files} files, ${result.dirs} folders, ${result.skippedTotal} skipped, ${result.replaced} replaced)`,
					);
				} else {
					audit(
						ctx,
						"files.extract.conflicts",
						`${where} (${result.total} conflicts)`,
					);
				}
				return result;
			} catch (error) {
				audit(
					ctx,
					"files.extract.failed",
					targetOf(service, input, input.path),
				);
				throw error;
			}
		}),

	/** Copies a file or folder to a new name (nothing is replaced); between the host's side and a share it is refused, like a move. */
	copy: terminalShellProcedure
		.input(FileCopyInput)
		.output(FileCopyResult)
		.mutation(({ ctx, input }) =>
			audited(
				ctx,
				"copy",
				(service) =>
					`${targetOf(service, input, input.from)} -> ${targetOf(service, input, input.to)}`,
				() => filesOf(ctx, input, true),
				(service) => service.copy(input.from, input.to),
			),
		),

	rename: terminalShellProcedure
		.input(FileRenameInput)
		.output(Ok)
		.mutation(({ ctx, input }) =>
			audited(
				ctx,
				"rename",
				(service) =>
					`${targetOf(service, input, input.from)} -> ${targetOf(service, input, input.to)}`,
				() => filesOf(ctx, input, true),
				async (service) => {
					await service.rename(input.from, input.to);
					return { ok: true as const };
				},
			),
		),

	remove: terminalShellProcedure
		.input(FileRemoveInput)
		.output(Ok)
		.mutation(({ ctx, input }) =>
			audited(
				ctx,
				input.recursive ? "delete.recursive" : "delete",
				(service) => targetOf(service, input, input.path),
				() => filesOf(ctx, input, true),
				async (service) => {
					await service.remove(input.path, input.recursive);
					return { ok: true as const };
				},
			),
		),
});
