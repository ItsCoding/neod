import type { AppRef } from "@neo/shared";
import clsx from "clsx";
import {
	type CSSProperties,
	Fragment,
	useCallback,
	useId,
	useMemo,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { AppIcon } from "@/features/desktop/AppIcon";
import type { RegistryEntry } from "@/features/desktop/app-registry";
import { AppActionSheet } from "./AppActionSheet";
import type { AppId } from "./app-host";
import { useAppPress } from "./long-press";
import type { PhoneDockSlot } from "./phone-dock-model";
import { refOfPhoneApp } from "./phone-launch";
import { usePinning } from "./use-pinning";

export type PhoneDockProps = {
	slots: PhoneDockSlot[];
	/** How many app slots the dock has beside All apps (the buttons shrink to fit). */
	slotCount: number;
	entries: readonly RegistryEntry[];
	/** The app in front, for the marker. */
	front: AppId | null;
	/** The app library is on screen (All apps is the marked button). */
	libraryOpen: boolean;
	/** How many items need attention in an app, by its ref (`builtin:home`): a small count on its icon. */
	badges?: Readonly<Record<string, number>> | undefined;
	editing: boolean;
	onEditingChange(on: boolean): void;
	onOpen(ref: AppRef): void;
	onLibrary(): void;
	pins: AppRef[];
	onPinsChange(pins: AppRef[]): void;
	/** Why the dock is out of the way: a sheet is open (it slides down), or the app in front is immersive (it is gone). */
	away?: "sheet" | "immersive" | null | undefined;
};

/**
 * The phone's dock (native UI spec 7.7): pinned apps first, then the most recent apps, then All apps. A tap opens an app
 * (the front one pops to its root); a long press or a right click offers Open, Pin to Dock and Edit Dock; in Edit Dock a tap
 * pins or unpins.
 */
export function PhoneDock({
	slots,
	slotCount,
	entries,
	front,
	libraryOpen,
	badges,
	editing,
	onEditingChange,
	onOpen,
	onLibrary,
	pins,
	onPinsChange,
	away,
}: PhoneDockProps) {
	const byRef = useMemo(
		() => new Map(entries.map((entry) => [entry.ref, entry])),
		[entries],
	);
	const toggle = usePinning({ pins, slotCount, onPinsChange });
	const [sheet, setSheet] = useState<AppRef | null>(null);
	const press = useAppPress(
		useCallback(
			(ref: AppRef) => {
				if (!editing) setSheet(ref);
			},
			[editing],
		),
	);
	const noteBase = useId();
	const frontRef = front ? refOfPhoneApp(front) : null;
	const target = sheet ? byRef.get(sheet) : undefined;

	return (
		<>
			<nav
				className={clsx("nx-dock", editing && "editing")}
				aria-label="Dock"
				data-dense={slotCount >= 8}
				data-away={away ?? undefined}
				inert={away ? true : undefined}
				style={{ "--nx-slots": slotCount + 1 } as CSSProperties}
			>
				{editing ? (
					<p className="nx-dock-hint">
						Tap an app to pin or unpin it. Pinned apps keep their place; the
						other slots follow your recent apps.
					</p>
				) : null}
				{slots.map((slot) => {
					const entry = byRef.get(slot.ref);
					if (!entry) return null;
					const here = !editing && !libraryOpen && frontRef === slot.ref;
					const badge = badges?.[slot.ref] ?? 0;
					const counted = badge > 0 && !editing;
					const noteId = `${noteBase}-${slot.ref}`;
					return (
						<Fragment key={slot.ref}>
							<button
								type="button"
								className="nx-dock-i"
								data-pinned={slot.pinned}
								aria-pressed={editing ? slot.pinned : undefined}
								aria-current={here ? "page" : undefined}
								aria-describedby={counted ? noteId : undefined}
								{...press(slot.ref)}
								onClick={() => (editing ? toggle(slot.ref) : onOpen(slot.ref))}
							>
								<span className="nx-dock-ic" aria-hidden="true">
									<AppIcon name={entry.icon} url={entry.iconUrl} />
									{editing ? (
										<span className={clsx("nx-dock-pin", slot.pinned && "on")}>
											<Icon name={slot.pinned ? "pin" : "plus"} />
										</span>
									) : null}
									{/* the count is drawn by CSS from `data-count`, so the button's text stays its label */}
									{counted ? (
										<span
											className="nx-dock-badge"
											data-count={badge > 99 ? "99+" : String(badge)}
										/>
									) : null}
								</span>
								<span className="nx-dock-t">{entry.title}</span>
							</button>
							{counted ? (
								// Said as the button's description, not part of its name: "Docker" stays "Docker".
								<span id={noteId} className="sr-only">
									{badge === 1 ? "1 item needs" : `${badge} items need`}{" "}
									attention
								</span>
							) : null}
						</Fragment>
					);
				})}
				{editing ? (
					<button
						type="button"
						className="nx-dock-i done"
						onClick={() => onEditingChange(false)}
					>
						<span className="nx-dock-ic" aria-hidden="true">
							<Icon name="check" />
						</span>
						<span className="nx-dock-t">Done</span>
					</button>
				) : (
					<button
						type="button"
						className="nx-dock-i"
						aria-current={libraryOpen ? "page" : undefined}
						onClick={onLibrary}
					>
						<span className="nx-dock-ic" aria-hidden="true">
							<Icon name="grid" />
						</span>
						<span className="nx-dock-t">All apps</span>
					</button>
				)}
			</nav>
			<AppActionSheet
				target={
					sheet && target
						? { title: target.title, pinned: pins.includes(sheet) }
						: null
				}
				onClose={() => setSheet(null)}
				onOpen={() => sheet && onOpen(sheet)}
				onTogglePin={() => sheet && toggle(sheet)}
				onEditDock={() => onEditingChange(true)}
			/>
		</>
	);
}
