import clsx from "clsx";
import { type DragEvent, useLayoutEffect, useRef } from "react";
import { Icon } from "@/components/icons";
import { breadcrumbsOf } from "../paths";
import "../files.css";

/** What a crumb does with rows dragged over it (they move into that folder). */
export interface CrumbDrag {
	/** The crumb the drag is over right now (for the highlight). */
	over: string | null;
	setOver: (path: string | null) => void;
	canDrop: (path: string, event: DragEvent<HTMLButtonElement>) => boolean;
	onDrop: (path: string, event: DragEvent<HTMLButtonElement>) => void;
}

/** The path bar: the folder shown and the folders above it, each one a button that opens it. */
export function PathCrumbs({
	path,
	root,
	rootLabel,
	label,
	currentPage = false,
	before = [],
	onOpen,
	drag,
}: {
	path: string;
	/** Nothing above this folder is shown; it is named `rootLabel`. */
	root?: string;
	rootLabel?: string;
	/** What a screen reader calls the bar. */
	label: string;
	/** The last crumb is the page that is shown (the browser), not a destination being picked (a folder dialog). */
	currentPage?: boolean;
	/** Crumbs before the path that are no folders of it ("Volumes", the app). */
	before?: readonly { label: string; onClick: () => void }[];
	onOpen: (path: string) => void;
	drag?: CrumbDrag;
}) {
	const crumbs = breadcrumbsOf(path, root, rootLabel);
	const list = useRef<HTMLOListElement>(null);
	// A path longer than its room shows its end, the folder that is shown, not the start. Left alone while a crumb has
	// the focus, which the browser has scrolled into view.
	useLayoutEffect(() => {
		const el = list.current;
		if (el && !el.contains(document.activeElement))
			el.scrollLeft = el.scrollWidth;
	});
	return (
		<nav className="fb-crumbs" aria-label={label}>
			<ol ref={list}>
				{before.map((crumb, index) => (
					<li key={crumb.label}>
						{index > 0 ? <Icon name="chevron-right" size="xs" /> : null}
						<button type="button" onClick={crumb.onClick}>
							{crumb.label}
						</button>
					</li>
				))}
				{crumbs.map((crumb, index) => {
					const last = index === crumbs.length - 1;
					const marks = clsx(
						last && "is-last",
						drag?.over === crumb.path && "is-drop",
					);
					return (
						<li key={crumb.path}>
							{index > 0 || before.length > 0 ? (
								<Icon name="chevron-right" size="xs" />
							) : null}
							<button
								type="button"
								className={currentPage ? marks : marks || undefined}
								aria-current={currentPage && last ? "page" : undefined}
								onClick={() => onOpen(crumb.path)}
								onDragOver={(event) => {
									if (!drag?.canDrop(crumb.path, event)) return;
									event.preventDefault();
									event.stopPropagation();
									drag.setOver(crumb.path);
								}}
								onDragLeave={() => {
									if (drag?.over === crumb.path) drag.setOver(null);
								}}
								onDrop={(event) => {
									if (!drag?.canDrop(crumb.path, event)) return;
									event.preventDefault();
									event.stopPropagation();
									drag.setOver(null);
									drag.onDrop(crumb.path, event);
								}}
							>
								{crumb.name}
							</button>
						</li>
					);
				})}
			</ol>
		</nav>
	);
}
