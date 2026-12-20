import {
	FolderRemoveInput,
	NeoError,
	RemoteContainerView,
	RemoteProjectView,
	ServerAddInput,
	ServerBackUpFoundInput,
	ServerBrowseInput,
	ServerId,
	ServerIgnoreInput,
	ServerItemsInput,
	ServerListing,
	ServerProjectsInput,
	ServerPublicKey,
	ServerRef,
	ServerRemoveInput,
	ServerScanInput,
	ServerStats,
	ServerStatsInput,
	ServerTestResult,
	ServerTrustInput,
	ServerUpdateInput,
	ServerView,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, router } from "../trpc.js";
import { Ok } from "./stub.js";

// Other servers over SSH (B6), mounted by `routers/backups.ts` as `backups.servers`. Every procedure needs the owner's session. The
// private key never leaves the server: `publicKey` returns the public half, and no other output holds key material. Audit entries
// name the server and the action, never a path, command or output.

function serversOf(ctx: Context) {
	const servers = ctx.services.backupServers;
	if (!servers)
		throw new NeoError(
			"UNAVAILABLE",
			"Other servers cannot be backed up on this host",
		);
	return servers;
}

/**
 * What adds a server, changes where it is reached or what is copied from it, replaces its trusted host key, removes it or deletes
 * its items is for the panel: an API token or an Assistant run could point neo's key at another machine (a changed address or host
 * key sends the backups, and the commands before and after them, somewhere else), as for `notifications.*`.
 */
const panelOnly = authedProcedure.use(({ ctx, next }) => {
	if (
		ctx.session.tokenId !== undefined ||
		ctx.apiToken !== undefined ||
		ctx.assistant !== undefined
	)
		throw new NeoError("FORBIDDEN", "Other servers are managed in the panel.");
	return next();
});

const audit = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});

const Started = z.strictObject({
	server: ServerView,
	/** The items whose first backup was started. */
	started: z.array(z.string().max(100)),
});

const Found = Started.extend({
	/** The items that were made now (none when everything found had an item already). */
	made: z.array(z.string().max(100)),
});

export const backupServersRouter = router({
	list: authedProcedure
		.output(
			z.strictObject({
				servers: z.array(ServerView),
				/** This host has rsync (the installer's optional part). */
				localRsync: z.boolean(),
				/** The key vault is on; without it no key can be made. */
				keyAvailable: z.boolean(),
			}),
		)
		.query(({ ctx }) => serversOf(ctx).list()),

	get: authedProcedure
		.input(z.strictObject({ id: ServerId }))
		.output(ServerView)
		.query(({ ctx, input }) => serversOf(ctx).get(input.id)),

	/** The disks of a saved server (one read-only `df` over SSH, at most once a minute); a server that does not answer says why in the answer. */
	stats: authedProcedure
		.input(ServerStatsInput)
		.output(ServerStats)
		.query(({ ctx, input }) => serversOf(ctx).stats(input.id)),

	/** neo's public key and the command that adds it on a server; the key is made on the first call. */
	publicKey: authedProcedure
		.output(ServerPublicKey)
		.query(({ ctx }) => serversOf(ctx).publicKey()),

	test: authedProcedure
		.input(ServerRef)
		.output(ServerTestResult)
		.mutation(async ({ ctx, input }) => {
			const result = await serversOf(ctx).test(input);
			audit(
				ctx,
				result.ok ? "backup.server.test.ok" : "backup.server.test.failed",
				"id" in input ? input.id : input.address,
			);
			return result;
		}),

	/** Trusts (or, after a change, replaces) the stored host key of a saved server: the fingerprint the owner looked at. */
	trustHostKey: panelOnly
		.input(ServerTrustInput)
		.output(ServerView)
		.mutation(async ({ ctx, input }) => {
			const view = await serversOf(ctx).trustHostKey(
				input.id,
				input.fingerprint,
			);
			audit(ctx, "backup.server.host-key", input.id);
			return view;
		}),

	add: panelOnly
		.input(ServerAddInput)
		.output(Started)
		.mutation(async ({ ctx, input }) => {
			const done = await serversOf(ctx).add(input as never);
			audit(ctx, "backup.server.add", done.server.id);
			return done;
		}),

	update: panelOnly
		.input(ServerUpdateInput)
		.output(ServerView)
		.mutation(async ({ ctx, input }) => {
			const view = await serversOf(ctx).update(input);
			audit(ctx, "backup.server.update", input.id);
			return view;
		}),

	/** More items for a saved server: its folders, compose projects and containers. */
	addItems: panelOnly
		.input(ServerItemsInput)
		.output(Started)
		.mutation(async ({ ctx, input }) => {
			const done = await serversOf(ctx).addItems(input as never);
			audit(ctx, "backup.server.items", input.id);
			return done;
		}),

	/** Looks at the server now for compose projects and containers that are not backed up ("Scan now"); a server that says no is told in the answer. */
	scan: authedProcedure
		.input(ServerScanInput)
		.output(ServerView)
		.mutation(async ({ ctx, input }) => {
			const view = await serversOf(ctx).rescan(input.id);
			audit(ctx, "backup.server.scan", input.id);
			return view;
		}),

	/** Puts a thing the scan found on the ignored list, or takes it off again. */
	ignore: panelOnly
		.input(ServerIgnoreInput)
		.output(ServerView)
		.mutation(({ ctx, input }) => {
			const view = serversOf(ctx).ignore(input.id, input.entry, input.ignore);
			audit(
				ctx,
				input.ignore ? "backup.server.ignore" : "backup.server.unignore",
				input.id,
			);
			return view;
		}),

	/** Backs up what the server has that is not backed up yet (all of it, or the names given), everything ticked as the sheet does. */
	backUpFound: panelOnly
		.input(ServerBackUpFoundInput)
		.output(Found)
		.mutation(async ({ ctx, input }) => {
			const done = await serversOf(ctx).backUpFound(input);
			audit(ctx, "backup.server.items", input.id);
			return { server: done.server, started: done.started, made: done.made };
		}),

	remove: panelOnly
		.input(ServerRemoveInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			serversOf(ctx).remove(input.id, input.confirm);
			audit(ctx, "backup.server.remove", input.id);
			return { ok: true as const };
		}),

	/**
	 * Deletes an item of a server that was removed (the item's full name typed): its backups are forgotten, its copy of the server's
	 * files and its row go. The item of a server that is still there is changed in the server's details instead.
	 */
	removeItem: panelOnly
		.input(FolderRemoveInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			const items = ctx.services.backupItems;
			if (!items)
				throw new NeoError("UNAVAILABLE", "Backups are not available");
			await items.removeServerItem(input.id, input.confirm);
			audit(ctx, "backup.server.item.remove", input.id);
			return { ok: true as const };
		}),

	/** The folders below a path of the server (the SSH user's home when none is given). */
	browse: authedProcedure
		.input(ServerBrowseInput)
		.output(ServerListing)
		.query(({ ctx, input }) => serversOf(ctx).browse(input.ref, input.path)),

	/** The compose projects of the server, with their volumes, bind mounts and databases. */
	projects: authedProcedure
		.input(ServerProjectsInput)
		.output(z.array(RemoteProjectView))
		.query(({ ctx, input }) => serversOf(ctx).projects(input.ref)),

	/** The containers of the server that Compose did not start (`docker run`), with their volumes, bind mounts and database. */
	containers: authedProcedure
		.input(ServerProjectsInput)
		.output(z.array(RemoteContainerView))
		.query(({ ctx, input }) => serversOf(ctx).containers(input.ref)),
});
