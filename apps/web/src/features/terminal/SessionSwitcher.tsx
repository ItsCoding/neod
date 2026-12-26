import type { DeviceInfo, TerminalSession } from "@neo/shared";
import clsx from "clsx";
import {
	type KeyboardEvent,
	type PointerEvent,
	useEffect,
	useRef,
	useState,
} from "react";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Dialog } from "@/components/ui/dialog";
import { useTargetColours } from "./servers/queries";
import { useSessionTitles } from "./session-info";
import { SessionDot } from "./TabStrip";
import { useTerminalWindow } from "./useTerminalWindow";
import "./start.css";

/** A finger rests on the handle this long before it drags the row. */
const PRESS_MS = 300;
/** A row swiped this far to the left is closed. */
const SWIPE_CLOSE_PX = 80;

/**
 * The phone's open sessions as a bottom sheet, in place of tabs (card 14, 3.9): pick one to open it here, drag its handle to
 * reorder, swipe it left (or press its cross) to close. The other sessions follow, so every session is one tap away.
 */
export function SessionSwitcher({
	open,
	onOpenChange,
	currentId,
	sessions,
	tabs,
	device,
	onOpen,
	onClose,
	onReorder,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	currentId: string;
	/** Undefined while the list loads. */
	sessions: readonly TerminalSession[] | undefined;
	/** The open sessions, in their order. */
	tabs: readonly string[];
	device: DeviceInfo;
	onOpen: (id: string) => void;
	/** Closes a tab; a running session is asked about first. */
	onClose: (id: string) => void;
	onReorder: (id: string, beforeId: string | null) => void;
}) {
	const win = useTerminalWindow();
	const titleOf = useSessionTitles(sessions);
	const colourOf = useTargetColours(open ? sessions : undefined);
	const byId = new Map(sessions?.map((s) => [s.id, s]));
	const opened = tabs.flatMap((id) => byId.get(id) ?? []);
	const others = (sessions ?? []).filter((s) => !tabs.includes(s.id));

	const pick = (id: string) => {
		onOpen(id);
		onOpenChange(false);
	};
	const close = (session: TerminalSession) => {
		// the question stands alone, not over the sheet; a tab that only goes away leaves the sheet open
		if (session.state === "running" || session.id === currentId)
			onOpenChange(false);
		onClose(session.id);
	};
	/** `to`: the place the tab `id` gets among the open ones. */
	const move = (id: string, to: number) => {
		const rest = opened.filter((s) => s.id !== id);
		if (to < 0 || to > rest.length) return;
		onReorder(id, rest[to]?.id ?? null);
	};

	const what = (session: TerminalSession) =>
		titleOf(session).subtitle ?? session.paneCommand ?? session.cwd;

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title="Sessions"
			subtitle="They keep running when you leave them"
			icon="terminal"
		>
			<ul className="trm-switch" aria-label="Open sessions">
				{opened.map((session, at) => (
					<OpenRow
						key={session.id}
						session={session}
						name={titleOf(session).name}
						sub={what(session)}
						colour={colourOf(session.target)}
						current={session.id === currentId}
						device={device}
						onOpen={() => pick(session.id)}
						onClose={() => close(session)}
						onMove={(by) => move(session.id, at + by)}
						onDrop={(to) => move(session.id, to)}
					/>
				))}
			</ul>
			{others.length > 0 ? (
				<>
					<h3 className="trm-switch-h">Other sessions</h3>
					<ul className="trm-switch" aria-label="Other sessions">
						{others.map((session) => (
							<li key={session.id}>
								<button
									type="button"
									className="trm-switch-i"
									onClick={() => pick(session.id)}
									{...colourMark(colourOf(session.target))}
								>
									<SessionDot session={session} device={device} />
									<span className="trm-switch-n">
										<b>{titleOf(session).name}</b>
										<small>{what(session)}</small>
									</span>
								</button>
							</li>
						))}
					</ul>
				</>
			) : null}
			<div className="trm-switch-f">
				<NavLink href={win.href("/terminal/new")} className="btn btn-sm">
					<Icon name="plus" size="sm" />
					<span>New session</span>
				</NavLink>
				<NavLink href={win.href("/terminal/sessions")} className="btn btn-sm">
					<Icon name="home" size="sm" />
					<span>Start screen</span>
				</NavLink>
			</div>
		</Dialog>
	);
}

type Gesture = {
	kind: "drag" | "swipe";
	pointerId: number;
	x: number;
	y: number;
	/** A drag is armed by holding the handle still. */
	armed: boolean;
	timer?: ReturnType<typeof setTimeout> | undefined;
};

