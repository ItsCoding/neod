// The App Store (docs/app-store.md): the catalog on this box, what the wizard may choose from, the check of what it would
// install, and the install. The client sends ids and values; the server renders from its own manifest.

import { join } from "node:path";
import {
	CatalogDetails,
	CatalogGetInput,
	CatalogMakeFolderInput,
	CatalogPreview,
	CatalogPreviewInput,
	CatalogReadme,
	InstallInput,
	InstallResult,
	NeoError,
	stackItemId,
	zoneOf,
} from "@neo/shared";
import { z } from "zod";
import { checkAccess } from "../access/enforce.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import { ItemStore } from "../backups/items/store.js";
import { assertHomeFolders, makeHomeFolder } from "../catalog/home-folders.js";
import { type InstallDeps, installApp } from "../catalog/install.js";
import {
	HOME_LOCATION,
	type Location,
	listLocations,
} from "../catalog/locations.js";
import { finished } from "../catalog/new-folders.js";
import type { CatalogService } from "../catalog/service.js";
import type { Context } from "../context.js";
import { CatalogFolderParams } from "../jobs/kinds/catalog-folder.js";
import { HomeBinds } from "../stacks/home-binds.js";
import { HomeTargets } from "../storage/home-targets.js";
import { authedProcedure, isPanelSession, router } from "../trpc.js";
import { auditStack, stacksOf } from "./stacks.js";

export function catalogOf(ctx: Context): CatalogService {
	const catalog = ctx.services.catalog;
	if (!catalog) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	return catalog;
}

/** The owner's home folder as a place for an app's files: looked at and made through the file helper only. */
const homeOf = (ctx: Context): HomeTargets | undefined =>
	ctx.deps.files ? new HomeTargets({ files: ctx.deps.files }) : undefined;

export const locationsOf = (ctx: Context): Promise<Location[]> =>
	listLocations({
		localRoot: ctx.deps.catalog?.localRoot ?? "/srv/data",
		localAlways: ctx.deps.catalog?.mock === true,
		storage: ctx.services.nasStorage,
		helper: ctx.deps.host.helper,
		home: homeOf(ctx),
	});

const homeBindsOf = (ctx: Context): HomeBinds | undefined => {
	const targets = homeOf(ctx);
	return targets ? new HomeBinds({ targets }) : undefined;
};

/** Installing and making folders act as root does: the owner's browser only, never an API token or the Assistant. */
function ownSession(ctx: Context): void {
	if (!isPanelSession(ctx))
		throw new NeoError(
			"FORBIDDEN",
			"The App Store installs only from your own session",
		);
}

async function installDeps(
	ctx: Context,
	catalog: CatalogService,
): Promise<InstallDeps> {
	const names = ctx.services.gateway?.names() ?? null;
	const docker = ctx.services.dockerBackups;
	return {
		catalog,
		stacks: stacksOf(ctx),
		jobs: ctx.services.jobs,
		docker: ctx.deps.host.docker,
		publishing: ctx.services.publishing,
		loginOffered: async () => {
			const gateway = ctx.services.gateway;
			if (!gateway || !ctx.deps.config.features.includes("app-login"))
				return false;
			// the same question the address itself is asked: no certificate, no sign-in
			return gateway.assertLoginOffered(undefined).then(
				() => true,
				() => false,
			);
		},
		cloudflare: ctx.services.cloudflare,
		homeSuffix: names ? zoneOf(names) : null,
		zones: ctx.services.cloudflare?.publicZones() ?? [],
		serverAddress: ctx.deps.stacks?.lanIp ?? "",
		locations: await locationsOf(ctx),
		homeBinds: homeBindsOf(ctx),
		home: homeOf(ctx),
		clock: ctx.deps.clock,
		setBackup: async ({ id, name }, on, folders) => {
			if (!docker) return;
			const item = stackItemId(id);
			// A chosen folder lies outside the stack folder: a backup takes it only when its switch is on.
			// The same check as by hand: what it refuses stays off (a NAS share's folder, a path no backup may take).
			if (on && folders.length > 0) {
				const accepted: { source: string; enabled: boolean }[] = [];
				for (const source of new Set(folders)) {
					const bind = { source, enabled: true };
					try {
						await docker.checkBinds(name, [bind]);
						accepted.push(bind);
					} catch (error) {
						if (!(error instanceof NeoError && error.code === "INVALID"))
							throw error;
					}
				}
				docker.setBindMounts(id, accepted);
				auditStack(ctx, "backup.item.config", item);
			}
			// Without a repository there is nothing to switch on; the default of the group applies once there is one.
			if ((!on || docker.configured()) && ctx.services.backupItems) {
				// The stack is not deployed yet, so it is no backup item yet: the switch is set by its id (`setEnabled` would not find it).
				await ctx.services.backupItems.setStackEnabled(id, on);
				auditStack(ctx, `backup.item.${on ? "enable" : "disable"}`, item);
			}
		},
		clearBackup: (id) => new ItemStore(ctx.deps.db).removeOverlay(id),
		audit: (action, target) => auditStack(ctx, action, target),
		onError: (error) => catalog.report(error),
	};
}

