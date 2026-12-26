import {
	NOTIFICATION_EVENT_LABEL,
	NOTIFICATION_GROUPS,
	type NotificationEvent,
} from "@neo/shared";
import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { Switch } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/features/settings/format";
import {
	useNotifications,
	useRefreshNotifications,
} from "@/features/settings/notifications/queries";
import { trpcClient } from "@/lib/trpc";

/**
 * Backups › Settings › Notifications: which backup events tell you. The channels (e-mail, push) are a general neo setting on
 * Settings › Notifications; this card only chooses the events, saves each switch at once, and can send a test through the channels.
 */
export function NotificationsCard() {
	const go = useGo();
	const toast = useToast();
	const view = useNotifications();
	const refresh = useRefreshNotifications();
	const [testing, setTesting] = useState(false);
	const [error, setError] = useState<string>();

	if (view.isLoadingError)
		return (
			<section aria-label="Notifications">
				<Card title="Notifications">
					<Banner
						kind="error"
						title="Could not load the notification settings"
						action={
							<Button size="sm" onClick={() => void view.refetch()}>
								Try again
							</Button>
						}
					>
						{errorText(view.error)}
					</Banner>
				</Card>
			</section>
		);
	if (!view.data)
		return (
			<section aria-label="Notifications">
				<Card title="Notifications">
					<Skeleton lines={3} />
				</Card>
			</section>
		);

	const { smtp, push, events } = view.data;
	const channels = [
		smtp ? `E-mail to ${smtp.to.join(", ")}` : null,
		push.devices.length > 0
			? `Push to ${push.devices.length} ${push.devices.length === 1 ? "device" : "devices"}`
			: null,
	].filter((c): c is string => c !== null);

	const toggle = async (event: NotificationEvent, enabled: boolean) => {
		setError(undefined);
		try {
			await trpcClient.notifications.events.set.mutate({ event, enabled });
			await refresh();
		} catch (cause) {
			setError(errorText(cause));
		}
	};

	const sendTest = async () => {
		setTesting(true);
		try {
			const results = await Promise.all([
				smtp ? trpcClient.notifications.testEmail.mutate() : null,
				push.devices.length > 0
					? trpcClient.notifications.testPush.mutate(undefined)
					: null,
			]);
			for (const r of results)
				if (r) toast(r.message, { kind: r.ok ? "success" : "error" });
			await refresh();
		} catch (cause) {
			toast(errorText(cause), { kind: "error" });
		} finally {
			setTesting(false);
		}
	};

	return (
		<section aria-label="Notifications">
			<Card
				title="Notifications"
				subtitle="A neod-wide setting. Backups are the first thing to use it: you hear about a failed or overdue backup instead of finding out when you need it."
				actions={
					<Button
						size="sm"
						icon="send"
						loading={testing}
						onClick={() => void sendTest()}
						{...(channels.length === 0
							? { disabledReason: "Set up e-mail or push first." }
							: {})}
					>
						Send a test
					</Button>
				}
			>
				<div className="stack-16">
					{channels.length === 0 ? (
						<Banner kind="info" title="No way to reach you yet">
							Set up e-mail or turn on push on a device, and these events start
							to arrive.
						</Banner>
					) : (
						<p className="t13">{channels.join(" · ")}</p>
					)}
					<div className="stack-16">
						{NOTIFICATION_GROUPS.backups.map((event) => (
							<Switch
								key={event}
								label={NOTIFICATION_EVENT_LABEL[event].title}
								desc={NOTIFICATION_EVENT_LABEL[event].hint}
								checked={events[event]}
								onChange={(e) => void toggle(event, e.target.checked)}
							/>
						))}
					</div>
					{error ? (
						<Banner kind="error" title="The change was not saved">
							{error}
						</Banner>
					) : null}
					<div>
						<Button
							icon="settings"
							onClick={() => go("/settings/notifications")}
						>
							Set up e-mail and push
						</Button>
					</div>
				</div>
			</Card>
		</section>
	);
}
