import { Navigate, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { PageHeader } from "@/components/ui/page-header";
import { List, ListRow, Tile } from "@/components/ui/table";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { useFeatures } from "@/lib/features";
import { ChecklistSummary, SETUP_HREF } from "./checklist/ChecklistCard";
import { useChecklist } from "./checklist/use-checklist";
import { firstPage, visibleGroups } from "./sections";
import "./settings.css";

/** How long a wide window waits to hear whether a step of the setup list waits, before it opens the first page. */
const SETUP_WAIT_MS = 2000;

/**
 * Settings. A wide window or screen goes straight to the first section (the sections are the sidebar or the tab strip there),
 * or to "Finish setting up" while a recommended step waits; a compact window and the phone list the sections. Unbuilt sections are left out, not disabled. Inside the native shell the
 * title belongs to the window's title bar or the phone's large title.
 */
export function SettingsPage() {
	const host = useAppHost();
	const wide = useWideLayout();
	const navigate = useNavigate();
	const features = useFeatures();
	// The phone has no sidebar, however wide its frame is (landscape).
	const sidebar = wide && host?.kind !== "phone";
	// A compact window is drawn at the viewport's width first: it goes to the first page only once its frame has measured.
	const measured = host?.measured ?? true;
	useScreen(host ? { title: "Settings" } : null);
	const { landing } = useChecklist();
	const [late, setLate] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setLate(true), SETUP_WAIT_MS);
		return () => clearTimeout(timer);
	}, []);
	if (sidebar) {
		if (!measured || (landing === "wait" && !late)) return null;
		const to = landing === "setup" ? SETUP_HREF : firstPage(features).href;
		return <Navigate to={to} replace />;
	}
	const go = (href: string) => void navigate({ to: href });
	return (
		<div className="set set-phone">
			{host ? null : <PageHeader title="Settings" />}
			<ChecklistSummary />
			{visibleGroups(features).map((group) => (
				// biome-ignore lint/a11y/useSemanticElements: a fieldset is for form fields; these are links
				<div
					className="set-lg"
					key={group.id}
					role="group"
					aria-labelledby={`set-lg-${group.id}`}
				>
					<div className="set-lg-h" id={`set-lg-${group.id}`}>
						{group.title}
					</div>
					<List>
						{group.sections.map((s) => (
							<ListRow
								key={s.id}
								quiet={s.soon !== undefined}
								lead={<Tile icon={s.icon} />}
								title={s.label}
								sub={s.sub}
								trail={
									s.opens ? (
										<>
											<Icon name="arrow-up-right" />
											<span className="sr-only">Opens the {s.opens} app</span>
										</>
									) : undefined
								}
								chevron={!s.opens}
								href={s.href}
								onNavigate={go}
							/>
						))}
					</List>
				</div>
			))}
		</div>
	);
}
