import { StackLogs } from "@/features/docker/logs/StackLogs";
import { ComposeTab } from "@/features/docker/stack/ComposeTab";
import { DeploymentsTab } from "@/features/docker/stack/DeploymentsTab";
import { EnvTab } from "@/features/docker/stack/EnvTab";
import { FilesTab } from "@/features/docker/stack/FilesTab";
import { OverviewTab } from "@/features/docker/stack/OverviewTab";
import { PublishingTab } from "@/features/docker/stack/PublishingTab";
import { SettingsTab } from "@/features/docker/stack/SettingsTab";
import type { StackTab } from "@/features/docker/stack/StackDetailPage";
import { StorageTab } from "@/features/docker/stack/StorageTab";
import { TvVersionsTab } from "@/features/docker/stack/TvVersionsTab";

/** The tabs of the stack detail in this build; the page shows these and nothing else. */
export const STACK_TABS: StackTab[] = [
	{
		id: "overview",
		label: "Overview",
		render: (s) => <OverviewTab stack={s} />,
		attention: (s) => s.state === "crashloop",
	},
	{
		id: "compose",
		label: "Compose",
		render: (s) => <ComposeTab stack={s} />,
		attention: (s) => s.composeDirty,
	},
	{
		id: "files",
		label: "Files",
		render: (s) => <FilesTab key={s.id} stack={s} />,
	},
	{
		id: "env",
		label: "Environment",
		render: (s) => <EnvTab stack={s} />,
		attention: (s) => s.envDirty,
		count: (_s, envCount) => envCount,
	},
	{
		id: "storage",
		label: "Storage",
		render: (s) => <StorageTab stack={s} />,
		attention: (s) => s.state === "waiting-nas",
	},
	{
		// shown by the page only for a Jellyfin stack the server supports (`media.supported`)
		id: "tv-versions",
		label: "TV versions",
		render: (s) => <TvVersionsTab key={s.id} stack={s} />,
	},
	{
		id: "publishing",
		label: "Publishing",
		render: (s) => <PublishingTab stack={s} />,
		count: (s) => s.publicHostnames.length || undefined,
	},
	{
		id: "logs",
		label: "Logs",
		render: (s) => <StackLogs stack={s} />,
	},
	{
		id: "deployments",
		label: "Deployments",
		render: (s, view) => <DeploymentsTab stack={s} jobId={view.jobId} />,
	},
	{
		id: "settings",
		label: "Settings",
		// the form starts again when the hooks arrive or go: it must never save what it was not shown
		render: (s) => (
			<SettingsTab key={`${s.id}:${s.withheld ?? false}`} stack={s} />
		),
	},
];
