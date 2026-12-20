import type { DeviceInfo, TerminalSession } from "@neo/shared";
import clsx from "clsx";
import { type ComponentProps, useCallback, useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { isPlainClick, NavLink } from "@/components/shell/nav";
import { Tip } from "@/components/ui/tooltip";
import { STATUS_LABEL } from "./status";

const STORAGE_KEY = "neo-terminal-tabs";

function readTabs(): string[] {
	try {
		const parsed: unknown = JSON.parse(
			localStorage.getItem(STORAGE_KEY) ?? "[]",
		);
		return Array.isArray(parsed)
			? parsed.filter((id): id is string => typeof id === "string")
			: [];
	} catch {
		return [];
	}
}

/** Sessions open in this browser, in order; the one on screen is added. Stored in localStorage. */
export function useOpenTabs(currentId: string | undefined) {
	const [tabs, setTabs] = useState(readTabs);
	useEffect(() => {
		if (!currentId) return;
		setTabs((current) =>
			current.includes(currentId) ? current : [...current, currentId],
		);
	}, [currentId]);
	useEffect(() => {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(tabs));
	}, [tabs]);
	const close = useCallback(
		(id: string) => setTabs((current) => current.filter((t) => t !== id)),
		[],
	);
	return { tabs, close };
}

export type DotKind = "here" | "else" | "mirror" | "det";

/** How this device stands to a session: controlling it, someone else does, mirroring it, or nobody does. */
export function dotKind(session: TerminalSession, device: DeviceInfo): DotKind {
	if (session.controller?.device.id === device.id) return "here";
	if (session.mirrors.some((m) => m.device.id === device.id)) return "mirror";
	return session.controller ? "else" : "det";
}

/** The words of the dot, from the one status vocabulary (`status.ts`): a running session says who is attached. */
const DOT_LABEL: Record<DotKind, string> = {
	here: `${STATUS_LABEL.running}: controlling here`,
	else: `${STATUS_LABEL.running}: attached on another device`,
	mirror: `${STATUS_LABEL.running}: mirroring`,
	det: STATUS_LABEL.waiting,
};

export function StateDot({ kind }: { kind: DotKind }) {
	return kind === "mirror" ? (
		<span className="trm-dot is-mirror" role="img" aria-label={DOT_LABEL[kind]}>
			<Icon name="eye" size="xs" />
		</span>
	) : (
		<span
			className={`trm-dot is-${kind}`}
			role="img"
			aria-label={DOT_LABEL[kind]}
		/>
	);
}

/** A link of the strip: the page's own navigation when it is given one (the strip is in a title bar), else a plain `NavLink`. */
function StripLink({
	href,
	onNavigate,
	onClick,
	...props
}: ComponentProps<"a"> & {
	href: string;
	onNavigate: ((href: string) => void) | undefined;
}) {
	if (!onNavigate) return <NavLink href={href} onClick={onClick} {...props} />;
	return (
		<a
			href={href}
			// `onClick` is the tooltip's (the link sits in a `Tip`): it runs first, then the click is the page's navigation.
			onClick={(event) => {
				onClick?.(event);
				if (event.defaultPrevented || !isPlainClick(event)) return;
				event.preventDefault();
				onNavigate(href);
			}}
			{...props}
		/>
	);
}

/** Tabs of the open sessions, a new-session link and the link to the sessions manager. Closing a tab asks (the page does). */
export function TabStrip({
	currentId,
	tabs,
	sessions,
	device,
	onOpen,
	onClose,
	onNavigate,
}: {
	currentId: string;
	tabs: readonly string[];
	/** Undefined while the list loads. */
	sessions: readonly TerminalSession[] | undefined;
	device: DeviceInfo;
	onOpen: (id: string) => void;
	onClose: (id: string) => void;
	/**
	 * In a window's title bar the strip sits outside the window's router: its links go through the page's own `go`. Without
	 * it (the classic view) they are ordinary links of the page.
	 */
	onNavigate?: (href: string) => void;
}) {
	const byId = new Map(sessions?.map((s) => [s.id, s]));
	// Once the list is known, tabs of sessions that no longer exist go away; the current one always stays.
	const shown = tabs.filter(
		(id) => id === currentId || !sessions || byId.has(id),
	);
	return (
		<div className="trm-tabs">
			<div className="trm-tabs-s" role="tablist" aria-label="Open sessions">
				{shown.map((id) => {
					const session = byId.get(id);
					const active = id === currentId;
					const name = session?.name ?? id;
					return (
						<div
							key={id}
							role="presentation"
							className={clsx("trm-tab", active && "is-active")}
						>
							<button
								type="button"
								role="tab"
								aria-selected={active}
								className="trm-tab-b"
								onClick={() => onOpen(id)}
							>
								<span className="trm-tg-i">
									<Icon
										name={
											!session || session.target === "host"
												? "hard-drive"
												: "monitor"
										}
									/>
								</span>
								<span className="trm-tab-n">{name}</span>
								{session ? <StateDot kind={dotKind(session, device)} /> : null}
							</button>
							<Tip text="Close terminal">
								<button
									type="button"
									className="trm-tab-x"
									aria-label={`Close ${name}`}
									onClick={() => onClose(id)}
								>
									<Icon name="x" size="xs" />
								</button>
							</Tip>
						</div>
					);
				})}
			</div>
			<Tip text="New session">
				<StripLink
					href="/terminal/new"
					onNavigate={onNavigate}
					className="btn btn-ghost btn-sm btn-icon trm-plus"
					aria-label="New session"
				>
					<Icon name="plus" />
				</StripLink>
			</Tip>
			<StripLink
				href="/terminal/sessions"
				onNavigate={onNavigate}
				className="btn btn-sm trm-sess-btn"
			>
				<Icon name="list" size="sm" />
				<span>Sessions</span>
				{sessions ? <span className="count">{sessions.length}</span> : null}
			</StripLink>
		</div>
	);
}
