import type { DesktopPrefs } from "@neo/shared";
import { type PointerEvent, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import type { MenuItem } from "@/components/ui/menu";
import { useStacks } from "@/features/docker/useStacks";
import type { DrawerActions } from "./AppDrawer";
import { AppIcon } from "./AppIcon";
import { iconRouteOf, type RegistryEntry } from "./app-registry";
import { DesktopMenu } from "./DesktopMenu";
import { hasTab } from "./launch-entry";
import { moveOnDesktop, removeFromDesktop } from "./placement";

/** Cell size of the icon grid (px) and the gap to the edge of the window layer. */
export const CELL_W = 96;
export const CELL_H = 92;
const PAD = 14;

/** How many icon rows fit in a window layer of this height. */
export const rowsFor = (height: number): number =>
	Math.max(1, Math.floor((height - PAD) / CELL_H));

/** A moon on an app whose stack sleeps. Rendered for stack routes only, so a host without Docker is asked nothing. */
function StackMoon({ id, stack }: { id: string; stack: string }) {
	const asleep = useStacks().stacks.some(
		(s) => s.name === stack && s.sleep?.state === "asleep",
	);
	return asleep ? (
		<span id={id} role="img" aria-label="Asleep">
			<Icon name="moon" size="sm" />
		</span>
	) : null;
}

/**
 * Icons on the desktop (spec 9.4): apps the owner put there with "Add to desktop", placed on a grid
 * (`placement.desktop`). They sit on the wallpaper, below every window. Double-click or Enter opens one, a drag moves it
 * to another cell, its menu removes it.
 */
export function DesktopIcons({
	entries,
	prefs,
	onPrefs,
	rows,
	actions,
}: {
	entries: RegistryEntry[];
	prefs: DesktopPrefs;
	onPrefs: (next: DesktopPrefs) => void;
	rows: number;
	actions: DrawerActions;
}) {
	const byRef = new Map(entries.map((e) => [e.ref, e]));
	const [menuFor, setMenuFor] = useState<string | null>(null);
	const [drag, setDrag] = useState<{
		ref: string;
		x: number;
		y: number;
	} | null>(null);
	const start = useRef<{
		ref: string;
		px: number;
		py: number;
		col: number;
		row: number;
		moved: boolean;
	} | null>(null);

	const menu = (entry: RegistryEntry): MenuItem[] => [
		{
			label: "Open",
			icon: "arrow-right",
			onSelect: () => actions.launch(entry),
		},
		...(hasTab(entry)
			? ([
					{
						label: "Open in new tab",
						icon: "external-link",
						onSelect: () => actions.openInTab(entry),
					},
				] as MenuItem[])
			: []),
		...(actions.refreshIcon && iconRouteOf(entry)
			? ([
					{
						label: "Refresh icon",
						icon: "refresh",
						onSelect: () => actions.refreshIcon?.(entry),
					},
				] as MenuItem[])
			: []),
		{ divider: true },
		{
			label: "Remove from desktop",
			icon: "x",
			onSelect: () => onPrefs(removeFromDesktop(prefs, entry.ref)),
		},
		entry.custom
			? {
					label: "Edit…",
					icon: "edit",
					onSelect: () => actions.edit(entry),
				}
			: {
					label: "Rename or change icon…",
					icon: "edit",
					onSelect: () => actions.customize(entry),
				},
	];

	const onDown = (
		event: PointerEvent<HTMLButtonElement>,
		ref: string,
		col: number,
		row: number,
	) => {
		if (event.button !== 0) return;
		start.current = {
			ref,
			px: event.clientX,
			py: event.clientY,
			col,
			row,
			moved: false,
		};
		event.currentTarget.setPointerCapture?.(event.pointerId);
	};
	const onMove = (event: PointerEvent<HTMLButtonElement>) => {
		const s = start.current;
		if (!s) return;
		const dx = event.clientX - s.px;
		const dy = event.clientY - s.py;
		if (!s.moved && Math.hypot(dx, dy) < 4) return;
		s.moved = true;
		setDrag({ ref: s.ref, x: dx, y: dy });
	};
	const onUp = (event: PointerEvent<HTMLButtonElement>) => {
		const s = start.current;
		start.current = null;
		setDrag(null);
		if (!s?.moved) return;
		const dx = event.clientX - s.px;
		const dy = event.clientY - s.py;
		const col = Math.max(0, Math.round(s.col + dx / CELL_W));
		const row = Math.max(
			0,
			Math.min(rows - 1, Math.round(s.row + dy / CELL_H)),
		);
		onPrefs(moveOnDesktop(prefs, s.ref as never, col, row, rows));
	};

	return (
		<div className="wm-icons" data-testid="desktop-icons">
			{prefs.placement.desktop.map(({ ref, col, row }) => {
				const entry = byRef.get(ref);
				if (!entry || entry.hidden) return null;
				const dragging = drag?.ref === ref;
				const stack =
					entry.service?.owner.kind === "stack"
						? entry.service.owner.name
						: undefined;
				return (
					<div
						key={ref}
						className="wm-dicon-slot"
						style={{
							left: PAD + col * CELL_W + (dragging ? (drag?.x ?? 0) : 0),
							top: PAD + row * CELL_H + (dragging ? (drag?.y ?? 0) : 0),
						}}
					>
						<button
							type="button"
							className="wm-dicon"
							data-dragging={dragging || undefined}
							aria-label={`${entry.title}, on the desktop`}
							aria-describedby={stack ? `dk-asleep-${ref}` : undefined}
							title="Double-click or press Enter to open"
							onDoubleClick={() => actions.launch(entry)}
							onKeyDown={(event) => {
								if (event.key === "Enter") actions.launch(entry);
								else if (event.key === "ContextMenu") setMenuFor(entry.ref);
							}}
							onContextMenu={(event) => {
								event.preventDefault();
								setMenuFor(entry.ref);
							}}
							onPointerDown={(event) => onDown(event, ref, col, row)}
							onPointerMove={onMove}
							onPointerUp={onUp}
							onPointerCancel={() => {
								start.current = null;
								setDrag(null);
							}}
						>
							<span className={`dk-t dk-tone-${entry.tone}`}>
								<AppIcon name={entry.icon} url={entry.iconUrl} />
							</span>
							<span className="wm-dicon-t">{entry.title}</span>
							{stack ? (
								<StackMoon id={`dk-asleep-${ref}`} stack={stack} />
							) : null}
						</button>
						{menuFor === entry.ref ? (
							<DesktopMenu
								open
								onOpenChange={(open) => !open && setMenuFor(null)}
								side="right"
								label={`${entry.title} menu`}
								items={menu(entry)}
								trigger={<span className="dw-anchor" aria-hidden="true" />}
							/>
						) : null}
					</div>
				);
			})}
		</div>
	);
}
