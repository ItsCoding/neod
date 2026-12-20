import clsx from "clsx";
import type { KeyboardEvent } from "react";
import { Icon, type IconName } from "@/components/icons";
import { isPlainClick, useGo } from "@/components/shell/nav";
import { useControllable } from "@/lib/hooks";

export type TabItem = {
	id: string;
	label: string;
	/** Renders a link (sub routes) instead of a button. */
	href?: string;
	count?: number | string;
	icon?: IconName;
	/** Red attention dot. */
	dot?: boolean;
	disabled?: boolean;
};

/** Underline tabs. Switches content through `onValueChange`; arrow keys move between tabs. */
export function Tabs({
	items,
	value,
	defaultValue,
	onValueChange,
	label = "Sections",
	className,
}: {
	items: TabItem[];
	value?: string;
	defaultValue?: string;
	onValueChange?: (id: string) => void;
	label?: string;
	/** Extra classes on the strip (`tabs-flush` pulls it out by the page padding, as the click dummy does). */
	className?: string;
}) {
	const [active, set] = useControllable(
		value,
		defaultValue ?? items[0]?.id ?? "",
		onValueChange,
	);
	const go = useGo();
	function onKeyDown(e: KeyboardEvent<HTMLElement>) {
		const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
		if (!step) return;
		const tabs = [
			...e.currentTarget.querySelectorAll<HTMLElement>(
				"[role=tab]:not([disabled])",
			),
		];
		const at = tabs.indexOf(document.activeElement as HTMLElement);
		tabs[(at + step + tabs.length) % tabs.length]?.focus();
		e.preventDefault();
	}
	return (
		<div
			className={clsx("tabs", className)}
			role="tablist"
			aria-label={label}
			onKeyDown={onKeyDown}
		>
			{items.map((t) => {
				const on = t.id === active;
				const props = {
					className: clsx("tab", on && "is-active"),
					role: "tab",
					"aria-selected": on,
					"aria-current": on ? ("page" as const) : undefined,
					tabIndex: on ? 0 : -1,
				};
				const body = (
					<>
						{t.icon ? <Icon name={t.icon} size="sm" /> : null}
						{t.label}
						{t.count !== undefined ? (
							<span className="count">{t.count}</span>
						) : null}
						{t.dot ? <i className="tab-dot" /> : null}
					</>
				);
				return t.href ? (
					<a
						key={t.id}
						href={t.href}
						{...props}
						onClick={(event) => {
							set(t.id);
							// A plain click navigates through the router (the window's router in the Desktop view); a modified
							// click (new tab, download) is left to the browser.
							if (event.defaultPrevented || !isPlainClick(event)) return;
							event.preventDefault();
							go(t.href as string);
						}}
					>
						{body}
					</a>
				) : (
					<button
						key={t.id}
						type="button"
						disabled={t.disabled}
						{...props}
						onClick={() => set(t.id)}
					>
						{body}
					</button>
				);
			})}
		</div>
	);
}
