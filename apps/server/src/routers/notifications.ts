import {
	NeoError,
	NotificationEventsSet,
	NotificationLogEntry,
	NotificationsView,
	NotificationTestResult,
	PushDeviceIdInput,
	PushDeviceView,
	PushPublicKey,
	PushRenameInput,
	PushSubscribeInput,
	PushUnsubscribeInput,
	SmtpInput,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, router } from "../trpc.js";
import { Ok } from "./stub.js";

// `notifications.*` (B7): the channels (e-mail and push) and which backup events use them. Panel only: an API token or an Assistant
// run cannot change where messages go (a changed host or recipient would redirect them). Nothing returns the SMTP password or the
// push key; the views say `passwordSet` and list devices by name and service. Audit rows name what changed, never a value.

const panelOnly = authedProcedure.use(({ ctx, next }) => {
	if (
		ctx.session.tokenId !== undefined ||
		ctx.apiToken !== undefined ||
		ctx.assistant !== undefined
	)
		throw new NeoError("FORBIDDEN", "Notifications are managed in the panel.");
	return next();
});

function notifyOf(ctx: Context) {
	const notify = ctx.services.notify;
	if (!notify)
		throw new NeoError("UNAVAILABLE", "Notifications are not available");
	return notify;
}

const audit = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});

export const notificationsRouter = router({
	get: panelOnly
		.output(NotificationsView)
		.query(({ ctx }) => notifyOf(ctx).view()),

	setSmtp: panelOnly
		.input(SmtpInput)
		.output(NotificationsView)
		.mutation(({ ctx, input }) => {
			const view = notifyOf(ctx).setSmtp(input);
			audit(ctx, "notifications.smtp.set", input.host);
			return view;
		}),

	testEmail: panelOnly
		.output(NotificationTestResult)
		.mutation(({ ctx }) => notifyOf(ctx).testEmail()),

	/** The public half of neo's VAPID key (made on first use): the `applicationServerKey` of the browser's subscription. */
	vapidPublicKey: panelOnly
		.output(PushPublicKey)
		.query(async ({ ctx }) => ({ key: await notifyOf(ctx).vapidPublicKey() })),

	subscribe: panelOnly
		.input(PushSubscribeInput)
		.output(PushDeviceView)
		.mutation(({ ctx, input }) => {
			const device = notifyOf(ctx).subscribe(input);
			audit(ctx, "notifications.push.subscribe", device.name);
			return device;
		}),

	unsubscribe: panelOnly
		.input(PushUnsubscribeInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			notifyOf(ctx).unsubscribe(input);
			audit(ctx, "notifications.push.unsubscribe", input.id ?? "this device");
			return { ok: true as const };
		}),

	renameDevice: panelOnly
		.input(PushRenameInput)
		.output(PushDeviceView)
		.mutation(({ ctx, input }) =>
			notifyOf(ctx).renameDevice(input.id, input.name),
		),

	testPush: panelOnly
		.input(PushDeviceIdInput.partial().optional())
		.output(NotificationTestResult)
		.mutation(({ ctx, input }) => notifyOf(ctx).testPush(input?.id)),

	events: router({
		set: panelOnly
			.input(NotificationEventsSet)
			.output(NotificationsView)
			.mutation(({ ctx, input }) => {
				const view = notifyOf(ctx).setEvent(input.event, input.enabled);
				audit(
					ctx,
					input.enabled ? "notifications.event.on" : "notifications.event.off",
					input.event,
				);
				return view;
			}),
	}),

	log: panelOnly
		.output(z.array(NotificationLogEntry))
		.query(({ ctx }) => notifyOf(ctx).log()),
});