export interface CatalogContext {
	/** `lab.example.org`: home names are `<label>.<suffix>`; null without the gateway. */
	homeSuffix: string | null;
	/** The domains public names can live under; empty without Cloudflare. */
	zones: string[];
	/** The server's address on the LAN, for a direct port. */
	serverAddress: string;
	locations: Location[];
}

export const catalogRouter = router({
	list: authedProcedure.query(({ ctx }) => catalogOf(ctx).list()),

	get: authedProcedure
		.input(CatalogGetInput)
		.output(CatalogDetails)
		.query(({ ctx, input }) => catalogOf(ctx).details(input.key)),

	// A query for the page that waits for it on its own: the server asks GitHub (once a day per app), the browser never does.
	readme: authedProcedure
		.input(CatalogGetInput)
		.output(CatalogReadme)
		.query(({ ctx, input }) => catalogOf(ctx).readme(input.key)),

	// Starts the refresh and answers at once: it checks out every source, which takes minutes. The page follows `list.refreshing`,
	// the Jobs app shows each source's step, and the audit row is written when the refresh ends.
	refresh: authedProcedure.mutation(({ ctx }) => {
		const catalog = catalogOf(ctx);
		const audit = (target: string) => {
			try {
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "catalog.refresh",
					target,
					ip: ctx.ip,
				});
			} catch (error) {
				catalog.report(error);
			}
		};
		// the first press of a refresh writes its row, also when it joins the daily one; a second press during it writes none
		const run = catalog.refresh();
		const mine = catalog.claimAudit();
		run.then(
			(result) => {
				if (mine)
					audit(result.stale === null ? `${result.apps} apps` : "failed");
			},
			(error) => {
				catalog.report(error);
				if (mine) audit("failed");
			},
		);
		return { started: true as const };
	}),

	context: authedProcedure.query(async ({ ctx }): Promise<CatalogContext> => {
		catalogOf(ctx);
		const names = ctx.services.gateway?.names() ?? null;
		return {
			homeSuffix: names ? zoneOf(names) : null,
			zones: ctx.services.cloudflare?.publicZones() ?? [],
			serverAddress: ctx.deps.stacks?.lanIp ?? "",
			locations: await locationsOf(ctx),
		};
	}),

	// A mutation although it changes nothing: what the owner typed travels in the body, not in the URL.
	preview: authedProcedure
		.input(CatalogPreviewInput)
		.output(CatalogPreview)
		.mutation(async ({ ctx, input }) => {
			const locations = await locationsOf(ctx);
			await assertHomeFolders(input.folders, locations, homeBindsOf(ctx));
			return catalogOf(ctx).preview(input, locations);
		}),

	install: authedProcedure
		.input(InstallInput)
		.output(InstallResult)
		.mutation(async ({ ctx, input }) => {
			ownSession(ctx);
			// The same right as adding the names by hand in the stack.
			if (input.addresses.length > 0) checkAccess(ctx, "publishing", "change");
			// Leaving the app out of the backups, or taking folders outside the stack into them, is a change of the backups
			// (in the access model they are part of Settings).
			if (!input.backup || input.folders.some((f) => f.path !== null))
				checkAccess(ctx, "settings", "change");
			const catalog = catalogOf(ctx);
			return catalog.installs.run(input.name, input.opId, "install", async () =>
				installApp(await installDeps(ctx, catalog), input),
			);
		}),

	makeFolder: authedProcedure
		.input(CatalogMakeFolderInput)
		.output(z.object({ path: z.string() }))
		.mutation(async ({ ctx, input }) => {
			ownSession(ctx);
			catalogOf(ctx);
			const location = (await locationsOf(ctx)).find(
				(l) => l.id === input.location,
			);
			// "Your files": made as the login user through the file helper, never by a job of neo's (which cannot see /home)
			if (location?.id === HOME_LOCATION) {
				const folder = await makeHomeFolder(
					homeOf(ctx),
					homeBindsOf(ctx),
					location,
					input.rel,
				);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "catalog.folder",
					target: folder,
					ip: ctx.ip,
				});
				return { path: folder };
			}
			const params = CatalogFolderParams.safeParse({
				root: location?.path,
				rel: input.rel,
			});
			if (!params.success)
				throw new NeoError("INVALID", "That is not a folder neod can make");
			const jobs = ctx.services.jobs;
			const job = await jobs.start("catalog.folder", params.data);
			const view = await finished(jobs, job.id);
			if (view.state !== "succeeded")
				throw new NeoError(
					"UNAVAILABLE",
					view.message || "The folder could not be made",
				);
			const path = join(params.data.root, params.data.rel);
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "catalog.folder",
				target: path,
				ip: ctx.ip,
			});
			return { path };
		}),
});
