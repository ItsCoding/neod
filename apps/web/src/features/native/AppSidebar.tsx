import type { Color } from "@neo/shared";
import clsx from "clsx";
import {
	Fragment,
	type KeyboardEvent,
	type MouseEvent,
	type ReactNode,
	useId,
	useRef,
} from "react";
import { ColourDot } from "@/components/ColourDot";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { isPlainClick } from "@/components/shell/nav";
import { StatusDot, type StatusKind } from "@/components/ui/status-dot";
import { BUILTIN_APPS } from "@/features/desktop/builtin-apps";
import type { BuiltinAppId } from "@/page-def";
import {
	activeItemId,
	type SidebarItem,
	type SidebarSection,
} from "./sidebar-model";

/** What a state dot says in text, for assistive technology. */
const DOT_TEXT: Record<StatusKind, string> = {
	running: "Running",
	stopped: "Stopped",
	warn: "Warning",
	error: "Error",
	info: "Info",
	neutral: "Idle",
};

const FOCUSABLE = "[data-nx-focus]";

function ItemBody({ item }: { item: SidebarItem }) {
	const lead =
		item.lead ??
		(item.icon ? (
			<Icon name={item.icon} />
		) : item.dot ? (
			<StatusDot kind={item.dot} />
		) : null);
	return (
		<>
			{lead ? <span className="nv-l">{lead}</span> : null}
			<span className="nv-t">
				{item.label}
				{item.sub ? <i>{item.sub}</i> : null}
			</span>
			{item.tag ? <span className="nv-tag">{item.tag}</span> : null}
			{/* The state is a dot at the end of the row, after the icon (design rule 1). */}
			{item.mark}
			{item.dot && (item.icon || item.lead) ? (
				<StatusDot kind={item.dot} />
			) : null}
			{item.dot ? (
				<span className="sr-only"> {item.dotText ?? DOT_TEXT[item.dot]}</span>
			) : null}
			{item.count !== undefined ? (
				<>
					{" "}
					<em>{item.count}</em>
				</>
			) : null}
			{item.trail ? (
				<span className="nv-trail" aria-hidden="true">
					<Icon name={item.trail} />
				</span>
			) : null}
		</>
	);
}

/**
 * The shared pieces of every sidebar. The apps with a sidebar of their own (the Files places, the Notes tree, the Assistant chat
 * rail) compose these instead of keeping their own heading, row and focus styles: `nv-h` heading, `nv-i` row, arrow keys.
 */

/** Up and Down move the focus between the `data-nx-focus` elements inside `root`. */
export function moveFocusOnArrows(
	root: HTMLElement | null,
	event: KeyboardEvent<HTMLElement>,
) {
	if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
	// A disabled row cannot take the focus: the arrows step over it.
	const all = [
		...(root?.querySelectorAll<HTMLElement>(`${FOCUSABLE}:not(:disabled)`) ??
			[]),
	];
	const at = all.indexOf(document.activeElement as HTMLElement);
	if (at < 0) return;
	const next = all[at + (event.key === "ArrowDown" ? 1 : -1)];
	event.preventDefault();
	next?.focus();
}

/** The small caps heading of a section, with the optional "+" beside it. */
export function SidebarHeading({
	title,
	id,
	action,
	colour,
}: {
	title: string;
	id?: string;
	action?: ReactNode;
	colour?: Color | undefined;
}) {
	return (
		<div className="nv-h">
			<ColourDot color={colour} />
			<span className="nv-title" id={id}>
				{title}
			</span>
			{action}
		</div>
	);
}

/** Three grey rows while a list loads; the header above stays (rule 7). */
export function SidebarSkeleton({ rows = 3 }: { rows?: number }) {
	return (
		<div className="nv-skel" role="status" aria-busy="true">
			<span className="sr-only">Loading</span>
			{Array.from({ length: rows }, (_, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: identical placeholders
				<span className="nv-i nv-sk" aria-hidden="true" key={i}>
					<span className="skel skel-circle nv-sk-i" />
					<span className="skel nv-sk-t" style={{ width: `${70 - i * 12}%` }} />
				</span>
			))}
		</div>
	);
}

/** The muted line of a list that has nothing in it ("No stacks yet"). */
export function SidebarEmpty({ text }: { text: string }) {
	return <p className="nv-empty">{text}</p>;
}

