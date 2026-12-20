import { DockerRetentionSettings, PriceSetting } from "@neo/shared";
import { auditActor, writeAudit } from "../auth/audit.js";
import {
	readActivityPrice,
	writeActivityPrice,
} from "../settings/activity-price.js";
import {
	readDockerRetention,
	writeDockerRetention,
} from "../settings/docker-retention.js";
import { authedProcedure, router } from "../trpc.js";
import { featureOn } from "./machines.js";

/**
 * Settings > Docker. Plain values only (counts and days): no secret is read or written here, so no login rule applies.
 * Every change is audited. Refused (UNAVAILABLE, like the other feature-gated routers) when `docker` is off.
 */
export const settingsRouter = router({
	docker: router({
		get: authedProcedure.output(DockerRetentionSettings).query(({ ctx }) => {
			featureOn(ctx, "docker");
			return readDockerRetention(ctx.deps.db);
		}),
		set: authedProcedure
			.input(DockerRetentionSettings)
			.output(DockerRetentionSettings)
			.mutation(({ ctx, input }) => {
				featureOn(ctx, "docker");
				const next = writeDockerRetention(ctx.deps.db, input, ctx.deps.clock());
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "settings.docker.set",
					target: `${next.deployCount} deploys, ${next.deployDays} days, ${next.revisionsKept} revisions`,
					ip: ctx.ip,
				});
				return next;
			}),
	}),

	/**
	 * Settings > System: the electricity price the Hardware tab turns its energy total into a cost with (CPU package only, not the
	 * machine at the wall). The price is money, so a change needs a signed-in session like the other writes here that
	 * change what the owner relies on; a read does not. Audited; refused when `activity` is off.
	 */
	activity: router({
		price: router({
			get: authedProcedure.output(PriceSetting).query(({ ctx }) => {
				featureOn(ctx, "activity");
				return readActivityPrice(ctx.deps.db);
			}),
			set: authedProcedure
				.input(PriceSetting)
				.output(PriceSetting)
				.mutation(({ ctx, input }) => {
					featureOn(ctx, "activity");
					const next = writeActivityPrice(ctx.deps.db, input, ctx.deps.clock());
					writeAudit(ctx.deps.db, ctx.deps.clock(), {
						...auditActor(ctx),
						action: "settings.activity.price.set",
						target: next
							? `${next.perKwh} ${next.currency} per kWh`
							: "removed",
						ip: ctx.ip,
					});
					return next;
				}),
		}),
	}),
});
