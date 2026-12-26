import type { MapNode } from "@neo/shared";
import clsx from "clsx";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { formatDate, formatShortDate } from "@/lib/format";
import { Glyph } from "./glyph";
import {
	badges,
	hrefOf,
	KIND_WORDS,
	type MapIndex,
	nameOf,
	OPEN_WORDS,
	stateLine,
} from "./model";

// One item of the map in words: a row of the list, and the small card beside a chosen dot. A name is only ever a text
// node.

/** The name of the project an item is of; empty for the project itself and for what has none. */
export function projectOf(index: MapIndex, node: MapNode): string {
	if (!node.project || node.kind === "project") return "";
	const of =
		index.byId.get(node.project) ?? index.byId.get(`g_${node.project}`);
	return of ? nameOf(of) : "";
}

export function ItemHead({
	node,
	project,
	children,
}: {
	node: MapNode;
	project: string;
	children?: ReactNode;
}) {
	return (
		<span className="mm-row-h">
			<Glyph kind={node.kind} node={node} />
			<span className="mm-row-k">{KIND_WORDS[node.kind]}</span>
			{project ? <bdi>{project}</bdi> : null}
			{badges(node).map((b) => (
				<Badge key={b.text} kind={b.badge}>
					{b.text}
				</Badge>
			))}
			{children}
		</span>
	);
}

function OpenLink({ node }: { node: MapNode }) {
	const href = hrefOf(node);
	return href && node.kind !== "group" ? (
		<a className="btn btn-sm btn-primary" href={href}>
			{OPEN_WORDS[node.kind]}
		</a>
	) : null;
}

/** How many links a row lists before "all" is asked for. */
const LINKS = 8;

export function MapRow({
	node,
	project,
	on,
	links,
	allLinks,
	onPick,
	onLink,
	onAllLinks,
	extra,
}: {
	node: MapNode;
	project: string;
	on: boolean;
	links: { node: MapNode; count: number }[];
	allLinks: boolean;
	onPick: () => void;
	onLink: (node: MapNode) => void;
	onAllLinks: () => void;
	/** More actions beside "open". */
	extra?: ReactNode;
}) {
	const line = stateLine(node);
	return (
		<div className={clsx("mm-row", on && "is-sel")} data-row={node.id}>
			<button
				type="button"
				className="mm-item"
				aria-expanded={on}
				onClick={onPick}
			>
				<ItemHead node={node} project={project}>
					{node.date === undefined ? null : (
						<time dateTime={new Date(node.date).toISOString()}>
							{formatShortDate(node.date)}
						</time>
					)}
				</ItemHead>
				<span
					className={clsx("mm-row-t", node.replaced && "is-struck")}
					dir="auto"
				>
					{nameOf(node)}
				</span>
			</button>
			{on ? (
				<div className="mm-row-acts">
					{line ? <p className="mm-why">{line}</p> : null}
					<div className="mm-row-btns">
						<OpenLink node={node} />
						{extra}
					</div>
					<div className="mm-linked">
						<span>Linked to {links.length}</span>
						<ul>
							{(allLinks ? links : links.slice(0, LINKS)).map((link) => (
								<li key={link.node.id}>
									<button
										type="button"
										data-link={link.node.id}
										onClick={() => onLink(link.node)}
									>
										<Glyph kind={link.node.kind} node={link.node} />
										<span className="truncate" dir="auto">
											{nameOf(link.node)}
										</span>
										<small>
											{KIND_WORDS[link.node.kind]}
											{link.count > 1 ? `, ${link.count} links` : ""}
										</small>
									</button>
								</li>
							))}
						</ul>
						{!allLinks && links.length > LINKS ? (
							<button
								type="button"
								className="btn btn-link"
								onClick={onAllLinks}
							>
								Show all {links.length} links
							</button>
						) : null}
					</div>
				</div>
			) : null}
		</div>
	);
}

export function MapCard({
	index,
	node,
	missed,
	onClose,
	extra,
}: {
	index: MapIndex;
	node: MapNode;
	/** A search is on and this is not one of its results. */
	missed: boolean;
	onClose: () => void;
	extra?: ReactNode;
}) {
	const line = stateLine(node);
	const links = index.near.get(node.id)?.size ?? 0;
	return (
		// biome-ignore lint/a11y/useSemanticElements: a named group of one item, not a set of form fields
		<div role="group" aria-label={`${KIND_WORDS[node.kind]}: ${nameOf(node)}`}>
			<div className="mm-gcard-h">
				<ItemHead node={node} project={projectOf(index, node)} />
				<button
					type="button"
					className="icon-btn"
					aria-label="Close"
					onClick={onClose}
				>
					<Icon name="x" size="sm" />
				</button>
			</div>
			<p className="mm-gcard-t" dir="auto">
				{nameOf(node)}
			</p>
			<p className="t12 dim">
				{node.date === undefined ? "" : `${formatDate(node.date)} · `}linked to{" "}
				{links}
			</p>
			{line ? <p className="mm-why">{line}</p> : null}
			{missed ? (
				<p className="mm-notin">
					Not in your results. Shown because it is linked.
				</p>
			) : null}
			<div className="mm-row-btns">
				<OpenLink node={node} />
				{extra}
			</div>
		</div>
	);
}
