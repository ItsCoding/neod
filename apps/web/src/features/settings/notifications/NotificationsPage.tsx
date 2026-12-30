import { Banner } from "@/components/ui/banner";
import { Skeleton } from "@/components/ui/empty";
import { SectionHead } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { errorText } from "../format";
import { SettingsHead } from "../SettingsHead";
import "../settings.css";
import { NotesNotifyCard } from "@/features/notes/NotesNotifyCard";
import { ClaudeNotifyCard } from "./ClaudeNotifyCard";
import { EmailCard } from "./EmailCard";
import { LogCard } from "./LogCard";
import { PushCard } from "./PushCard";
import { useNotifications } from "./queries";
import { SystemNotifyCard } from "./SystemNotifyCard";

/**
 * Settings › Notifications: where neo tells you things. E-mail through your own mail server and push to the devices where you turned
 * it on; Backups › Settings chooses which backup events use them. Secrets (the mail password, the push key) are write-only.
 */
export function NotificationsPage() {
	const view = useNotifications();
	let body: React.ReactNode;
	if (view.isPending) body = <Skeleton kind="rows" lines={4} />;
	else if (view.isError)
		body = (
			<Banner
				kind="error"
				title="Could not load the notification settings"
				action={<RetryButton onClick={() => void view.refetch()} />}
			>
				{errorText(view.error)}
			</Banner>
		);
	else
		body = (
			<>
				<EmailCard
					saved={view.data.smtp}
					secretsAvailable={view.data.secretsAvailable}
				/>
				<PushCard devices={view.data.push.devices} />
				<ClaudeNotifyCard
					events={view.data.events}
					pushDevices={view.data.push.devices.length}
				/>
				<NotesNotifyCard
					events={view.data.events}
					pushDevices={view.data.push.devices.length}
				/>
				<SystemNotifyCard events={view.data.events} />
				<section aria-label="Delivery log">
					<SectionHead
						title="Delivery log"
						desc="The last 200 messages neod tried to send, on every channel."
					/>
					<LogCard />
				</section>
			</>
		);
	return (
		<div className="set" data-testid="settings-notifications">
			<SettingsHead
				current="notifications"
				subtitle="E-mail and push messages from neod, first for backups."
			/>
			<div className="set-sections">{body}</div>
		</div>
	);
}
