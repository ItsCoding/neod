import clsx from "clsx";
import { Icon, type IconName } from "@/components/icons";
import { Logo } from "@/components/shell/nav";
import { ThemeSwitch } from "@/components/shell/ThemeSwitch";
import { Avatar } from "@/components/ui/badge";
import type { MenuItem } from "@/components/ui/menu";
import { navOf } from "@/features/native/app-navs";
import { focusedWindow } from "./actions";
import { Clock } from "./Clock";
import { useController, useOpenHref, useWindowTitles } from "./context";
import { DesktopMenu } from "./DesktopMenu";
import { deskNumber } from "./desk-model";
import { openApp } from "./dock-model";
import { type ProjectLinkId, projectLinks } from "./project-links";
import type { AppDef } from "./registry";
import { chordLabel, modifiers, modLabel } from "./shortcut-labels";
import { halveWindow } from "./snap-actions";
import { useChromeState } from "./store";
import type { WinId } from "./types";

/** One right-hand status item (host health, alerts). M3 feeds it from the shared subscriptions. */
export type StatusItem = {
	id: string;
	/** Accessible name. */
	label: string;
	icon?: IconName;
	text?: string;
	tone?: "ok" | "warn" | "bad";
	/** Red count bubble. */
	count?: number;
	onClick?: () => void;
	/** Opens this page in a window when the item is clicked (instead of `onClick`). */
	href?: string;
	/** The tooltip of the item (the host's operating system). */
	title?: string | undefined;
	/** A small status dot after the icon, in the item's tone. */
	dot?: boolean;
	/** A popover under the item (a menu); rows with an `href` open that page in a window. */
	menu?: MenuItem[];
};

/**
 * The menu bar (spec 9.3): the neo menu, the focused window's app and the Window menu on the left; status
 * items, search, the clock and the account menu on the right. 28 px high, in the shell's global layer.
 */
