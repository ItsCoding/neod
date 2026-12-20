import { Icon } from "@/components/icons";
import { isPlainClick, useGo } from "@/components/shell/nav";
import { PageHeader } from "@/components/ui/page-header";
import { useAppHost } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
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
}: {
	current: SectionId;
	/** The page's title; the section's label when it is left out. */
	title?: string;
	/** The line under the title; the section's `sub` (the one of the phone list) when it is left out. */
	subtitle?: string;
}) {
	const host = useAppHost();
	const go = useGo();
	const section = SETTINGS_SECTIONS.find((s) => s.id === current);
	const label = title ?? section?.label ?? "Settings";
	const subtitle = given ?? section?.sub;
	const inWindow = host?.kind === "window";
	const appName = host?.app === "backups" ? "Backups" : "Settings";
	useScreen(host ? { title: inWindow ? appName : label } : null);
	if (host?.kind === "phone") {
		return subtitle ? <p className="set-sub">{subtitle}</p> : null;
	}
	if (host) {
		return (
			<>
				{host.wide ? null : (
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
				<PageHeader title={label} subtitle={subtitle} />
			</>
		);
	}
	return (
		<>
			<PageHeader
				title={label}
				subtitle={subtitle}
				crumbs={[{ label: "Settings", href: "/settings" }, { label }]}
			/>
			<SettingsTabs current={current} />
		</>
	);
}
