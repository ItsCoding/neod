import type { ReactNode } from "react";
import { PageHeader } from "@/components/ui/page-header";
import { useAppHost } from "@/features/native/app-host";
import { RootTabs } from "@/features/native/RootTabs";
import { useScreen } from "@/features/native/ScreenChrome";
import { useFeatures } from "@/lib/features";
import { diskNav } from "./app-nav";
import { diskChoice } from "./useDiskBox";
import "./disk.css";

export type DiskSectionId =
	"overview" | "space" | "nas" | "where" | "drives" | "reserve";

const SECTION_SUBTITLE: Record<DiskSectionId, string> = {
	overview: "How full each disk is and when it was last scanned",
	space: "What uses the space, with growth and who uses it",
	nas: "NFS shares that neod mounts for ISO images and backups",
	where:
		"Which folders neod uses, who uses them and whether a backup holds them",
	drives: "The drives of your boxes, their health and what is on them",
	reserve: "Space the machines' pool keeps free",
};

/**
 * The frame of every Disk page. Inside the native shell the title bar (desktop) or navigation bar (phone) carries the title and
 * the sidebar or pill tabs carry the sections; a window too narrow for its sidebar, and the classic layout, get the section tabs
 * here. Outside the shell the page keeps its own header.
 */
export function DiskPage({
	current,
	title,
	actions,
	boxes,
	children,
}: {
	current: DiskSectionId;
	/** The page's title; the section's label when it is left out. */
	title?: string;
	/** Buttons beside the page header on a desktop window or the classic layout; the phone has them in `children`. */
	actions?: ReactNode;
	/** The switch between the computers, on a page that is about one of them. */
	boxes?: ReactNode;
	children: ReactNode;
}) {
	const host = useAppHost();
	// every section: the computer chosen is still there when the Overview is opened again
	diskChoice.useHold();
	const features = useFeatures();
	const roots = diskNav.roots.filter(
		(r) => !r.feature || features?.includes(r.feature),
	);
	const label = title ?? roots.find((r) => r.id === current)?.label ?? "Disk";
	const subtitle = SECTION_SUBTITLE[current];
	useScreen(
		host
			? {
					title: host.kind === "window" ? "Disk" : label,
					subtitle,
				}
			: null,
	);
	const ownTabs = host === null || (host.kind === "window" && !host.wide);
	return (
		<div className="dsk" data-section={current}>
			{host?.kind === "phone" ? null : (
				<PageHeader title={label} subtitle={subtitle} primary={actions} />
			)}
			{ownTabs ? <RootTabs nav={diskNav} current={current} /> : null}
			{boxes}
			<div className="dsk-body">
				{host?.kind === "phone" && actions ? (
					<div className="dsk-actions">{actions}</div>
				) : null}
				{children}
			</div>
		</div>
	);
}
