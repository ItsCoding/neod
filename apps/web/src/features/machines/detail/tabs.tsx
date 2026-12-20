import { BackupsTab } from "@/features/machines/detail/BackupsTab";
import { ConsoleTab } from "@/features/machines/detail/ConsoleTab";
import { HardwareTab } from "@/features/machines/detail/HardwareTab";
import { LogsTab } from "@/features/machines/detail/LogsTab";
import type { DetailTab } from "@/features/machines/detail/MachineDetailPage";
import { OverviewTab } from "@/features/machines/detail/OverviewTab";
import { PublishingTab } from "@/features/machines/detail/PublishingTab";
import { SnapshotsTab } from "@/features/machines/detail/SnapshotsTab";

/** The detail tabs of this build; the page shows the tabs it is given and nothing else. */
export const DETAIL_TABS: DetailTab[] = [
	{ id: "overview", label: "Overview", render: (m) => <OverviewTab m={m} /> },
	{ id: "console", label: "Console", render: (m) => <ConsoleTab m={m} /> },
	{
		id: "hardware",
		label: "Hardware",
		render: (m) => <HardwareTab m={m} />,
		attention: (m) =>
			m.pendingRestart.length > 0 &&
			(m.state === "running" || m.state === "paused"),
	},
	{
		id: "publishing",
		label: "Publishing",
		render: (m) => <PublishingTab m={m} />,
		feature: "machines.web-address",
	},
	{
		id: "snapshots",
		label: "Snapshots",
		render: (m) => <SnapshotsTab m={m} />,
		count: (m) => m.snapshotCount,
	},
	{
		id: "backups",
		label: "Backups",
		render: (m) => <BackupsTab m={m} />,
		feature: "machines.backups",
	},
	{ id: "logs", label: "Logs", render: (m) => <LogsTab m={m} /> },
];
