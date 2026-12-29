// Disk › Drives: the switches for the messages about drives and data disks.
import {
	NOTIFICATION_EVENT_LABEL,
	NOTIFICATION_GROUPS,
	type NotificationEvent,
} from "@neo/shared";
import { useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/fields";
import { mayOpen } from "@/features/access/model";
import { useAccess } from "@/features/access/useAccess";
import { errorText } from "@/features/settings/format";
import {
	useNotifications,
	useRefreshNotifications,
} from "@/features/settings/notifications/queries";
import { trpcClient } from "@/lib/trpc";

/** Only where the notification settings can be read: they belong to Settings, which a network can be kept out of. */
export function DisksNotifyCard() {
	return mayOpen(useAccess()?.levels, "settings") ? <Switches /> : null;
}

function Switches() {
	const { data: view } = useNotifications();
	const refresh = useRefreshNotifications();
	const [error, setError] = useState<string>();
	if (!view) return null;

	const toggle = async (event: NotificationEvent, enabled: boolean) => {
		setError(undefined);
		try {
			await trpcClient.notifications.events.set.mutate({ event, enabled });
			await refresh();
		} catch (cause) {
			setError(errorText(cause));
		}
	};
	const reaches = view.smtp !== null || view.push.devices.length > 0;

	return (
		<section aria-label="Tell me">
			<Card
				title="Tell me"
				subtitle="Messages about drives and data disks, by e-mail and push. Home shows the same."
			>
				<div className="stack-16">
					{NOTIFICATION_GROUPS.disks.map((event) => (
						<Switch
							key={event}
							label={NOTIFICATION_EVENT_LABEL[event].title}
							desc={NOTIFICATION_EVENT_LABEL[event].hint}
							checked={view.events[event]}
							onChange={(e) => void toggle(event, e.target.checked)}
						/>
					))}
					{reaches ? null : (
						<p className="muted">
							No e-mail address and no device is set up yet.{" "}
							<NavLink className="btn btn-link" href="/settings/notifications">
								Set up messages
							</NavLink>
						</p>
					)}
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