/**
 * The sidebar of an app window (native UI spec 7.3): sections of links with counts and state dots. Plain clicks go through
 * `onNavigate` (the window's router); modified clicks stay the browser's. Up and Down move the focus between the items.
 */
export function AppSidebar({
	app,
	sections,
	pathname,
	onNavigate,
}: {
	app: BuiltinAppId;
	sections: readonly SidebarSection[];
	pathname: string;
	onNavigate(href: string): void;
}) {
	const nav = useRef<HTMLElement | null>(null);
	const uid = useId();
	const active = activeItemId(sections, pathname);
	const title = BUILTIN_APPS.find((a) => a.id === app)?.title ?? app;

	const follow = (href: string) => (event: MouseEvent<HTMLAnchorElement>) => {
		if (event.defaultPrevented || !isPlainClick(event)) return;
		event.preventDefault();
		onNavigate(href);
	};

	const onKeyDown = (event: KeyboardEvent<HTMLElement>) =>
		moveFocusOnArrows(nav.current, event);

	const heading = (section: SidebarSection, title: string) => {
		const drawn = (
			<SidebarHeading
				title={title}
				colour={section.colour}
				id={`${uid}-${section.id}`}
				action={
					section.action ? (
						<a
							className="btn-i"
							href={section.action.href}
							aria-label={section.action.label}
							title={section.action.label}
							data-nx-focus
							onClick={follow(section.action.href)}
						>
							<Icon name={section.action.icon} />
						</a>
					) : null
				}
			/>
		);
		// a menu needs an element of its own around the heading; the arrows reach it, and Shift+F10 or the menu key opens
		return section.menu
			? section.menu(
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the keyboard way to the heading's menu
					<div className="nv-hm" tabIndex={0} data-nx-focus>
						{drawn}
					</div>,
				)
			: drawn;
	};

	return (
		// biome-ignore lint/a11y/noNoninteractiveElementInteractions: arrow keys move between the links inside this landmark
		<nav
			ref={nav}
			className="nx-nav"
			aria-label={`${title} sections`}
			onKeyDown={onKeyDown}
		>
			{sections.map((section) => (
				<div
					key={section.id}
					className="nv-sec"
					{...(section.title
						? { role: "group", "aria-labelledby": `${uid}-${section.id}` }
						: {})}
				>
					{section.title ? heading(section, section.title) : null}
					{section.loading ? <SidebarSkeleton /> : null}
					{!section.loading && section.items.length === 0 && section.empty ? (
						<SidebarEmpty text={section.empty} />
					) : null}
					{(section.loading ? [] : section.items).map((item) => {
						const row = (it: SidebarItem, child: boolean) => {
							const on = it.id === active;
							const className = clsx(
								"nv-i",
								child && "nv-c",
								on && "on",
								it.off && "is-off",
							);
							// What the trailing icon means, as the entry's description (its name stays the label).
							const trailId = `${uid}-${section.id}-${it.id}-trail`;
							const describedBy = it.trailLabel ? trailId : undefined;
							const drawn =
								it.href !== undefined ? (
									<a
										{...colourMark(it.colour)}
										className={className}
										href={it.href}
										aria-current={on ? "page" : undefined}
										aria-describedby={describedBy}
										data-nx-focus
										onClick={follow(it.href)}
									>
										<ItemBody item={it} />
									</a>
								) : (
									<button
										{...colourMark(it.colour)}
										type="button"
										className={className}
										aria-current={on ? "page" : undefined}
										aria-describedby={describedBy}
										data-nx-focus
										onClick={() => it.onSelect?.()}
									>
										<ItemBody item={it} />
									</button>
								);
							return (
								<Fragment key={it.id}>
									{it.menu ? it.menu(drawn) : drawn}
									{it.trailLabel ? (
										<span hidden id={trailId}>
											{it.trailLabel}
										</span>
									) : null}
								</Fragment>
							);
						};
						return (
							<Fragment key={item.id}>
								{row(item, false)}
								{item.children && item.children.length > 0 ? (
									// biome-ignore lint/a11y/useSemanticElements: a fieldset draws a border and a legend; this is a plain named group of links
									<div className="nv-kids" role="group" aria-label={item.label}>
										{item.children.map((child) => row(child, true))}
									</div>
								) : null}
							</Fragment>
						);
					})}
					{section.footer ? <div className="nv-f">{section.footer}</div> : null}
				</div>
			))}
		</nav>
	);
}
