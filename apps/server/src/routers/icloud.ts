import {
	ICloudCodeInput,
	ICloudConnectInput,
	ICloudDestination,
	ICloudFolderList,
	ICloudFoldersInput,
	ICloudImmichTarget,
	ICloudImmichTargetsInput,
	ICloudMoveInput,
	ICloudMovePanelServerInput,
	ICloudMovePreview,
	ICloudMoveStartInput,
	ICloudMoveState,
	ICloudPasswordInput,
	ICloudSuggestions,
	ICloudUpdateInput,
	ICloudView,
	ItemJob,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import {
	authedProcedure,
	criticalProcedure,
	requirePanelSession,
	router,
} from "../trpc.js";
import { Ok } from "./stub.js";

// The iCloud account (`backups.icloud`). All of it is for the owner at the panel: no API token, no Assistant, no MCP.
// What moves the Apple credentials or the archive is confirmed again (`criticalProcedure`).

const NEEDS =
	"iCloud needs Docker backups and neod's vault key on a Linux host.";

function icloudOf(ctx: Context) {
	requirePanelSession(ctx);
	const service = ctx.services.icloud;
	if (!service) throw new NeoError("UNAVAILABLE", NEEDS);
	return service;
}

/** Written after the action succeeded. */
const audit = (ctx: Context, action: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action: `backup.icloud.${action}`,
		target: "icloud",
		ip: ctx.ip,
	});

/** "Move..." of the folders: what the move needs is wired with the account. */
function moverOf(ctx: Context) {
	const mover = icloudOf(ctx).move;
	if (!mover) throw new NeoError("UNAVAILABLE", NEEDS);
	return mover;
}

const ok = { ok: true as const };

export const icloudRouter = router({
	view: authedProcedure.output(ICloudView).query(({ ctx }) => {
		requirePanelSession(ctx);
		return (
			ctx.services.icloud?.view() ?? {
				available: false,
				reason: NEEDS,
				account: null,
				active: null,
			}
		);
	}),

	connect: criticalProcedure
		.input(ICloudConnectInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			await icloudOf(ctx).connect(input);
			audit(ctx, "connect");
			return ok;
		}),

	update: criticalProcedure
		.input(ICloudUpdateInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			await icloudOf(ctx).update(input);
			audit(ctx, "update");
			return ok;
		}),

	setPassword: criticalProcedure
		.input(ICloudPasswordInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			icloudOf(ctx).setPassword(input.password);
			audit(ctx, "password");
			return ok;
		}),

	disconnect: criticalProcedure.output(Ok).mutation(({ ctx }) => {
		icloudOf(ctx).disconnect();
		audit(ctx, "disconnect");
		return ok;
	}),

	test: authedProcedure.output(ItemJob).mutation(async ({ ctx }) => {
		const started = await icloudOf(ctx).test();
		audit(ctx, "test");
		return started;
	}),

	verifyCode: authedProcedure
		.input(ICloudCodeInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			await icloudOf(ctx).verifyCode(input.jobId, input.code);
			audit(ctx, "code");
			return ok;
		}),

	folders: authedProcedure
		.input(ICloudFoldersInput)
		.output(ICloudFolderList)
		.query(({ ctx, input }) =>
			icloudOf(ctx).folders(input.share, input.folder),
		),

	createFolder: authedProcedure
		.input(ICloudDestination)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			await icloudOf(ctx).createFolder(input);
			audit(ctx, "create-folder");
			return ok;
		}),

	immichTargets: authedProcedure
		.input(ICloudImmichTargetsInput)
		.output(z.array(ICloudImmichTarget))
		.query(({ ctx, input }) => icloudOf(ctx).immichTargets(input)),

	/**
	 * Move the folders of the archive (docs/icloud-backup.md). The preview changes nothing; starting, "I moved it" (a move in the NAS
	 * panel), "Done" (Immich's stack changed by hand), what a NAS is and the undo are confirmed again.
	 */
	move: router({
		preview: authedProcedure
			.input(ICloudMoveInput)
			.output(ICloudMovePreview)
			.query(({ ctx, input }) => moverOf(ctx).preview(input)),

		start: criticalProcedure
			.input(ICloudMoveStartInput)
			.output(ItemJob)
			.mutation(async ({ ctx, input }) => {
				const started = await moverOf(ctx).start(input);
				audit(ctx, "move");
				return started;
			}),

		panelDone: criticalProcedure.output(Ok).mutation(({ ctx }) => {
			moverOf(ctx).panelDone();
			audit(ctx, "move-panel-done");
			return ok;
		}),

		stackDone: criticalProcedure.output(Ok).mutation(({ ctx }) => {
			moverOf(ctx).stackDone();
			audit(ctx, "move-stack-done");
			return ok;
		}),

		/** What kind of NAS a server is, said once (neod never asks the NAS). */
		setPanel: criticalProcedure
			.input(ICloudMovePanelServerInput)
			.output(Ok)
			.mutation(({ ctx, input }) => {
				moverOf(ctx).setPanel(input.server, input.kind);
				audit(ctx, "move-nas");
				return ok;
			}),

		undo: criticalProcedure.output(Ok).mutation(async ({ ctx }) => {
			await moverOf(ctx).undo();
			audit(ctx, "move-undo");
			return ok;
		}),

		state: authedProcedure.output(ICloudMoveState).query(({ ctx }) => {
			requirePanelSession(ctx);
			return (
				icloudOf(ctx).move?.state() ?? {
					jobId: null,
					phase: null,
					waiting: null,
					panel: [],
					error: null,
					undo: null,
				}
			);
		}),
	}),

	/** The folders offered to a new connection: Drive in the home folder, Photos on the Home share (see the storage layout). */
	suggestions: authedProcedure
		.output(ICloudSuggestions)
		.query(({ ctx }) => icloudOf(ctx).suggestions()),
});
