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
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { useRefreshNotifications } from "./queries";

/**
 * Settings › Notifications › Claude Code sessions: which Claude state changes reach you as a message. Shown only while the
 * `terminal` feature is on. Each switch saves at once. Push needs a device first; the switches stay usable without one.
 */
export function ClaudeNotifyCard({
	events,
	pushDevices,
}: {
	events: NotificationEventSwitches;
	pushDevices: number;
}) {
	const features = useFeatures();
	const refresh = useRefreshNotifications();
	const [error, setError] = useState<string>();
	if (!features?.includes("terminal")) return null;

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
		<section aria-label="Claude Code sessions">
			<Card
				title="Claude Code sessions"
				subtitle="Push messages when a session in the terminal needs your approval, waits for you, finishes or stops with an error. Apart from approvals, nothing is sent while you have that session's chat open."
			>
				<div className="stack-16">
					{pushDevices === 0 ? (
						<Banner kind="info" title="Turn on push on a device first">
							These messages go to the devices listed under Push above.
						</Banner>
					) : null}
					{NOTIFICATION_GROUPS.claude.map((event) => (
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
