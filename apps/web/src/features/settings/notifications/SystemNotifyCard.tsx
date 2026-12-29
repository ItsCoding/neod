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
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { useRefreshNotifications } from "./queries";

/** Settings › Notifications › Services: the switch for the message about a service of neod that is down, by e-mail and push. */
export function SystemNotifyCard({
	events,
}: {
	events: NotificationEventSwitches;
}) {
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
		<section aria-label="Services">
			<Card
				title="Services"
				subtitle="What neod itself runs on, on this server and on your boxes."
			>
				<div className="stack-16">
					{NOTIFICATION_GROUPS.system.map((event) => (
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
