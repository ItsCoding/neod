import {
	BackupItemView,
	BackupRunView,
	BackupsSummary,
	BrowseInput,
	BrowseResult,
	ChangesInput,
	ChangesView,
	DownloadLinkInput,
	DownloadLinkView,
	DumpRestoreInput,
	FolderCreateInput,
	FolderRemoveInput,
	ItemConfig,
	ItemDefaults,
	ItemDefaultsSetInput,
	ItemDeletePointInput,
	ItemIdInput,
	ItemJob,
	ItemRunNowInput,
	ItemRunNowResult,
	ItemRunsInput,
	ItemSetConfigInput,
	ItemSetEnabledInput,
	ItemSetNoteInput,
	ItemSetScheduleInput,
	ItemVerifyInput,
	NeoError,
	RestoreChainInput,
	RestoreChainView,
	RestorePointView,
	RestoreRequest,
	StorageView,
	WITHHELD,
} from "@neo/shared";
import { z } from "zod";
import { mayReadSecrets } from "../access/enforce.js";
import { notShown, refuseWithheld } from "../access/withheld.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import {
	authedProcedure,
	consumeConfirmation,
	router,
	terminalShellProcedure,
} from "../trpc.js";
import { Ok } from "./stub.js";

// The items layer of the Backups app (B1), mounted by `routers/backups.ts` as `backups.items`. Every procedure needs the owner's
// session (`authedProcedure`); inputs are the strict schemas of `backup-items.ts`. Audit entries name the item and the action,
// never the paths or contents of a backup.

function itemsOf(ctx: Context) {
	const items = ctx.services.backupItems;
	if (!items) throw new NeoError("UNAVAILABLE", "Backups are not enabled");
	return items;
}

function browseOf(ctx: Context) {
	const browse = itemsOf(ctx).browse;
	if (!browse)
		throw new NeoError("UNAVAILABLE", "Browsing backups is not available here");
	return browse;
}

/** An item of a server (a project or a container) that has a command to run before or after its backup. */
const hasServerCommands = (config: {
	kind: string;
	commands?: { before?: string | undefined; after?: string | undefined };
}): boolean =>
	(config.kind === "server-project" || config.kind === "server-container") &&
	Boolean(config.commands?.before || config.commands?.after);

const isServerKind = (kind: string) =>
	kind === "server-folders" ||
	kind === "server-project" ||
	kind === "server-container";

/**
 * What runs on another server (the commands before and after a project's backup, which paths are copied) and what replaces data
 * there is for the panel, as in `backups.servers`: an API token or an Assistant run must not redirect those commands, run them
 * after changing them, or overwrite the server's files.
 */
const viaPanel = (ctx: Context) =>
	ctx.session?.tokenId === undefined &&
	ctx.apiToken === undefined &&
	ctx.assistant === undefined;
function panelOnlyForServers(ctx: Context) {
	if (!viaPanel(ctx))
		throw new NeoError("FORBIDDEN", "Other servers are managed in the panel.");
}

const audit = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});

/** Another server's item without the commands run around its backup, which can hold a password. */
function withoutCommands(config: ItemConfig): ItemConfig {
	if (config.kind !== "server-project" && config.kind !== "server-container")
		return config;
	const { before, after } = config.commands;
	if (before === undefined && after === undefined) return config;
	return {
		...config,
		commands: {
			...(before === undefined ? {} : { before: WITHHELD }),
			...(after === undefined ? {} : { after: WITHHELD }),
		},
		withheld: true,
	};
}

/**
 * A configuration that would write over commands the page was not shown is turned down: one with the stand-in in it and
 * no mark, and one with the mark and a command of its own (the mark keeps the stored commands).
 */
function refuseUnshownCommands(config: ItemConfig): void {
	if (config.kind !== "server-project" && config.kind !== "server-container")
		return;
	const commands = [
		["the command before the backup", config.commands.before],
		["the command after the backup", config.commands.after],
	] as const;
	if (!config.withheld) {
		refuseWithheld(commands);
		return;
	}
	const own = commands.filter(
		([, command]) => command !== undefined && command !== WITHHELD,
	);
	if (own.length > 0) throw notShown(own.map(([name]) => name));
}

