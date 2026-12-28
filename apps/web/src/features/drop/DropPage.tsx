import type { ReactNode } from "react";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { useAppHost } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import "./drop.css";

const PAGES = {
	list: {
		title: "Drop",
		subtitle: "Send a file or a text, and see where it got",
	},
	settings: {
		title: "Drop settings",
		subtitle:
			"The public address, new links, messages, storage and the iPhone Shortcut",
	},
};

/**
 * The frame of Drop's two pages: the list, with the gear to the settings, and the settings, with the way back. On a
 * phone the navigation bar carries the title and the gear.
 */
export function DropPage({
	current,
	children,
}: {
	current: keyof typeof PAGES;
	children: ReactNode;
}) {
	const host = useAppHost();
	const phone = host?.kind === "phone";
	const { title, subtitle } = PAGES[current];
	useScreen(
		host
			? {
					title: host.kind === "window" ? "Drop" : title,
					subtitle,
					...(phone && current === "list"
						? {
								actions: [
									{
										id: "settings",
										label: "Drop settings",
										icon: "settings",
										href: "/drop/settings",
									},
								],
							}
						: {}),
				}
			: null,
	);
	return (
		<div className="drp" data-section={current}>
			{phone ? null : (
				<PageHeader
					title={title}
					subtitle={subtitle}
					back={
						current === "settings"
							? { label: "Drop", href: "/drop" }
							: undefined
					}
					primary={
						current === "list" ? (
							<Button asChild variant="ghost" iconOnly icon="settings">
								<NavLink href="/drop/settings" aria-label="Drop settings">
									{null}
								</NavLink>
							</Button>
						) : undefined
					}
				/>
			)}
			<div className="drp-body">{children}</div>
		</div>
	);
}
