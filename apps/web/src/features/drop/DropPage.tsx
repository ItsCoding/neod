import type { ReactNode } from "react";
import { PageHeader } from "@/components/ui/page-header";
import { useAppHost } from "@/features/native/app-host";
import { RootTabs } from "@/features/native/RootTabs";
import { useScreen } from "@/features/native/ScreenChrome";
import { dropNav } from "./app-nav";
import "./drop.css";

export type DropSectionId = "history" | "links" | "rooms" | "settings";

const SECTION_SUBTITLE: Record<DropSectionId, string> = {
	history: "Files, text and pictures you sent to neod from your devices",
	links: "Public links to your files, and links for guests to send you files",
	rooms: "Live rooms where you and your guests see everything that is sent",
	settings: "Where Drop keeps its files, how much, and the iPhone Shortcut",
};

/**
 * The frame of every Drop page, like the Disk app's: inside the native shell the title bar or navigation bar carries the title and
 * the sidebar or pill tabs the sections; a window too narrow for its sidebar gets the section tabs here.
 */
export function DropPage({
	current,
	actions,
	children,
}: {
	current: DropSectionId;
	/** Buttons beside the page header on a desktop window; the phone has them in `children`. */
	actions?: ReactNode;
	children: ReactNode;
}) {
	const host = useAppHost();
	const roots = dropNav.roots;
	const label = roots.find((r) => r.id === current)?.label ?? "Drop";
	const subtitle = SECTION_SUBTITLE[current];
	useScreen(
		host ? { title: host.kind === "window" ? "Drop" : label, subtitle } : null,
	);
	const ownTabs = host === null || (host.kind === "window" && !host.wide);
	return (
		<div className="drp" data-section={current}>
			{host?.kind === "phone" ? null : (
				<PageHeader title={label} subtitle={subtitle} primary={actions} />
			)}
			{ownTabs ? <RootTabs nav={dropNav} current={current} /> : null}
			<div className="drp-body">
				{host?.kind === "phone" && actions ? (
					<div className="drp-actions">{actions}</div>
				) : null}
				{children}
			</div>
		</div>
	);
}