export const backupItemsRouter = router({
	list: authedProcedure
		.output(z.array(BackupItemView))
		.query(({ ctx }) => itemsOf(ctx).list()),

	get: authedProcedure
		.input(ItemIdInput)
		.output(BackupItemView)
		.query(({ ctx, input }) => itemsOf(ctx).get(input.id)),

	summary: authedProcedure
		.output(BackupsSummary)
		.query(({ ctx }) => itemsOf(ctx).summary()),

	runs: authedProcedure
		.input(ItemRunsInput)
		.output(z.array(BackupRunView))
		.query(({ ctx, input }) => itemsOf(ctx).runs(input)),

	points: authedProcedure
		.input(ItemIdInput)
		.output(z.array(RestorePointView))
		// the list the screens show, with what only the server knows about restoring each one
		.query(({ ctx, input }) =>
			itemsOf(ctx).points(input.id, { forSheet: true }),
		),

	config: authedProcedure
		.input(ItemIdInput)
		.output(ItemConfig)
		.query(async ({ ctx, input }) => {
			const config = await itemsOf(ctx).getConfig(input.id);
			return mayReadSecrets(ctx, "settings") ? config : withoutCommands(config);
		}),

	runNow: authedProcedure
		.input(ItemRunNowInput)
		.output(ItemRunNowResult)
		.mutation(async ({ ctx, input }) => {
			// a run signs in to Apple, which may send a code to the owner's devices: only the panel starts one
			if (!viaPanel(ctx) && itemsOf(ctx).get(input.id).kind === "icloud")
				throw new NeoError("FORBIDDEN", "iCloud is backed up from the panel.");
			if (!viaPanel(ctx)) {
				// the commands of a server project or container run on that server: only the panel starts a run that has some
				const config = await itemsOf(ctx).getConfig(input.id);
				if (hasServerCommands(config)) panelOnlyForServers(ctx);
			}
			const { id, ...opts } = input;
			const started = await itemsOf(ctx).runNow(id, opts);
			audit(ctx, "backup.item.run", input.id);
			return started;
		}),

	runAll: authedProcedure
		.output(z.object({ started: z.number(), queued: z.number() }))
		.mutation(async ({ ctx }) => {
			if (!viaPanel(ctx)) {
				// the same rule as `runNow`: run everything starts the commands of a server project too
				const items = itemsOf(ctx);
				for (const view of items.list()) {
					if (
						view.kind !== "server-project" &&
						view.kind !== "server-container"
					)
						continue;
					if (hasServerCommands(await items.getConfig(view.id)))
						panelOnlyForServers(ctx);
				}
			}
			// ... and iCloud is left out of a run-all that is not the panel's (it signs in to Apple)
			const started = await itemsOf(ctx).runAll(
				viaPanel(ctx) ? {} : { skip: ["icloud"] },
			);
			audit(ctx, "backup.item.run-all", "all");
			return started;
		}),

	setEnabled: authedProcedure
		.input(ItemSetEnabledInput)
		.output(BackupItemView)
		.mutation(async ({ ctx, input }) => {
			const view = await itemsOf(ctx).setEnabled(input.id, input.enabled);
			audit(
				ctx,
				input.enabled ? "backup.item.enable" : "backup.item.disable",
				input.id,
			);
			return view;
		}),

	setSchedule: authedProcedure
		.input(ItemSetScheduleInput)
		.output(BackupItemView)
		.mutation(async ({ ctx, input }) => {
			const view = await itemsOf(ctx).setSchedule(input.id, input.schedule);
			audit(ctx, "backup.item.schedule", input.id);
			return view;
		}),

	setConfig: authedProcedure
		.input(ItemSetConfigInput)
		.output(ItemConfig)
		.mutation(async ({ ctx, input }) => {
			if (isServerKind(input.config.kind)) panelOnlyForServers(ctx);
			refuseUnshownCommands(input.config);
			const config = await itemsOf(ctx).setConfig(input.id, input.config);
			audit(ctx, "backup.item.config", input.id);
			return config;
		}),

	/** One entry for every kind. Anything that replaces data in place needs the item's full name as `confirm`. */
	restore: authedProcedure
		.input(RestoreRequest)
		.output(ItemJob)
		.mutation(async ({ ctx, input }) => {
			// writing onto another server (in place, as a copy next to the originals, as root where the login may) or into its running
			// databases is for the panel; so is every other restore of a server's backup
			if (!viaPanel(ctx) && isServerKind(itemsOf(ctx).get(input.itemId).kind))
				panelOnlyForServers(ctx);
			// An in-place restore of neo swaps in an older database and key: the password hash, the second factor, the passkeys, the
			// API tokens, the access policy and the sessions all go back at once. Each of those needs the sign-in confirmation when it
			// is changed on its own, so the restore needs it too: the panel only, one confirmation for one call, as the drive format
			// (final review I3). A copy writes into the restore area and stays as it is.
			if (
				input.where === "in-place" &&
				itemsOf(ctx).get(input.itemId).kind === "neo"
			)
				consumeConfirmation(ctx);
			const started = await itemsOf(ctx).restore(input);
			const where =
				typeof input.where === "string" ? input.where : `vm-${input.where.vm}`;
			audit(ctx, `backup.item.restore.${where}`, input.itemId);
			return started;
		}),

	/**
	 * Restores one database dump of a stack (B5): `file` copies it into the restore area, `load` pipes it into the running database
	 * and replaces what the dump holds. The service's name must be typed (`confirm`) for a load; the server checks it.
	 */
	dumpRestore: authedProcedure
		.input(DumpRestoreInput)
		.output(ItemJob)
		.mutation(async ({ ctx, input }) => {
			if (!viaPanel(ctx) && isServerKind(itemsOf(ctx).get(input.id).kind))
				panelOnlyForServers(ctx);
			const started = await itemsOf(ctx).restore({
				itemId: input.id,
				pointId: input.pointId,
				what: { kind: "dump", service: input.service },
				where: input.mode === "load" ? "in-place" : "copy",
				...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
			});
			audit(ctx, `backup.item.dump.${input.mode}`, input.id);
			return started;
		}),

	/** A whole-stack restore is a chain of jobs: this says when its last part has ended, and which one failed. */
	restoreChain: authedProcedure
		.input(RestoreChainInput)
		.output(RestoreChainView)
		.query(({ ctx, input }) => itemsOf(ctx).restoreChain(input.chain)),

	/** One level of a backup's files (stacks, folders of this host and neo; a machine is restored whole). */
	browse: authedProcedure
		.input(BrowseInput)
		.output(BrowseResult)
		.query(({ ctx, input }) => browseOf(ctx).browse(input)),

	/**
	 * A one-time link (60 seconds, this session only) for downloading picked files, or a zip of them. Like the volume downloads it
	 * obeys the transport rule of the terminal: what leaves the host is data.
	 */
	downloadLink: terminalShellProcedure
		.input(DownloadLinkInput)
		.output(DownloadLinkView)
		.mutation(async ({ ctx, input }) => {
			const link = await browseOf(ctx).downloadLink(ctx.session.id, input);
			audit(ctx, "backup.item.download-link", input.id);
			return link;
		}),

	/** What differs between a backup and the newest one, and between the newest and the data now (restic's diff and a dry run). */
	changes: authedProcedure
		.input(ChangesInput)
		.output(ChangesView)
		.query(({ ctx, input }) => browseOf(ctx).changes(input)),

	/** The note of one backup and how long it stays. The note's text is not audited. */
	setNote: authedProcedure
		.input(ItemSetNoteInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			itemsOf(ctx).setNote(input);
			audit(ctx, "backup.item.note", input.id);
			return { ok: true as const };
		}),

	deletePoint: authedProcedure
		.input(ItemDeletePointInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			await itemsOf(ctx).deletePoint(input.id, input.pointId);
			audit(ctx, "backup.item.delete-point", input.id);
			return { ok: true as const };
		}),

	verify: authedProcedure
		.input(ItemVerifyInput)
		.output(ItemJob)
		.mutation(async ({ ctx, input }) => {
			const started = await itemsOf(ctx).verify(input.id, input.pointId);
			audit(ctx, "backup.item.verify", input.id);
			return started;
		}),

	defaults: router({
		get: authedProcedure
			.output(ItemDefaults)
			.query(({ ctx }) => itemsOf(ctx).defaultsAll()),

		set: authedProcedure
			.input(ItemDefaultsSetInput)
			.output(ItemDefaults)
			.mutation(({ ctx, input }) => {
				const all = itemsOf(ctx).setDefaults(input.group, input.schedule);
				audit(ctx, "backup.item.defaults", input.group);
				return all;
			}),
	}),

	folders: router({
		create: authedProcedure
			.input(FolderCreateInput)
			.output(BackupItemView)
			.mutation(async ({ ctx, input }) => {
				const view = await itemsOf(ctx).createFolders(input);
				audit(ctx, "backup.item.folders.create", view.id);
				return view;
			}),

		remove: authedProcedure
			.input(FolderRemoveInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				await itemsOf(ctx).removeFolders(input.id, input.confirm);
				audit(ctx, "backup.item.folders.remove", input.id);
				return { ok: true as const };
			}),
	}),

	storage: authedProcedure
		.output(StorageView)
		.query(({ ctx }) => itemsOf(ctx).storage()),
});
