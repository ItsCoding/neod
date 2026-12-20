import clsx from "clsx";
import { type MouseEvent, useEffect, useRef } from "react";
import { Icon, type IconName } from "@/components/icons";
import { isPlainClick } from "@/components/shell/nav";
import { activeItemId, type SidebarSection } from "./sidebar-model";

export type PillTab = {
	id: string;
	label: string;
	href: string;
	/** The icon of the root's sidebar row (design rule 1). */
	icon?: IconName | undefined;
	count?: number | undefined;
	/** Needs attention: a red dot. */
	dot?: boolean | undefined;
	/** What the dot says in words for assistive technology ("Needs attention" when not given; "2 updates waiting"). */
	dotLabel?: string | undefined;
};

/** The root sections of an app as scrolling pills under the large title. */
export function PillTabs({
	label,
	tabs,
	pathname,
	onNavigate,
}: {
	/** The accessible name of the strip ("Machines sections"). */
	label: string;
	tabs: readonly PillTab[];
	pathname: string;
	onNavigate(href: string): void;
}) {
	const section: SidebarSection = {
		id: "tabs",
		items: tabs.map((tab) => ({
			id: tab.id,
			label: tab.label,
			href: tab.href,
		})),
	};
	const active = activeItemId([section], pathname);
	const strip = useRef<HTMLElement>(null);
	// A strip of many pills (Activity has eight) scrolls sideways: bring the current one to the middle.
	useEffect(() => {
		const nav = strip.current;
		const pill =
			active === null
				? null
				: nav?.querySelector<HTMLElement>('[aria-current="page"]');
		if (!nav || !pill) return;
		// By the rectangles on the screen, not offsetLeft: that is measured from the offset parent, which is not the strip.
		const pillBox = pill.getBoundingClientRect();
		const navBox = nav.getBoundingClientRect();
		nav.scrollLeft +=
			pillBox.left + pillBox.width / 2 - (navBox.left + navBox.width / 2);
	}, [active]);
	const click = (href: string) => (event: MouseEvent<HTMLAnchorElement>) => {
		if (event.defaultPrevented || !isPlainClick(event)) return;
		event.preventDefault();
		onNavigate(href);
	};
	return (
		<nav className="nx-pills" aria-label={label} ref={strip}>
			{tabs.map((tab) => (
				<a
					key={tab.id}
					href={tab.href}
					className={clsx("nx-pill", active === tab.id && "on")}
					aria-current={active === tab.id ? "page" : undefined}
					onClick={click(tab.href)}
				>
					{tab.icon ? <Icon name={tab.icon} size="sm" /> : null}
					{tab.label}
					{tab.dot ? (
						<>
							<i className="nx-pill-dot" aria-hidden="true" />
							{/* the dot is a picture: say why it needs attention, as the sidebar rows do */}
							<span className="sr-only">
								{" "}
								{tab.dotLabel ?? "Needs attention"}
							</span>
						</>
					) : null}
					{tab.count !== undefined ? <em>{tab.count}</em> : null}
				</a>
			))}
		</nav>
	);
}