export function MenuBar({
	apps,
	status = [],
	onLauncher,
	onShortcuts,
	onSettings,
	onDesktopSettings,
	onAbout,
	onLogout,
	projectAddresses,
}: {
	apps: readonly AppDef[];
	/** The project's addresses for the Help menu (the tests pass their own); `PROJECT_LINKS` by default. */
	projectAddresses?: Readonly<Record<ProjectLinkId, string>>;
	status?: StatusItem[];
	onLauncher: () => void;
	onShortcuts: () => void;
	/** The account menu's "Settings" row (the Settings app); absent when the host has none. */
	onSettings?: () => void;
	onDesktopSettings?: () => void;
	onAbout?: () => void;
	onLogout?: () => void;
}) {
	const controller = useController();
	const open = useOpenHref();
	const titles = useWindowTitles();
	const { store } = controller;
	const state = useChromeState(store);
	const current = focusedWindow(state);
	const app = current
		? apps.find((candidate) => candidate.id === current.app)
		: undefined;
	const windows = Object.values(state.windows).sort(
		(a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)),
	);
	// Each window's own close guards run, one after the other; the first "no" (a window with unsaved work) stops the rest.
	const closeAll = async (ids: readonly WinId[]) => {
		for (const id of ids) {
			if (!(await controller.requestClose(id))) return;
		}
	};
	// "Close others" and "Close all" mean the windows in sight, not those of other desktops.
	const here = windows.filter((win) => win.desk === state.desk);
	const onThis = state.desks.length > 1 ? " on this desktop" : "";
	const others = current
		? here.filter((win) => win.id !== current.id).map((win) => win.id)
		: [];

	const neoItems: MenuItem[] = [
		...(onAbout
			? [{ label: "About neod", icon: "info" as const, onSelect: onAbout }]
			: []),
		...(onDesktopSettings
			? [
					{
						label: "Desktop settings",
						icon: "settings" as const,
						onSelect: onDesktopSettings,
					},
				]
			: []),
		// No "Lock" here: a lock that keeps the session would leave the apps opened in their own tabs reachable. Ending the session
		// is the account menu's "Log out" (one entry, not two).
	];

	const appItems: MenuItem[] = current
		? [
				...(app && (!app.single || navOf(app.id)?.severalWindows)
					? [
							{
								label: "New window",
								icon: "plus" as const,
								onSelect: () => openApp(controller, app, { forceNew: true }),
							},
						]
					: []),
				{
					label: "Close window",
					icon: "x",
					kbd: chordLabel("W"),
					onSelect: () => void controller.requestClose(current.id),
				},
			]
		: [];

	const windowItems: MenuItem[] = [
		{
			label: "Minimize",
			kbd: chordLabel("M"),
			disabled: !current,
			onSelect: () =>
				current && store.dispatch({ type: "minimize", id: current.id }),
		},
		{
			label: current?.state === "maximized" ? "Restore" : "Zoom",
			kbd: chordLabel("↑"),
			disabled: !current,
			onSelect: () =>
				current && store.dispatch({ type: "toggleMaximize", id: current.id }),
		},
		{
			label: "Left half",
			kbd: chordLabel("←"),
			disabled: !current,
			onSelect: () => current && halveWindow(controller, current.id, "left"),
		},
		{
			label: "Right half",
			kbd: chordLabel("→"),
			disabled: !current,
			onSelect: () => current && halveWindow(controller, current.id, "right"),
		},
		{
			label: current?.chromeless ? "Exit fill" : "Fill window",
			disabled: !current,
			onSelect: () =>
				current &&
				store.dispatch({
					type: "setChromeless",
					id: current.id,
					chromeless: !current.chromeless,
				}),
		},
		{
			label: "Bring all to front",
			disabled: windows.length === 0,
			onSelect: () => store.dispatch({ type: "bringAllToFront" }),
		},
		{ divider: true as const },
		{
			label: `Close others${onThis}`,
			disabled: others.length === 0,
			onSelect: () => void closeAll(others),
		},
		{
			label: `Close all${onThis}`,
			disabled: here.length === 0,
			onSelect: () => void closeAll(here.map((win) => win.id)),
		},
		{ divider: true as const },
		{
			label: "All desktops",
			icon: "grid",
			kbd: `${modifiers().alt} ↑`,
			onSelect: () => controller.overview.set(true),
		},
		...(windows.length > 0
			? [
					{ divider: true as const },
					...windows.map((win) => ({
						label: titles.title(win),
						right:
							win.desk !== state.desk
								? `Desktop ${deskNumber(state, win.desk)}`
								: win.state === "minimized"
									? "minimized"
									: undefined,
						checked: state.focused === win.id,
						onSelect: () => store.dispatch({ type: "focus", id: win.id }),
					})),
				]
			: []),
	];

	const accountItems: MenuItem[] = [
		{
			node: (
				<div className="menu-who">
					<b>Owner</b>
				</div>
			),
		},
		{ divider: true },
		...(onSettings
			? [
					{
						label: "Settings",
						icon: "settings" as const,
						onSelect: onSettings,
					},
				]
			: []),
		{
			label: "Command menu",
			icon: "search",
			kbd: modLabel("K"),
			onSelect: onLauncher,
		},
		{ node: <ThemeSwitch /> },
		{
			label: "Keyboard shortcuts",
			icon: "keyboard",
			kbd: "?",
			onSelect: onShortcuts,
		},
		...(onLogout
			? [
					{ divider: true as const },
					{
						label: "Log out",
						icon: "log-out" as const,
						danger: true,
						onSelect: onLogout,
					},
				]
			: []),
	];

	// The project's pages open in a browser tab; a link without an address (neo is not published yet) is not offered.
	const helpIcon = {
		documentation: "file-text",
		issues: "alert-circle",
		releaseNotes: "tag",
		repository: "git",
	} as const;
	const links: MenuItem[] = projectLinks(projectAddresses)
		.filter((link) => link.id !== "repository")
		.map((link) => ({
			label: link.label,
			icon: helpIcon[link.id],
			onSelect: () => window.open(link.href, "_blank", "noopener,noreferrer"),
		}));
	const helpItems: MenuItem[] = [
		...links,
		...(links.length > 0 ? [{ divider: true as const }] : []),
		{
			label: "Keyboard shortcuts",
			icon: "keyboard",
			kbd: "?",
			onSelect: onShortcuts,
		},
	];

	return (
		<div className="wm-menubar" role="toolbar" aria-label="Menu bar">
			{neoItems.length > 0 ? (
				<DesktopMenu
					label="neod menu"
					items={neoItems}
					trigger={
						<button
							type="button"
							className="mb-b mb-logo"
							aria-label="neod menu"
						>
							<span className="mb-mark">
								<Logo />
							</span>
						</button>
					}
				/>
			) : null}
			{appItems.length > 0 ? (
				<DesktopMenu
					label={`${app?.title ?? "App"} menu`}
					items={appItems}
					trigger={
						<button type="button" className="mb-b mb-app">
							{current
								? (titles.appTitle(current) ?? current.title)
								: app?.title}
						</button>
					}
				/>
			) : (
				<span className="mb-b mb-app is-idle">neod</span>
			)}
			<DesktopMenu
				label="Window menu"
				items={windowItems}
				trigger={
					<button type="button" className="mb-b">
						Window
					</button>
				}
			/>
			<DesktopMenu
				label="Help menu"
				items={helpItems}
				trigger={
					<button type="button" className="mb-b">
						Help
					</button>
				}
			/>
			<span className="mb-sp" />
			{status.map((item) => {
				const body = (
					<>
						{item.icon ? <Icon name={item.icon} /> : null}
						{item.dot ? <span className="mb-dot" aria-hidden="true" /> : null}
						{item.text ? <span className="mb-n">{item.text}</span> : null}
						{item.count ? <span className="mb-count">{item.count}</span> : null}
					</>
				);
				const className = clsx("mb-b", item.tone && `is-${item.tone}`);
				if (item.menu)
					return (
						<DesktopMenu
							key={item.id}
							label={item.label}
							align="end"
							items={item.menu.map((entry) =>
								"href" in entry && entry.href
									? {
											...entry,
											onSelect: () => void open(entry.href as string),
										}
									: entry,
							)}
							trigger={
								<button
									type="button"
									className={className}
									title={item.title}
									aria-label={item.label}
								>
									{body}
								</button>
							}
						/>
					);
				const { href } = item;
				const onClick = href ? () => void open(href) : item.onClick;
				return onClick ? (
					<button
						key={item.id}
						type="button"
						className={className}
						aria-label={item.label}
						title={item.title}
						onClick={onClick}
					>
						{body}
					</button>
				) : (
					<span
						key={item.id}
						className={className}
						role="status"
						aria-label={item.label}
						title={item.title}
					>
						{body}
					</span>
				);
			})}
			<button
				type="button"
				className="mb-b"
				aria-label="Search"
				onClick={onLauncher}
			>
				<Icon name="search" />
			</button>
			<Clock />
			<DesktopMenu
				label="Account menu"
				align="end"
				items={accountItems}
				trigger={
					<button
						type="button"
						className="mb-b mb-av"
						aria-label="Account menu"
					>
						<Avatar name="Owner" size="sm" />
					</button>
				}
			/>
		</div>
	);
}
