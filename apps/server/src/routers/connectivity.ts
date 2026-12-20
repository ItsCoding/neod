import {
	ConnectivitySettings,
	ConnectivityStatus,
	ConnectivityTarget,
	HistoryRange,
	NeoError,
	OutageRecord,
	TargetHistory,
	TargetInput,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import { checkTargetForSave } from "../connectivity/policy.js";
import type { Context } from "../context.js";
import { authedProcedure, router, sessionActive } from "../trpc.js";

/** With the feature off the whole router does not exist as far as the caller can tell. */
function partsOf(ctx: Context) {
	const parts = ctx.services.connectivity;
	if (!ctx.deps.config.features.includes("activity") || !parts)
		throw new NeoError("NOT_FOUND", "Not found");
	return parts;
}

/** `connectivity.target.<action>`: the id of the target only; names, hosts and addresses never go into the audit. */
const audit = (ctx: Context, action: string, target?: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action: `connectivity.${action}`,
		target,
		ip: ctx.ip,
	});

const TargetId = z.string().min(1).max(40);

const TestResult = z.object({
	outcome: z.enum(["ok", "fail", "off"]),
	latencyMs: z.number().nullable(),
	via: z.enum(["icmp", "tcp"]).nullable(),
	error: z.string().nullable(),
	detail: z.string().nullable(),
});

const REFRESH_MS = 30_000;
const DEBOUNCE_MS = 300;

/** Re-reads the networks of this host, then checks what an edited target would dial. */
async function checkForSave(
	parts: NonNullable<Context["services"]["connectivity"]>,
	value: z.output<typeof TargetInput>,
) {
	await parts.net.refresh();
	await checkTargetForSave(value, parts.net, { resolve4: parts.resolve4 });
}

export const connectivityRouter = router({
	status: authedProcedure
		.output(ConnectivityStatus)
		.query(({ ctx }) => partsOf(ctx).service.status()),

	/** The status now, then again after probes finish (at most a few times a second) and every 30 s. */
	watch: authedProcedure.subscription(async function* ({ ctx, signal }) {
		const { service } = partsOf(ctx);
		let wake = () => {};
		let dirty = true;
		const off = service.onChange(() => {
			dirty = true;
			wake();
		});
		signal?.addEventListener("abort", () => wake());
		try {
			while (!signal?.aborted) {
				// The context was built when the socket opened: a revoked or expired session must not keep receiving.
				if (!ctx.session || !sessionActive(ctx, ctx.session))
					throw new NeoError("UNAUTHENTICATED", "Sign in first");
				dirty = false;
				yield service.status();
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, REFRESH_MS);
					wake = () => {
						clearTimeout(timer);
						resolve();
					};
					if (dirty || signal?.aborted) wake();
				});
				if (dirty && !signal?.aborted)
					await new Promise((done) => setTimeout(done, DEBOUNCE_MS));
			}
		} finally {
			off();
		}
	}),

	history: authedProcedure
		.input(z.object({ id: TargetId, range: HistoryRange }))
		.output(TargetHistory)
		.query(({ ctx, input }) =>
			partsOf(ctx).service.history(input.id, input.range),
		),

	outages: authedProcedure
		.input(
			z.object({
				limit: z.number().int().min(1).max(200).default(50),
				scope: TargetId.optional(),
			}),
		)
		.output(z.array(OutageRecord))
		.query(({ ctx, input }) =>
			partsOf(ctx).service.outages(input.limit, input.scope),
		),

	settings: router({
		get: authedProcedure
			.output(ConnectivitySettings)
			.query(({ ctx }) => partsOf(ctx).targets.settings()),
		set: authedProcedure
			.input(ConnectivitySettings)
			.output(ConnectivitySettings)
			.mutation(({ ctx, input }) => {
				const parts = partsOf(ctx);
				const next = parts.targets.setSettings(input);
				audit(ctx, "settings.set");
				parts.service.changed();
				return next;
			}),
	}),

	targets: router({
		list: authedProcedure
			.output(z.array(ConnectivityTarget))
			.query(({ ctx }) => partsOf(ctx).targets.list()),

		create: authedProcedure
			.input(TargetInput)
			.output(ConnectivityTarget)
			.mutation(async ({ ctx, input }) => {
				const parts = partsOf(ctx);
				const value = TargetInput.parse(input);
				parts.service.reserveEdit();
				await checkForSave(parts, value);
				const created = parts.targets.create(value);
				audit(ctx, "target.create", created.id);
				parts.service.changed();
				return created;
			}),

		update: authedProcedure
			.input(z.object({ id: TargetId, target: TargetInput }))
			.output(ConnectivityTarget)
			.mutation(async ({ ctx, input }) => {
				const parts = partsOf(ctx);
				const value = TargetInput.parse(input.target);
				parts.service.reserveEdit();
				await checkForSave(parts, value);
				const updated = parts.targets.update(input.id, value);
				audit(ctx, "target.update", updated.id);
				parts.service.changed(updated.id);
				return updated;
			}),

		remove: authedProcedure
			.input(z.object({ id: TargetId }))
			.output(z.object({ ok: z.literal(true) }))
			.mutation(({ ctx, input }) => {
				const parts = partsOf(ctx);
				parts.targets.remove(input.id);
				audit(ctx, "target.remove", input.id);
				parts.service.changed(input.id, "removed");
				return { ok: true as const };
			}),

		/** Puts back the targets neo ships with that were deleted. */
		resetDefaults: authedProcedure
			.output(z.object({ added: z.number().int() }))
			.mutation(({ ctx }) => {
				const parts = partsOf(ctx);
				const added = parts.targets.resetDefaults();
				audit(ctx, "target.reset");
				parts.service.changed();
				return { added };
			}),

		/** One probe of a definition (stored or not), to see what it would say. Nothing is stored. */
		test: authedProcedure
			.input(TargetInput)
			.output(TestResult)
			.mutation(async ({ ctx, input }) => {
				const parts = partsOf(ctx);
				const value = TargetInput.parse(input);
				// the limiter comes first: looking up the definition (a network refresh and a name lookup) is the costly part
				return parts.service.test(value, () => checkForSave(parts, value));
			}),
	}),
});
