import { ImageProjectName, NeoError, StackDataPlace } from "@neo/shared";
import { z } from "zod";
import { AppName } from "../apps/contract.js";
import type { AppOffload } from "../apps/offload.js";
import type { AppService } from "../apps/service.js";
import { type AppsSettingsService, OffloadSettings } from "../apps/settings.js";
import { TEMPLATE_IDS } from "../apps/templates.js";
import { actorName, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, router } from "../trpc.js";

// The app builder (docs/superpowers/specs/2026-12-12-assistant-app-builder-design.md): create, release and undo of an app, and the
// two calls the file tools make on an app's scope. The gate is `authedProcedure`; the network access policy maps `apps` to the Docker
// app (access/map.ts). The service writes the audit rows (`app.create`, `app.release`), with the actor of the call.

export function appsOf(ctx: Context): AppService {
	const service = ctx.services.apps;
	if (!service) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	return service;
}

function settingsOf(ctx: Context): AppsSettingsService {
	const service = ctx.services.appsSettings;
	if (!service) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	return service;
}

function offloadOf(ctx: Context): AppOffload {
	const service = ctx.services.appsOffload;
	if (!service) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	return service;
}

const Loaded = z.object({ loadedBack: z.string().optional() });

export const appsRouter = router({
	/** An image project from a template, its dev stack and the preview name; answers the preview address and the template's rules. */
	create: authedProcedure
		.input(
			z.object({
				name: AppName,
				template: z.enum(TEMPLATE_IDS),
				/** Where the data of the app goes: the system disk (absent) or a data disk. */
				dataPlace: StackDataPlace.optional(),
			}),
		)
		.output(z.object({ preview: z.string(), rules: z.string() }))
		.mutation(({ ctx, input }) =>
			appsOf(ctx).create({ ...input, actor: actorName(ctx) }),
		),

	/** Snapshot, image build, prod stack, deploy and health check. */
	release: authedProcedure
		.input(z.object({ name: AppName, message: z.string().max(200).optional() }))
		.output(z.object({ address: z.string(), build: z.number() }).and(Loaded))
		.mutation(({ ctx, input }) =>
			appsOf(ctx).release({
				name: input.name,
				...(input.message !== undefined ? { message: input.message } : {}),
				actor: actorName(ctx),
			}),
		),

	/** The snapshots of an app's files (no `snapshot`), or the files restored to one of them. */
	undo: authedProcedure
		.input(
			z.object({
				name: AppName,
				snapshot: z.number().int().positive().optional(),
			}),
		)
		.output(
			z.union([
				z
					.object({
						snapshots: z.array(z.object({ id: z.number(), label: z.string() })),
					})
					.and(Loaded),
				z.object({ restored: z.string() }).and(Loaded),
			]),
		)
		.mutation(({ ctx, input }) =>
			appsOf(ctx).undo({
				name: input.name,
				...(input.snapshot !== undefined ? { snapshot: input.snapshot } : {}),
			}),
		),

	/**
	 * What the file tools call first on an image project's scope: an app that was offloaded to a share is loaded back, any
	 * other project is left alone. The sentence to tell the caller, or null.
	 */
	ensureLocal: authedProcedure
		.input(z.object({ name: ImageProjectName }))
		.output(z.object({ note: z.string().nullable() }))
		.mutation(async ({ ctx, input }) => {
			const apps = appsOf(ctx);
			return {
				note: apps.isApp(input.name)
					? await apps.ensureLocal(input.name)
					: null,
			};
		}),

	/** Every app with its state, the share it is on, its last activity and its internal addresses. */
	list: authedProcedure
		.output(
			z.array(
				z.object({
					name: z.string(),
					template: z.string(),
					state: z.enum(["local", "offloading", "offloaded"]),
					share: z.string().nullable(),
					lastActivityAt: z.number(),
					folder: z.string(),
					preview: z.string().nullable(),
					address: z.string().nullable(),
				}),
			),
		)
		.query(({ ctx }) => appsOf(ctx).list()),

	/** The folder new apps are made in and the offload rule (a share and the idle days; 0 is never). */
	settings: router({
		get: authedProcedure
			.output(
				z.object({ root: z.string().nullable(), offload: OffloadSettings }),
			)
			.query(({ ctx }) => settingsOf(ctx).get()),

		set: authedProcedure
			.input(
				z.object({
					root: z.string().nullable().optional(),
					offload: OffloadSettings.optional(),
				}),
			)
			.output(
				z.object({ root: z.string().nullable(), offload: OffloadSettings }),
			)
			.mutation(async ({ ctx, input }) => {
				const saved = await settingsOf(ctx).set({
					...(input.root !== undefined ? { root: input.root } : {}),
					...(input.offload !== undefined ? { offload: input.offload } : {}),
				});
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					actor: actorName(ctx),
					action: "apps.settings.set",
				});
				return saved;
			}),
	}),

	/** Moves an app's files to the set share now (its dev stack goes; its released app stays). */
	offloadNow: authedProcedure
		.input(z.object({ name: AppName }))
		.output(z.object({ share: z.string() }))
		.mutation(({ ctx, input }) =>
			offloadOf(ctx).offloadNow(input.name, actorName(ctx)),
		),

	/** Brings an offloaded app back from its share. */
	loadBack: authedProcedure
		.input(z.object({ name: AppName }))
		.output(z.object({ note: z.string() }))
		.mutation(async ({ ctx, input }) => {
			appsOf(ctx).require(input.name);
			return { note: await offloadOf(ctx).loadBack(input.name) };
		}),

	/** Sets the activity of an app (the idle stop and the offload read it). Any other name is left alone. */
	touch: authedProcedure
		.input(z.object({ name: ImageProjectName }))
		.output(z.object({ app: z.boolean() }))
		.mutation(({ ctx, input }) => {
			const apps = appsOf(ctx);
			apps.touch(input.name);
			return { app: apps.isApp(input.name) };
		}),
});
