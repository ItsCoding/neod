import * as D from "@radix-ui/react-dialog";
import { Fragment, type KeyboardEvent, useId, useMemo, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Kbd } from "@/components/ui/badge";
import { fuzzy } from "@/lib/fuzzy";
import { AppIcon } from "./AppIcon";

/** Spotlight-style launcher (Cmd/Ctrl+K, "/"): apps, open windows and actions. The App Drawer (M9) is a second view over the same registry. */

export type LauncherItem = {
	id: string;
	group:
		| "Apps"
		| "Settings"
		| "Services"
		| "Links"
		| "My apps"
		| "Windows"
		| "Actions";
	label: string;
	icon: IconName;
	/** The app's own icon (a same-origin picture); `icon` is drawn while it is missing or does not load. */
	iconUrl?: string | undefined;
	sub?: string;
	/** Extra search terms. */
	kw?: string;
	tone?: string;
	run: () => void;
};

type Hit = LauncherItem & { score: number; idx: number[] };

const GROUPS = [
	"Apps",
	"Settings",
	"Services",
	"Links",
	"My apps",
	"Windows",
	"Actions",
] as const;

export function searchItems(items: LauncherItem[], query: string): Hit[] {
	const q = query.trim();
	// The pages of Settings are found by name; listed without a query they would bury the apps.
	if (!q)
		return items
			.filter((item) => item.group !== "Settings")
			.map((item) => ({ ...item, score: 0, idx: [] }));
	const hits: Hit[] = [];
	for (const item of items) {
		const byLabel = fuzzy(q, item.label);
		const byKeyword = byLabel ? null : fuzzy(q, item.kw ?? "");
		if (byLabel) {
			hits.push({ ...item, score: byLabel.score + 10, idx: byLabel.idx });
		} else if (byKeyword) {
			hits.push({ ...item, score: byKeyword.score, idx: [] });
		}
	}
	return hits.sort((a, b) => b.score - a.score).slice(0, 24);
}

function Highlighted({ text, idx }: { text: string; idx: number[] }) {
	if (idx.length === 0) return text;
	const marked = new Set(idx);
	return [...text].map((char, i) =>
		marked.has(i) ? (
			// biome-ignore lint/suspicious/noArrayIndexKey: characters of a fixed string
			<mark key={i}>{char}</mark>
		) : (
			// biome-ignore lint/suspicious/noArrayIndexKey: characters of a fixed string
			<Fragment key={i}>{char}</Fragment>
		),
	);
}

function Body({ items, close }: { items: LauncherItem[]; close: () => void }) {
	const listId = useId();
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const sections = useMemo(() => {
		const hits = searchItems(items, query);
		return GROUPS.map((group) => ({
			group,
			hits: hits.filter((hit) => hit.group === group),
		})).filter((section) => section.hits.length > 0);
	}, [items, query]);
	const shown = sections.flatMap((section) => section.hits);
	const current = Math.min(active, Math.max(0, shown.length - 1));

	const run = (hit: Hit | undefined) => {
		if (!hit) return;
		close();
		hit.run();
	};
	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		const count = Math.max(1, shown.length);
		if (event.key === "ArrowDown") {
			event.preventDefault();
			setActive((current + 1) % count);
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			setActive((current - 1 + count) % count);
		} else if (event.key === "Enter") {
			event.preventDefault();
			run(shown[current]);
		}
	};

	let position = -1;
	return (
		<>
			<div className="pal-in">
				<Icon name="search" size="lg" />
				<input
					type="text"
					role="combobox"
					aria-label="Search apps and windows"
					aria-expanded
					aria-controls={listId}
					aria-activedescendant={
						shown.length ? `${listId}-${current}` : undefined
					}
					placeholder="Search apps, windows and actions…"
					autoComplete="off"
					spellCheck={false}
					value={query}
					onChange={(event) => {
						setQuery(event.target.value);
						setActive(0);
					}}
					onKeyDown={onKeyDown}
				/>
				<span className="kbd">esc</span>
			</div>
			<div
				className="pal-list scroll-thin"
				role="listbox"
				id={listId}
				aria-label="Results"
			>
				{sections.length === 0 ? (
					<div className="pal-empty">No results for “{query.trim()}”</div>
				) : (
					sections.map((section) => (
						<Fragment key={section.group}>
							<div className="pal-g" role="presentation">
								{section.group}
							</div>
							{section.hits.map((hit) => {
								position += 1;
								const index = position;
								return (
									<button
										key={hit.id}
										type="button"
										id={`${listId}-${index}`}
										role="option"
										tabIndex={-1}
										aria-selected={index === current}
										className={
											index === current ? "pal-item is-active" : "pal-item"
										}
										onMouseMove={() => setActive(index)}
										onClick={() => run(hit)}
									>
										<span
											className={
												hit.tone ? `tile dk-t dk-tone-${hit.tone}` : "tile"
											}
										>
											<AppIcon name={hit.icon} url={hit.iconUrl} />
										</span>
										<span className="t">
											<Highlighted text={hit.label} idx={hit.idx} />
										</span>
										{hit.sub ? <span className="s">{hit.sub}</span> : null}
									</button>
								);
							})}
						</Fragment>
					))
				)}
			</div>
			<div className="pal-foot">
				<span>
					<Kbd keys={["↑", "↓"]} /> navigate
				</span>
				<span>
					<Kbd keys={["↵"]} /> open
				</span>
				<span>
					<Kbd keys={["esc"]} /> close
				</span>
			</div>
		</>
	);
}

export function Launcher({
	open,
	onOpenChange,
	items,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	items: LauncherItem[];
}) {
	return (
		<D.Root open={open} onOpenChange={onOpenChange}>
			<D.Portal>
				<D.Overlay className="dlg-scrim wm-spot-scrim">
					<D.Content
						className="dlg pal wm-spot"
						data-size="md"
						aria-describedby={undefined}
					>
						<D.Title className="sr-only">Launcher</D.Title>
						<div className="dlg-b flush flex min-h-0 flex-col overflow-hidden">
							<Body items={items} close={() => onOpenChange(false)} />
						</div>
					</D.Content>
				</D.Overlay>
			</D.Portal>
		</D.Root>
	);
}
