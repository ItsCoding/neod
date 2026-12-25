// Settings › Notifications › Reminders of to-dos: the switch for the messages of Notes. Shown only while Notes is on.
import {
	NOTIFICATION_EVENT_LABEL,
	NOTIFICATION_GROUPS,
	type NotificationEvent,
	type NotificationEventSwitches,
} from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/fields";
import { errorText } from "@/features/settings/format";
import { useRefreshNotifications } from "@/features/settings/notifications/queries";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";

export function NotesNotifyCard({
	events,
	pushDevices,
}: {
	events: NotificationEventSwitches;
	pushDevices: number;
}) {
	const features = useFeatures();
	const refresh = useRefreshNotifications();
	const [error, setError] = useState<string>();
	if (!features?.includes("notes")) return null;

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
		<section aria-label="Reminders of to-dos">
			<Card
				title="Reminders of to-dos"
				subtitle="Push messages from the to-do lists in Notes. A tap opens the to-do."
			>
				<div className="stack-16">
					{pushDevices === 0 ? (
						<Banner kind="info" title="Turn on push on a device first">
							These messages go to the devices listed under Push above.
						</Banner>
					) : null}
					{NOTIFICATION_GROUPS.notes.map((event) => (
						<Switch
							key={event}
							label={NOTIFICATION_EVENT_LABEL[event].title}
							desc={NOTIFICATION_EVENT_LABEL[event].hint}
							checked={events[event]}
							onChange={(e) => void toggle(event, e.target.checked)}
						/>
					))}
					{error ? (
						<Banner kind="error" title="The change was not saved">
							{error}
						</Banner>
					) : null}
				</div>
			</Card>
		</section>
	);
}
