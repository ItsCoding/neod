import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { isPlainClick, useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { useAppHost } from "@/features/native/app-host";
import { type ScreenAction, useScreen } from "@/features/native/ScreenChrome";
import { SettingsTabs } from "./SettingsTabs";
import { SETTINGS_SECTIONS, type SectionId } from "./sections";

/**
 * The top of a Settings page, and of the Backups page. Inside the native shell:
 * - a desktop window keeps the app's name in its title bar and heads the page with its own title (as the mocks do); the
 *   sidebar replaces the tabs, and a window too narrow for its sidebar adds a way back to the list;
 * - the phone's navigation bar takes the page's title (`useScreen`), so the page draws none, and the bar is the way back.
 * Outside the shell (the classic layout, a plain component test) the page keeps its header with the breadcrumb and the tabs.
 */
export function SettingsHead({
	current,
	title,
	subtitle: given,
	actions,
	back,
	badges,
}: {
	/** The row of this page, or "setup": "Finish setting up" has no row in the list of sections. */
	current: SectionId | "setup";
	/** A page below a section: the way back to it (a window, and the breadcrumb; the phone's bar already is one). */
	back?: { label: string; href: string };
	/** What stands beside the title; the phone draws no title, so the page places it itself there. */
	badges?: ReactNode;
	/** The page's title; the section's label when it is left out. */
	title?: string;
	/** The line under the title; the section's `sub` (the one of the phone list) when it is left out. */
	subtitle?: ReactNode;
	/** What the page can do: in the phone's navigation bar, elsewhere as buttons beside the title. */
	actions?: ScreenAction[];
}) {
	const host = useAppHost();
	const go = useGo();
	const section = SETTINGS_SECTIONS.find((s) => s.id === current);
	const label = title ?? section?.label ?? "Settings";
	const subtitle = given ?? section?.sub;
	const inWindow = host?.kind === "window";
	const appName = host?.app === "backups" ? "Backups" : "Settings";
	useScreen(
		host
			? {
					title: inWindow ? appName : label,
					...(host.kind === "phone" && actions ? { actions } : {}),
				}
			: null,
	);
	if (host?.kind === "phone") {
		return subtitle ? <p className="set-sub">{subtitle}</p> : null;
	}
	const buttons = actions?.length
		? actions.map((action) => (
				<Button
					key={action.id}
					variant={action.primary ? "primary" : "secondary"}
					icon={action.icon}
					disabled={action.disabled}
					onClick={action.onSelect}
				>
					{action.label}
				</Button>
			))
		: undefined;
	if (host) {
		return (
			<>
				{host.wide || back ? null : (
					<a
						className="set-back"
						href="/settings"
						onClick={(event) => {
							if (event.defaultPrevented || !isPlainClick(event)) return;
							event.preventDefault();
							go("/settings");
						}}
					>
						<Icon name="chevron-left" />
						Settings
					</a>
				)}
				<PageHeader
					title={label}
					badges={badges}
					subtitle={subtitle}
					back={back}
					primary={buttons}
				/>
			</>
		);
	}
	return (
		<>
			<PageHeader
				title={label}
				badges={badges}
				subtitle={subtitle}
				crumbs={[
					{ label: "Settings", href: "/settings" },
					...(back ? [back] : []),
					{ label },
				]}
				primary={buttons}
			/>
			<SettingsTabs current={current} />
		</>
	);
}
