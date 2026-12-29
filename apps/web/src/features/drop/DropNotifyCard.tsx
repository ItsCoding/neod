// Drop › Settings › Tell me: the switch for the message that a link's file was downloaded. Off until it is switched on.
import {
	NOTIFICATION_EVENT_LABEL,
	NOTIFICATION_GROUPS,
	type NotificationEvent,
} from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { Switch } from "@/components/ui/fields";
import { RetryButton } from "@/components/ui/retry-button";
import { errorText } from "@/features/settings/format";
import {
	useNotifications,
	useRefreshNotifications,
} from "@/features/settings/notifications/queries";
import { trpcClient } from "@/lib/trpc";

export function DropNotifyCard() {
	const view = useNotifications();
	const refresh = useRefreshNotifications();
	const [error, setError] = useState<string>();

	const toggle = async (event: NotificationEvent, enabled: boolean) => {
		setError(undefined);
		try {
			await trpcClient.notifications.events.set.mutate({ event, enabled });
			await refresh();
		} catch (cause) {
			setError(errorText(cause));
		}
	};

	return (
		<section aria-label="Tell me">
			<Card title="Tell me" subtitle="Push messages to your own devices.">
				{view.isPending ? (
					<Skeleton kind="rows" lines={1} />
				) : view.isError && !view.data ? (
					<Banner
						kind="error"
						title="Could not load the notification settings"
						action={
							<RetryButton
								loading={view.isFetching}
								onClick={() => void view.refetch()}
							/>
						}
					>
						{errorText(view.error)}
					</Banner>
				) : (
					<div className="stack-16">
						{NOTIFICATION_GROUPS.drop.map((event) => (
							<Switch
								key={event}
								label={NOTIFICATION_EVENT_LABEL[event].title}
								desc={NOTIFICATION_EVENT_LABEL[event].hint}
								checked={view.data.events[event]}
								onChange={(e) => void toggle(event, e.target.checked)}
							/>
						))}
						{view.data.push.devices.length === 0 ? (
							<p className="muted">
								No device gets push messages yet.{" "}
								<a className="btn btn-link" href="/settings/notifications">
									Turn push on
								</a>
							</p>
						) : null}
						{error ? (
							<Banner kind="error" title="The change was not saved">
								{error}
							</Banner>
						) : null}
					</div>
				)}
			</Card>
		</section>
	);
}
