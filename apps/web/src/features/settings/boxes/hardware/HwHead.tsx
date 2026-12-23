import type { ReactNode } from "react";
import { PageHeader } from "@/components/ui/page-header";
import { useAppHost } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { SettingsTabs } from "../../SettingsTabs";
import "../../settings.css";

/**
 * The top of a page of the hardware check. It sits under Settings > Boxes: a desktop window heads the page with its own title and
 * a way back to Boxes, the phone's navigation bar takes the title and is the way back, and outside the native shell the page keeps
 * its breadcrumb and the tabs of Settings.
 */
export function HwHead({
	title,
	subtitle,
	back,
	actions,
}: {
	title: string;
	subtitle?: ReactNode;
	back: { label: string; href: string };
	/** Buttons that go with the page (Check again, Compare). */
	actions?: ReactNode;
}) {
	const host = useAppHost();
	useScreen(
		host ? { title: host.kind === "window" ? "Settings" : title } : null,
	);
	if (host?.kind === "phone")
		return (
			<>
				{subtitle ? <p className="set-sub">{subtitle}</p> : null}
				{actions ? (
					<div className="row g8 wrap-f" style={{ marginBottom: 12 }}>
						{actions}
					</div>
				) : null}
			</>
		);
	if (host)
		return (
			<PageHeader
				title={title}
				subtitle={subtitle}
				back={back}
				primary={actions}
			/>
		);
	return (
		<>
			<PageHeader
				title={title}
				subtitle={subtitle}
				crumbs={[
					{ label: "Settings", href: "/settings" },
					{ label: back.label, href: back.href },
					{ label: title },
				]}
				primary={actions}
			/>
			<SettingsTabs current="boxes" />
		</>
	);
}
