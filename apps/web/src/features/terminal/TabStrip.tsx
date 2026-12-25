import {
	type Color,
	type DeviceInfo,
	isServerTarget,
	type TerminalSession,
} from "@neo/shared";
import * as ContextMenu from "@radix-ui/react-context-menu";
import clsx from "clsx";
import {
	type ComponentProps,
	type CSSProperties,
	type KeyboardEvent,
	type PointerEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { isPlainClick, NavLink } from "@/components/shell/nav";
import { useLayer } from "@/components/ui/layer";
import { useToast } from "@/components/ui/toast";
import { Tip } from "@/components/ui/tooltip";
import { DRAG_THRESHOLD } from "@/features/desktop/limits";
import { trpcClient } from "@/lib/trpc";
import { nameError } from "./names";
import { useSessionContext, useSessionTitles } from "./session-info";
import { type SessionEntry, sessionEntries } from "./session-menu";
import { STATUS_LABEL } from "./status";
import { TabGhost } from "./TabGhost";
import {
	type DragScene,
	decideTabDrop,
	insertionAt,
	type TabRelease,
} from "./tab-drag";
import type { OtherWindow } from "./useTerminalWindow";
// The strip and `StateDot` style themselves: Sessions shows both and loads none of the session page, which imports this file too.
import "./terminal.css";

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

const tabIcon = (session: TerminalSession | undefined) =>
	!session || session.target === "host"
		? "hard-drive"
		: isServerTarget(session.target)
			? "server"
			: "monitor";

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

/** The dot of a session: never that of one that runs well while its computer does not answer. */
export function SessionDot({
	session,
	device,
}: {
	session: TerminalSession;
	device: DeviceInfo;
}) {
	return session.answering?.state === "silent" ? (
		<SilentMark />
	) : (
		<StateDot kind={dotKind(session, device)} />
	);
}

/** In the dot's place while the session's computer does not answer. */
export function SilentMark() {
	return (
		<span className="trm-silent" title="Not responding">
			<Icon name="alert-triangle" size="xs" />
			<span className="sr-only">Not responding</span>
		</span>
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

/** Moving a tab out of this window (desktop only). */
export type TabMoves = {
	/** The other Terminal windows. */
	targets: readonly OtherWindow[];
	/** True when the tab left this window. */
	toNewWindow(id: string, tiled: "right" | undefined): boolean;
	toWindow(id: string, target: OtherWindow): boolean;
	/** A tab of `strip` starts to be dragged: what is on screen; null where it cannot leave its strip. */
	begin(strip: Element): DragScene | null;
	/** The drag is over, however it ended. */
	end(): void;
	/** Let go away from the own title bar. */
	drop(id: string, release: TabRelease): void;
};

/**
 * A tab closed with the keyboard: its neighbour takes the focus once the tab is gone, after the page's question if it
 * asks one. Module state: the page, and with it this strip, may be replaced meanwhile.
 */
let afterKeyboardClose: { gone: string; next: string } | undefined;

/** Touch screens start a drag after a press this long, so a swipe still scrolls the strip. */
const TOUCH_PRESS_MS = 300;
/** The gap between two chips (`.trm-tabs-s`). */
const CHIP_GAP = 4;

type Press = {
	id: string;
	pointerId: number;
	x: number;
	y: number;
	/** A touch is armed by holding still; a mouse or pen is at once. */
	armed: boolean;
	timer?: ReturnType<typeof setTimeout> | undefined;
	/** Set once the pointer has moved far enough. */
	drag?: {
		/** The chips as they were: id, left edge and width. */
		chips: { id: string; left: number; width: number }[];
		bar: DOMRect;
		/** What is on screen; null where the tab cannot leave its strip (classic view). */
		scene: DragScene | null;
	};
};

/** A drag on screen: how far the tab has moved, and before which tab it would drop (`null`: at the end). */
type Drag = {
	id: string;
	dx: number;
	beforeId: string | null;
	shifts: Record<string, number>;
	/** The pointer has left the reorder area: nothing in the strip moves. */
	off?: boolean;
	/** What letting go there would do. */
	release?: TabRelease | undefined;
};

/**
 * Press and move a tab to reorder it, or drag it out of its title bar to another window or a new one (spec 14, 3.1 and
 * 3.3). Pointer events only, nothing crosses the DOM. Esc, a cancelled pointer and leaving the browser window put
 * everything back.
 */
function useTabDrag(
	ids: readonly string[],
	onReorder: (id: string, beforeId: string | null) => void,
	moves: TabMoves | undefined,
) {
	const toast = useToast();
	const press = useRef<Press | null>(null);
	/** The click that ends a drag is not a click on the tab. */
	const swallowClick = useRef(false);
	const [drag, setDrag] = useState<Drag | null>(null);
	/** The drag as the last pointer move left it: a release may come before the next render. */
	const latest = useRef<Drag | null>(null);
	const show = (next: Drag) => {
		latest.current = next;
		setDrag(next);
	};
	const finish = useRef<() => void>(undefined);

	const end = useCallback(() => {
		if (press.current?.timer) clearTimeout(press.current.timer);
		press.current = null;
		latest.current = null;
		finish.current?.();
		finish.current = undefined;
		setDrag(null);
	}, []);

	useEffect(() => end, [end]);

	const dragging = drag !== null;
	useEffect(() => {
		if (!dragging) return;
		const onKey = (event: globalThis.KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			end();
			toast("Drag cancelled", { sub: "Nothing moved" });
		};
		window.addEventListener("keydown", onKey, true);
		window.addEventListener("blur", end);
		return () => {
			window.removeEventListener("keydown", onKey, true);
			window.removeEventListener("blur", end);
		};
	}, [dragging, end, toast]);

	// A dragged tab that goes (its session was removed) takes the drag with it: its button can report nothing any more.
	const gone = drag !== null && !ids.includes(drag.id);
	useEffect(() => {
		if (gone) end();
	}, [gone, end]);

	// A finger that has held a tab drags it: the strip must not scroll under it. The listener is there before the touch
	// starts (a browser decides then whether a scroll can be stopped) and does nothing for a swipe.
	const holdTouch = useCallback((list: HTMLElement | null) => {
		if (!list) return;
		const hold = (event: Event) => {
			if (press.current?.armed) event.preventDefault();
		};
		list.addEventListener("touchmove", hold, { passive: false });
		return () => list.removeEventListener("touchmove", hold);
	}, []);

	const onPointerDown = (id: string, event: PointerEvent<HTMLElement>) => {
		swallowClick.current = false;
		if (event.button !== 0) return;
		const touch = event.pointerType === "touch";
		const next: Press = {
			id,
			pointerId: event.pointerId,
			x: event.clientX,
			y: event.clientY,
			armed: !touch,
		};
		if (touch)
			next.timer = setTimeout(() => {
				next.armed = true;
			}, TOUCH_PRESS_MS);
		press.current = next;
		event.currentTarget.setPointerCapture?.(event.pointerId);
	};

	const onPointerMove = (event: PointerEvent<HTMLElement>) => {
		const held = press.current;
		if (!held || event.pointerId !== held.pointerId) return;
		// A second button gives the drag up.
		if (event.buttons > 1) return end();
		if (!held.drag) {
			const moved = Math.hypot(event.clientX - held.x, event.clientY - held.y);
			if (moved <= DRAG_THRESHOLD) return;
			// A finger that moves before it has rested is scrolling.
			if (!held.armed) {
				end();
				return;
			}
			const strip = event.currentTarget.closest<HTMLElement>(".trm-tabs");
			if (!strip) return;
			held.drag = {
				bar: (strip.closest(".wm-bar") ?? strip).getBoundingClientRect(),
				chips: [...strip.querySelectorAll<HTMLElement>(".trm-tab")].map(
					(chip, i) => {
						const rect = chip.getBoundingClientRect();
						return { id: ids[i] ?? "", left: rect.left, width: rect.width };
					},
				),
				scene: moves?.begin(strip) ?? null,
			};
			if (held.drag.scene) finish.current = moves?.end;
			swallowClick.current = true;
		}
		const { bar, chips, scene } = held.drag;
		const rect = { x: bar.x, y: bar.y, w: bar.width, h: bar.height };
		const pointer = { x: event.clientX, y: event.clientY };
		const drop = decideTabDrop({
			pointer,
			...(scene ?? {
				windows: [{ terminal: "self", bounds: rect, bar: rect }],
				source: "self",
				area: rect,
			}),
			tabCount: chips.length,
		});
		const index = chips.findIndex((chip) => chip.id === held.id);
		const own = chips[index];
		if (!own) return;
		if (drop.kind !== "reorder") {
			// Away from the title bar the strip shows everything as it was.
			const target =
				drop.kind === "dock"
					? scene?.windows.find((w) => w.terminal === drop.target)
					: undefined;
			show({
				id: held.id,
				dx: 0,
				beforeId: null,
				shifts: {},
				off: true,
				release: scene
					? {
							scene,
							drop,
							...(target
								? insertionAt(target.element, pointer.x)
								: { beforeId: null, caret: 0 }),
							from: { x: held.x, y: held.y },
							to: pointer,
						}
					: undefined,
			});
			return;
		}
		const dx = event.clientX - held.x;
		const center = own.left + own.width / 2 + dx;
		const others = chips.filter((chip) => chip.id !== held.id);
		const before = others.filter(
			(chip) => chip.left + chip.width / 2 < center,
		).length;
		const step = own.width + CHIP_GAP;
		const shifts: Record<string, number> = {};
		others.forEach((chip, i) => {
			if (i < index && i >= before) shifts[chip.id] = step;
			if (i >= index && i < before) shifts[chip.id] = -step;
		});
		show({ id: held.id, dx, beforeId: others[before]?.id ?? null, shifts });
	};

	const onPointerUp = (event: PointerEvent<HTMLElement>) => {
		const held = press.current;
		if (!held || event.pointerId !== held.pointerId) return;
		const dropped = latest.current;
		if (held.drag && dropped) {
			if (dropped.release) moves?.drop(dropped.id, dropped.release);
			else if (!dropped.off) onReorder(dropped.id, dropped.beforeId);
		}
		end();
	};

	const styleOf = (id: string): CSSProperties | undefined => {
		if (!drag) return undefined;
		const dx = id === drag.id ? drag.dx : (drag.shifts[id] ?? 0);
		return dx === 0 ? undefined : { transform: `translateX(${dx}px)` };
	};

	return {
		draggedId: drag?.id,
		release: drag?.release,
		styleOf,
		onPointerDown,
		onPointerMove,
		onPointerUp,
		onPointerCancel: end,
		/** True once, for the click that follows a drag. */
		swallows(detail: number) {
			const swallow = swallowClick.current && detail !== 0;
			swallowClick.current = false;
			return swallow;
		},
		cancel: end,
		holdTouch,
	};
}

/** Whether the tabs do not fit, and which side has more of them. */
function useOverflow(currentId: string, count: number) {
	const ref = useRef<HTMLDivElement>(null);
	const [state, setState] = useState({
		over: false,
		left: false,
		right: false,
	});
	const measure = useCallback(() => {
		const list = ref.current;
		if (!list) return;
		const over = list.scrollWidth > list.clientWidth + 1;
		const left = over && list.scrollLeft > 0;
		const right =
			over && list.scrollLeft + list.clientWidth < list.scrollWidth - 1;
		setState((old) =>
			old.over === over && old.left === left && old.right === right
				? old
				: { over, left, right },
		);
	}, []);
	useLayoutEffect(measure);
	useEffect(() => {
		const list = ref.current;
		if (!list || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(list);
		return () => observer.disconnect();
	}, [measure]);
	// The open tab is kept in view; only the strip scrolls, never the page around it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the tabs and the arrows change what is in view
	useEffect(() => {
		const list = ref.current;
		const chip = list?.querySelector(".trm-tab.is-active");
		if (!list || !chip) return;
		const outer = list.getBoundingClientRect();
		const inner = chip.getBoundingClientRect();
		if (inner.left < outer.left) list.scrollLeft -= outer.left - inner.left;
		else if (inner.right > outer.right)
			list.scrollLeft += inner.right - outer.right;
	}, [currentId, count, state.over]);
	const scroll = (side: -1 | 1) => {
		const list = ref.current;
		if (!list) return;
		list.scrollLeft += side * list.clientWidth * 0.8;
		measure();
	};
	return { ref, ...state, measure, scroll };
}

/** A session's name as a text field: Enter saves, Escape or leaving it does not. */
export function RenameField({
	name,
	onDone,
}: {
	name: string;
	/** `next`: the accepted new name; absent when nothing is to change. `keyboard`: the focus goes back to the tab. */
	onDone: (next: string | undefined, keyboard: boolean) => void;
}) {
	const toast = useToast();
	// as it was when the field opened: what runs there may change the title while it is typed in
	const [before] = useState(name);
	const [value, setValue] = useState(before);
	const [refused, setRefused] = useState(false);
	const ref = useRef<HTMLInputElement>(null);
	const done = useRef(false);
	const finish = (next: string | undefined, keyboard: boolean) => {
		if (done.current) return;
		done.current = true;
		onDone(next, keyboard);
	};
	useEffect(() => {
		ref.current?.focus();
		ref.current?.select();
	}, []);
	return (
		<input
			ref={ref}
			className="trm-tab-rename"
			aria-label="Session name"
			aria-invalid={refused}
			value={value}
			onChange={(event) => {
				setValue(event.target.value);
				setRefused(false);
			}}
			// A double click selects a word here; it does not maximize the window.
			onDoubleClick={(event) => event.stopPropagation()}
			onBlur={() => finish(undefined, false)}
			onKeyDown={(event) => {
				event.stopPropagation();
				if (event.key === "Escape") {
					event.preventDefault();
					finish(undefined, true);
					return;
				}
				if (event.key !== "Enter") return;
				event.preventDefault();
				const next = value.trim();
				const problem = next === before ? undefined : nameError(next);
				if (problem) {
					setRefused(true);
					toast(problem, { kind: "error" });
					return;
				}
				finish(next === before ? undefined : next, true);
			}}
		/>
	);
}

function MenuRow({
	label,
	sub,
	kbd,
	danger,
	disabled,
	onSelect,
}: {
	label: string;
	sub?: string;
	kbd?: string;
	danger?: boolean;
	disabled?: boolean;
	onSelect: () => void;
}) {
	return (
		<ContextMenu.Item
			className={clsx("menu-item trm-mi", danger && "is-danger")}
			disabled={disabled}
			onSelect={onSelect}
		>
			<span className="trm-mi-t">
				{label}
				{sub ? <small>{sub}</small> : null}
			</span>
			{kbd ? <span className="menu-r">{kbd}</span> : null}
		</ContextMenu.Item>
	);
}

/**
 * Tabs of this window's sessions, a new-session link and the link to the sessions manager. Tabs are reordered by dragging,
 * renamed in place and have a context menu. Closing and killing ask (the page does). Nothing here ends a session.
 */
export function TabStrip({
	currentId,
	tabs,
	sessions,
	device,
	onOpen,
	onClose,
	onKill,
	onAction,
	onReorder,
	moves,
	windowNumber,
	onNavigate,
	colourOf,
	newHref = "/terminal/new",
	sessionsHref = "/terminal/sessions",
}: {
	currentId: string;
	tabs: readonly string[];
	/** Undefined while the list loads. */
	sessions: readonly TerminalSession[] | undefined;
	device: DeviceInfo;
	onOpen: (id: string) => void;
	onClose: (id: string) => void;
	/** "Kill session…" of the context menu: the page asks first. */
	onKill: (id: string) => void;
	/** The other things the context menu does with a session (`useSessionActions`); without it they are not offered. */
	onAction?: (
		action: "detach" | "forget" | "remove",
		session: TerminalSession,
	) => void;
	onReorder: (id: string, beforeId: string | null) => void;
	/** Absent in the classic view, which has no windows. */
	moves?: TabMoves | undefined;
	/** This window's number, shown at the right of its title bar. */
	windowNumber?: number | undefined;
	/**
	 * In a window's title bar the strip sits outside the window's router: its links go through the page's own `go`. Without
	 * it (the classic view) they are ordinary links of the page.
	 */
	onNavigate?: (href: string) => void;
	/** The colour of a target's tabs, by target id. */
	colourOf?: (target: string) => Color | undefined;
	newHref?: string;
	sessionsHref?: string;
}) {
	const toast = useToast();
	const layer = useLayer();
	const byId = new Map(sessions?.map((s) => [s.id, s]));
	// Once the list is known, tabs of sessions that no longer exist go away; the current one always stays.
	const shown = tabs.filter(
		(id) => id === currentId || !sessions || byId.has(id),
	);
	const titleOf = useSessionTitles(sessions, shown);
	const contextOf = useSessionContext(sessions);
	/** The menu's entries of a tab: the sidebar's and the list's, without what a tab has its own rows for. */
	const entriesOf = (session: TerminalSession | undefined): SessionEntry[] => {
		const context = session && contextOf(session);
		return session && context
			? sessionEntries({
					...context,
					session,
					device,
					place: "tab",
					newWindow: false,
				})
			: [];
	};
	const drag = useTabDrag(shown, onReorder, moves);
	const dragged = drag.draggedId ? byId.get(drag.draggedId) : undefined;
	const release = drag.release;
	const dockedTo =
		release?.drop.kind === "dock" ? release.drop.target : undefined;
	const dockNumber = moves?.targets.find((t) => t.name === dockedTo)?.number;
	const overflow = useOverflow(currentId, shown.length);
	const [renaming, setRenaming] = useState<string>();
	/** Chosen in the menu: the field opens once the menu has given the focus back. */
	const renameNext = useRef<string>(undefined);
	const [focusId, setFocusId] = useState<string>();
	const stop = [focusId, currentId].find((id) => id && shown.includes(id));
	const tabStop = stop ?? shown[0];
	const buttons = useRef(new Map<string, HTMLButtonElement>());
	const refocus = useRef<string>(undefined);
	useEffect(() => {
		if (renaming !== undefined || refocus.current === undefined) return;
		buttons.current.get(refocus.current)?.focus();
		refocus.current = undefined;
	}, [renaming]);
	/** A row of the menu moved the tab out of this window. */
	const movedAway = useRef(false);
	useEffect(() => {
		const pending = afterKeyboardClose;
		if (!pending || shown.includes(pending.gone)) return;
		const button = buttons.current.get(pending.next);
		if (!button) return;
		afterKeyboardClose = undefined;
		// The terminal of the session that opens now leaves the keyboard here (`Workspace`).
		button.dataset.keepsFocus = "";
		button.focus();
	});

	const rename = (id: string, next: string) => {
		trpcClient.terminal.sessions.rename
			.mutate({ id, name: next })
			.catch((error: unknown) =>
				toast(
					error instanceof Error
						? error.message
						: "The session was not renamed.",
					{ kind: "error" },
				),
			);
	};

	const onKeyDown = (id: string, event: KeyboardEvent<HTMLButtonElement>) => {
		const at = shown.indexOf(id);
		const to = {
			ArrowLeft: shown.at(at - 1),
			ArrowRight: shown[(at + 1) % shown.length],
			Home: shown[0],
			End: shown.at(-1),
		}[event.key];
		if (to !== undefined) {
			event.preventDefault();
			buttons.current.get(to)?.focus();
		} else if (event.key === "Delete" || event.key === "Backspace") {
			// Backspace is the Delete key of a Mac keyboard.
			event.preventDefault();
			const next = shown[at - 1] ?? shown[at + 1];
			afterKeyboardClose = next ? { gone: id, next } : undefined;
			onClose(id);
		} else if (event.key === "F2" && byId.has(id)) {
			event.preventDefault();
			setRenaming(id);
		} else if (
			event.key === "ContextMenu" ||
			(event.key === "F10" && event.shiftKey)
		) {
			event.preventDefault();
			const rect = event.currentTarget.getBoundingClientRect();
			event.currentTarget.dispatchEvent(
				new MouseEvent("contextmenu", {
					bubbles: true,
					cancelable: true,
					clientX: rect.left,
					clientY: rect.bottom,
				}),
			);
		}
	};

	return (
		<div ref={drag.holdTouch} className="trm-tabs">
			{overflow.over ? (
				<button
					type="button"
					className="trm-tabs-arrow"
					aria-label="Scroll tabs left"
					disabled={!overflow.left}
					onClick={() => overflow.scroll(-1)}
				>
					<Icon name="chevron-left" size="sm" />
				</button>
			) : null}
			<div
				ref={overflow.ref}
				className={clsx("trm-tabs-s", drag.draggedId && "is-dragging")}
				role="tablist"
				aria-label="Open sessions"
				onScroll={overflow.measure}
			>
				{shown.map((id) => {
					const session = byId.get(id);
					const active = id === currentId;
					const title = session ? titleOf(session) : undefined;
					const name = title?.full ?? id;
					const entries = entriesOf(session);
					const colour = session ? colourOf?.(session.target) : undefined;
					const icon = (
						<span className="trm-tg-i">
							<Icon name={tabIcon(session)} />
							{session?.kept ? (
								<span
									className="trm-kept"
									role="img"
									aria-label="Kept in neod"
									title="Kept in neod: it ends if the connection to the server drops"
								/>
							) : null}
						</span>
					);
					return (
						<ContextMenu.Root key={id} modal={layer.modal}>
							<ContextMenu.Trigger asChild onContextMenu={drag.cancel}>
								<div
									role="presentation"
									data-tab={id}
									className={clsx(
										"trm-tab",
										active && "is-active",
										drag.draggedId === id && "is-drag",
										drag.draggedId === id && release && "is-lifted",
									)}
									{...colourMark(colour)}
									style={{ ...colourMark(colour)?.style, ...drag.styleOf(id) }}
								>
									{renaming === id ? (
										<div className="trm-tab-b">
											{icon}
											<RenameField
												name={title?.name ?? id}
												onDone={(next, keyboard) => {
													if (keyboard) refocus.current = id;
													setRenaming(undefined);
													if (next !== undefined) rename(id, next);
												}}
											/>
										</div>
									) : (
										<button
											ref={(node) => {
												if (node) buttons.current.set(id, node);
												else buttons.current.delete(id);
											}}
											type="button"
											role="tab"
											aria-selected={active}
											tabIndex={id === tabStop ? 0 : -1}
											className="trm-tab-b"
											title={name}
											onFocus={() => {
												setFocusId(id);
												// The question about closing it was cancelled: nothing is left to do.
												if (afterKeyboardClose?.gone === id)
													afterKeyboardClose = undefined;
											}}
											onBlur={(event) => {
												delete event.currentTarget.dataset.keepsFocus;
											}}
											onClick={(event) => {
												if (!drag.swallows(event.detail)) onOpen(id);
											}}
											onDoubleClick={() => {
												if (session) setRenaming(id);
											}}
											onKeyDown={(event) => onKeyDown(id, event)}
											onPointerDown={(event) => drag.onPointerDown(id, event)}
											onPointerMove={drag.onPointerMove}
											onPointerUp={drag.onPointerUp}
											onPointerCancel={drag.onPointerCancel}
											onLostPointerCapture={drag.onPointerCancel}
										>
											{icon}
											<span className="trm-tab-n">{name}</span>
											{session ? (
												<SessionDot session={session} device={device} />
											) : null}
										</button>
									)}
									<Tip text="Close terminal">
										<button
											type="button"
											className="trm-tab-x"
											tabIndex={-1}
											aria-label={`Close ${name}`}
											onClick={() => onClose(id)}
										>
											<Icon name="x" size="xs" />
										</button>
									</Tip>
								</div>
							</ContextMenu.Trigger>
							{/* To the page, not the window's layer: that one covers the content only and would cut a menu of the title bar. */}
							<ContextMenu.Portal>
								<ContextMenu.Content
									className="menu rx trm-tab-menu"
									collisionPadding={8}
									onCloseAutoFocus={(event) => {
										// Where a button takes no focus on a click, the menu would give it back to the terminal
										// of this window, which would then come in front of the window the tab went to.
										if (movedAway.current) {
											movedAway.current = false;
											event.preventDefault();
											return;
										}
										const next = renameNext.current;
										if (next === undefined) return;
										renameNext.current = undefined;
										event.preventDefault();
										setRenaming(next);
									}}
								>
									<MenuRow
										label="Rename…"
										sub="or double-click the tab"
										kbd="F2"
										disabled={!session}
										onSelect={() => {
											renameNext.current = id;
										}}
									/>
									<ContextMenu.Separator className="menu-sep" />
									{moves ? (
										<>
											<MenuRow
												label="Move to new window"
												sub="It reconnects, the session keeps running"
												onSelect={() => {
													movedAway.current = moves.toNewWindow(id, undefined);
												}}
											/>
											<MenuRow
												label="Move to new window on the right"
												onSelect={() => {
													movedAway.current = moves.toNewWindow(id, "right");
												}}
											/>
											{moves.targets.map((target) => (
												<MenuRow
													key={target.name}
													label={`Move to Window ${target.number}`}
													onSelect={() => {
														movedAway.current = moves.toWindow(id, target);
													}}
												/>
											))}
											<ContextMenu.Separator className="menu-sep" />
										</>
									) : null}
									<MenuRow
										label="Close tab"
										sub="The session keeps running"
										onSelect={() => onClose(id)}
									/>
									{entries.map((entry) => {
										const { id: action } = entry;
										if (action === "kill")
											return (
												<MenuRow
													key={action}
													label={entry.label}
													sub={entry.sub}
													danger
													disabled={entry.disabled}
													onSelect={() => onKill(id)}
												/>
											);
										return session &&
											onAction &&
											(action === "detach" ||
												action === "forget" ||
												action === "remove") ? (
											<MenuRow
												key={action}
												label={entry.label}
												danger={entry.danger}
												onSelect={() => onAction(action, session)}
											/>
										) : null;
									})}
								</ContextMenu.Content>
							</ContextMenu.Portal>
						</ContextMenu.Root>
					);
				})}
			</div>
			{overflow.over ? (
				<button
					type="button"
					className="trm-tabs-arrow"
					aria-label="Scroll tabs right"
					disabled={!overflow.right}
					onClick={() => overflow.scroll(1)}
				>
					<Icon name="chevron-right" size="sm" />
				</button>
			) : null}
			<Tip text="New session">
				<StripLink
					href={newHref}
					onNavigate={onNavigate}
					className="btn btn-ghost btn-sm btn-icon trm-plus"
					aria-label="New session"
				>
					<Icon name="plus" />
				</StripLink>
			</Tip>
			<StripLink
				href={sessionsHref}
				onNavigate={onNavigate}
				className="btn btn-sm trm-sess-btn"
			>
				<Icon name="list" size="sm" />
				<span>Sessions</span>
				{sessions ? <span className="count">{sessions.length}</span> : null}
			</StripLink>
			{windowNumber === undefined ? null : (
				<span className="trm-winno">Window {windowNumber}</span>
			)}
			{release && drag.draggedId ? (
				<TabGhost
					release={release}
					name={dragged ? titleOf(dragged).full : drag.draggedId}
					icon={tabIcon(dragged)}
					colour={dragged ? colourOf?.(dragged.target) : undefined}
					dockNumber={dockNumber}
				/>
			) : null}
		</div>
	);
}