function OpenRow({
	session,
	name,
	sub,
	colour,
	current,
	device,
	onOpen,
	onClose,
	onMove,
	onDrop,
}: {
	session: TerminalSession;
	name: string;
	sub: string | null;
	colour: Parameters<typeof colourMark>[0];
	current: boolean;
	device: DeviceInfo;
	onOpen: () => void;
	onClose: () => void;
	/** One place up (-1) or down (1). */
	onMove: (by: -1 | 1) => void;
	/** Let go after a drag: the place among the others. */
	onDrop: (to: number) => void;
}) {
	const row = useRef<HTMLLIElement>(null);
	const gesture = useRef<Gesture | null>(null);
	/** The click that ends a swipe is not a tap on the row. */
	const swallow = useRef(false);
	const [offset, setOffset] = useState({ x: 0, y: 0 });
	const [dragging, setDragging] = useState(false);

	const end = () => {
		clearTimeout(gesture.current?.timer);
		gesture.current = null;
		setOffset({ x: 0, y: 0 });
		setDragging(false);
	};
	useEffect(() => () => clearTimeout(gesture.current?.timer), []);

	const start = (kind: Gesture["kind"], event: PointerEvent<HTMLElement>) => {
		end();
		swallow.current = false;
		const next: Gesture = {
			kind,
			pointerId: event.pointerId,
			x: event.clientX,
			y: event.clientY,
			armed: kind === "swipe",
		};
		gesture.current = next;
		if (kind !== "drag") return;
		event.currentTarget.setPointerCapture?.(event.pointerId);
		next.timer = setTimeout(() => {
			next.armed = true;
			setDragging(true);
		}, PRESS_MS);
	};

	const moveTo = (event: PointerEvent<HTMLElement>) => {
		const held = gesture.current;
		if (!held || event.pointerId !== held.pointerId) return;
		const dx = event.clientX - held.x;
		const dy = event.clientY - held.y;
		if (held.kind === "drag") {
			if (held.armed) setOffset({ x: 0, y: dy });
			// a finger that moves before it has rested means something else
			else if (Math.hypot(dx, dy) > 8) end();
			return;
		}
		if (dx < -8 && Math.abs(dx) > Math.abs(dy)) {
			swallow.current = true;
			setOffset({ x: dx, y: 0 });
		} else setOffset({ x: 0, y: 0 });
	};

	const up = (event: PointerEvent<HTMLElement>) => {
		const held = gesture.current;
		if (!held || event.pointerId !== held.pointerId) return;
		const dx = event.clientX - held.x;
		const dy = event.clientY - held.y;
		end();
		if (held.kind === "swipe") {
			if (dx <= -SWIPE_CLOSE_PX && Math.abs(dx) > Math.abs(dy) * 2) onClose();
			return;
		}
		const own = row.current;
		if (!held.armed || !own?.parentElement) return;
		// the place is the number of the other rows whose middle is above where this one's middle now is
		const mine = own.getBoundingClientRect();
		const middle = mine.top + mine.height / 2 + dy;
		const to = [...own.parentElement.children].filter((child) => {
			if (child === own) return false;
			const rect = child.getBoundingClientRect();
			return rect.top + rect.height / 2 < middle;
		}).length;
		onDrop(to);
	};

	const onHandleKey = (event: KeyboardEvent) => {
		const by =
			event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : undefined;
		if (by === undefined) return;
		event.preventDefault();
		onMove(by);
	};

	return (
		<li
			ref={row}
			className={clsx("trm-switch-r", dragging && "is-drag")}
			style={
				offset.x || offset.y
					? { transform: `translate(${offset.x}px, ${offset.y}px)` }
					: undefined
			}
		>
			<button
				type="button"
				className="trm-switch-g"
				aria-label={`Move ${name}: hold and drag, or use the arrow keys`}
				onPointerDown={(event) => start("drag", event)}
				onPointerMove={moveTo}
				onPointerUp={up}
				onPointerCancel={end}
				onKeyDown={onHandleKey}
				onContextMenu={(event) => event.preventDefault()}
			>
				<Icon name="grip" size="sm" />
			</button>
			<button
				type="button"
				className="trm-switch-i"
				aria-current={current ? "true" : undefined}
				onPointerDown={(event) => start("swipe", event)}
				onPointerMove={moveTo}
				onPointerUp={up}
				onPointerCancel={end}
				onClick={() => {
					if (!swallow.current) onOpen();
					swallow.current = false;
				}}
				{...colourMark(colour)}
			>
				<SessionDot session={session} device={device} />
				<span className="trm-switch-n">
					<b>{name}</b>
					<small>{sub}</small>
				</span>
			</button>
			<button
				type="button"
				className="trm-switch-x"
				aria-label={`Close ${name}`}
				onClick={onClose}
			>
				<Icon name="x" size="sm" />
			</button>
		</li>
	);
}
