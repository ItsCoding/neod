import type { AppRef, DesktopPrefs } from "@neo/shared";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { Icon } from "@/components/icons";
import { AppIcon } from "@/features/desktop/AppIcon";
import type { RegistryEntry } from "@/features/desktop/app-registry";
import { buildDrawerView } from "@/features/desktop/drawer-model";
import { type LauncherItem, searchItems } from "@/features/desktop/Launcher";
import { AppActionSheet } from "./AppActionSheet";
import { useAppPress } from "./long-press";
import { usePinning } from "./use-pinning";

export type AppLibraryProps = {
	entries: readonly RegistryEntry[];
	prefs: DesktopPrefs;
	/** The pages of the launcher (an app's actions: "New machine"): found by the search, not listed. */
	pages: readonly LauncherItem[];
	pins: AppRef[];
	/** The dock's slot count, for the pin limit. */
	slotCount: number;
	onOpen(ref: AppRef): void;
	onEditDock(): void;
	onPinsChange(pins: AppRef[]): void;
	/** Under the groups: the account's own rows (Log out). */
	footer?: ReactNode;
};

/**
 * The app library behind All apps (native UI spec 6, 7.7): the apps in the groups of the drawer, a search over the apps and
 * the pages of the launcher, and Edit Dock. Long-press or right-click an app for Open, Pin to Dock and Edit Dock.
 */
export function AppLibrary({
	entries,
	prefs,
	pages,
	pins,
	slotCount,
	onOpen,
	onEditDock,
	onPinsChange,
	footer,
}: AppLibraryProps) {
	const [query, setQuery] = useState("");
	const [sheet, setSheet] = useState<AppRef | null>(null);
	const toggle = usePinning({ pins, slotCount, onPinsChange });
	const press = useAppPress(useCallback((ref: AppRef) => setSheet(ref), []));
	const view = useMemo(
		() => buildDrawerView(entries, prefs, query),
		[entries, prefs, query],
	);
	const pageHits = useMemo(
		() => (query.trim() ? searchItems([...pages], query).slice(0, 8) : []),
		[pages, query],
	);
	const byRef = useMemo(
		() => new Map(entries.map((entry) => [entry.ref, entry])),
		[entries],
	);
	const target = sheet ? byRef.get(sheet) : undefined;

	const item = (entry: RegistryEntry) => (
		<button
			key={entry.ref}
			type="button"
			className="nx-lib-i"
			data-pinned={pins.includes(entry.ref)}
			{...press(entry.ref)}
			onClick={() => onOpen(entry.ref)}
		>
			<span
				className={`dk-t dk-tone-${entry.tone} nx-lib-t`}
				aria-hidden="true"
			>
				<AppIcon name={entry.icon} url={entry.iconUrl} />
				{pins.includes(entry.ref) ? (
					<span className="nx-lib-pin">
						<Icon name="pin" />
					</span>
				) : null}
			</span>
			<span className="nx-lib-n">{entry.title}</span>
		</button>
	);
	const group = (title: string, list: readonly RegistryEntry[], id: string) =>
		list.length === 0 ? null : (
			<section key={id} className="nx-lib-g" aria-label={title}>
				<h3>{title}</h3>
				<div className="nx-lib-grid">{list.map(item)}</div>
			</section>
		);

	return (
		<div className="nx-lib">
			<div className="nx-lib-top">
				<label className="nx-lib-search">
					<Icon name="search" />
					<input
						type="search"
						placeholder="Search apps"
						aria-label="Search apps"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
					/>
				</label>
				<button type="button" className="nx-lib-edit" onClick={onEditDock}>
					Edit Dock
				</button>
			</div>
			{view.searching
				? group("Apps", view.results, "results")
				: [
						...view.folders.map((folder) =>
							group(folder.title, folder.entries, `folder:${folder.id}`),
						),
						...view.sections.map((section) =>
							group(section.title, section.entries, section.group),
						),
					]}
			{pageHits.length > 0 ? (
				<section className="nx-lib-g" aria-label="Pages">
					<h3>Pages</h3>
					<div className="nx-lib-pages">
						{pageHits.map((hit) => (
							<button
								key={hit.id}
								type="button"
								className="nx-lib-p"
								onClick={() => hit.run()}
							>
								<Icon name={hit.icon} />
								<span>{hit.label}</span>
								{hit.sub ? <em>{hit.sub}</em> : null}
							</button>
						))}
					</div>
				</section>
			) : null}
			{footer}
			<AppActionSheet
				target={
					sheet && target
						? { title: target.title, pinned: pins.includes(sheet) }
						: null
				}
				onClose={() => setSheet(null)}
				onOpen={() => sheet && onOpen(sheet)}
				onTogglePin={() => sheet && toggle(sheet)}
				onEditDock={onEditDock}
			/>
		</div>
	);
}
