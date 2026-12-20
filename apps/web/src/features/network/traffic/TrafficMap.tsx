import type { FlowQueryResult } from "@neo/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import type { Filters } from "./filters";
import { fmtBytes } from "./format";
import { OWNER_ICON, ownerKindOf } from "./owners";
import {
	filterFor,
	layoutSankey,
	ownerBars,
	pathOf,
	type SkLayout,
	type SkLink,
	type SkNode,
} from "./sankey";

const OWNER_KIND_TEXT = {
	stack: "stack",
	container: "container",
	vm: "Machine",
	unit: "host",
	host: "host",
} as const;

const trunc = (s: string, n: number) =>
	s.length > n ? `${s.slice(0, n - 1)}…` : s;

/** The width of an element, kept current. jsdom has no layout: `fallback` is used there. */
function useWidth(
	ref: React.RefObject<HTMLElement | null>,
	fallback: number,
): number {
	const [w, setW] = useState(fallback);
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const measure = () => {
			const width = el.clientWidth;
			if (width > 0) setW(width);
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [ref]);
	return w;
}

type Tip = {
	x: number;
	y: number;
	title: string;
	rows: [string, string][];
	hint?: string;
};

function nodeLabel(layout: SkLayout, id: string) {
	return layout.nodes.find((n) => n.id === id)?.label ?? id;
}

function tipOfLink(
	layout: SkLayout,
	l: SkLink,
	bytesOff: boolean,
): Omit<Tip, "x" | "y"> {
	return {
		title: `${nodeLabel(layout, l.source)} → ${nodeLabel(layout, l.target)}`,
		rows: [
			[l.dir === "in" ? "In: they contact us" : "Out: we contact them", ""],
			...(bytesOff
				? []
				: ([["Bytes", fmtBytes(l.bytes)]] as [string, string][])),
		],
	};
}

function tipOfNode(n: SkNode, bytesOff: boolean): Omit<Tip, "x" | "y"> {
	return {
		title: n.label,
		rows: bytesOff ? [] : [["Bytes", fmtBytes(n.bytes)]],
		hint:
			n.column === "owner"
				? "Click to filter by this owner"
				: n.column === "group"
					? "Click to filter by this group"
					: "Click to filter by who came in",
	};
}

/** The sankey: inbound sources, owners, outbound groups. Hover lights a path; a click on a node filters the page. */
function Sankey({
	diagram,
	filters,
	onFilter,
	bytesOff,
}: {
	diagram: FlowQueryResult["diagram"];
	filters: Filters;
	onFilter: (patch: Partial<Filters>) => void;
	bytesOff: boolean;
}) {
	const box = useRef<HTMLDivElement>(null);
	const width = Math.max(520, useWidth(box, 760) - 28);
	const layout = useMemo(
		() => layoutSankey(diagram, width, width < 760),
		[diagram, width],
	);
	const [lit, setLit] = useState<ReturnType<typeof pathOf> | null>(null);
	const [tip, setTip] = useState<Tip | null>(null);
	const small = width < 760;
	const sub = (n: SkNode) => (bytesOff ? "" : fmtBytes(n.bytes));

	const light = (
		hit: { node: string } | { link: number },
		content: Omit<Tip, "x" | "y">,
		at: { x: number; y: number },
	) => {
		setLit(pathOf(layout, hit));
		setTip({ ...content, ...at });
	};
	const unlight = () => {
		setLit(null);
		setTip(null);
	};
	const place = (e: React.MouseEvent) => {
		const r = box.current?.getBoundingClientRect();
		return r
			? { x: e.clientX - r.left + 16, y: e.clientY - r.top + 14 }
			: { x: 0, y: 0 };
	};
	const nodeAt = (n: SkNode) => ({ x: n.x + n.w + 12, y: n.y });

	const tipStyle = tip
		? { left: Math.min(tip.x, Math.max(0, width - 200)), top: tip.y }
		: undefined;

	return (
		<div className="nf-diag-b" ref={box}>
			{/* biome-ignore lint/a11y/useSemanticElements: an svg is not a fieldset; the nodes inside are the buttons */}
			<svg
				className={lit ? "hl" : undefined}
				viewBox={`0 0 ${layout.width} ${layout.height}`}
				width={layout.width}
				height={layout.height}
				role="group"
				aria-label="Traffic map: who connects in, which owner, where traffic goes out"
			>
				<text
					className="nf-sk-colh"
					x={layout.xSource + layout.barW + 12}
					y={12}
				>
					Comes in from
				</text>
				<text
					className="nf-sk-colh"
					x={layout.width / 2}
					y={12}
					textAnchor="middle"
				>
					Owner
				</text>
				<text
					className="nf-sk-colh"
					x={layout.xGroup - 12}
					y={12}
					textAnchor="end"
				>
					Goes out to
				</text>
				{layout.links.map((l, i) => (
					// biome-ignore lint/a11y/noStaticElementInteractions: hovering a ribbon shows its numbers; the nodes at its ends carry the same facts for the keyboard
					<path
						key={`${l.source}>${l.target}`}
						className={`nf-sk-link ${l.dir}${lit?.links.has(i) ? " on" : ""}`}
						d={l.d}
						strokeWidth={l.lw.toFixed(1)}
						onMouseEnter={(e) =>
							light({ link: i }, tipOfLink(layout, l, bytesOff), place(e))
						}
						onMouseMove={(e) => setTip((t) => (t ? { ...t, ...place(e) } : t))}
						onMouseLeave={unlight}
					/>
				))}
				{layout.nodes.map((n) => {
					const on = lit?.nodes.has(n.id) ? " on" : "";
					const selected = n.owner && filters.owners.includes(n.owner);
					const cy = n.y + n.h / 2;
					const label = `${n.label}, ${bytesOff ? "" : `${fmtBytes(n.bytes)}, `}${
						n.column === "owner"
							? "filter by this owner"
							: n.column === "group"
								? "filter by this group"
								: "filter by who came in"
					}`;
					const common = {
						tabIndex: 0,
						role: "button",
						"aria-label": label,
						"aria-pressed":
							n.column === "owner" ? Boolean(selected) : undefined,
						onClick: () => onFilter(filterFor(n, filters)),
						onKeyDown: (e: React.KeyboardEvent) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								onFilter(filterFor(n, filters));
							}
						},
						onMouseEnter: (e: React.MouseEvent) =>
							light({ node: n.id }, tipOfNode(n, bytesOff), place(e)),
						onMouseMove: (e: React.MouseEvent) =>
							setTip((t) => (t ? { ...t, ...place(e) } : t)),
						onMouseLeave: unlight,
						onFocus: () =>
							light({ node: n.id }, tipOfNode(n, bytesOff), nodeAt(n)),
						onBlur: unlight,
					};
					if (n.column === "source")
						return (
							<g key={n.id} className={`nf-sk-node src${on}`} {...common}>
								<rect
									className="bar"
									x={n.x}
									y={n.y}
									width={n.w}
									height={n.h}
									rx={2}
								/>
								<text x={n.x - 8} y={cy - 3} textAnchor="end">
									{trunc(n.label, small ? 18 : 26)}
								</text>
								<text className="s" x={n.x - 8} y={cy + 11} textAnchor="end">
									{[
										n.kind === "tunnel"
											? "tunnel"
											: n.kind === "tailscale"
												? "Tailscale"
												: n.kind === "lan"
													? "LAN"
													: "internet",
										sub(n),
									]
										.filter(Boolean)
										.join(" · ")}
								</text>
							</g>
						);
					if (n.column === "group")
						return (
							<g key={n.id} className={`nf-sk-node dst${on}`} {...common}>
								<rect
									className="bar"
									x={n.x}
									y={n.y}
									width={n.w}
									height={n.h}
									rx={2}
								/>
								<text x={n.x + n.w + 8} y={cy - 3}>
									{trunc(n.label, small ? 18 : 26)}
								</text>
								<text className="s" x={n.x + n.w + 8} y={cy + 11}>
									{sub(n)}
								</text>
							</g>
						);
					return (
						<g
							key={n.id}
							className={`nf-sk-node own${selected ? " sel" : ""}${on}`}
							{...common}
						>
							<rect
								className="box"
								x={n.x}
								y={n.y}
								width={n.w}
								height={n.h}
								rx={8}
							/>
							<text x={n.x + 12} y={cy - 3}>
								{trunc(n.label, small ? 13 : 17)}
							</text>
							<text className="s" x={n.x + 12} y={cy + 11}>
								{[OWNER_KIND_TEXT[ownerKindOf(n.owner ?? "host:other")], sub(n)]
									.filter(Boolean)
									.join(" · ")}
							</text>
						</g>
					);
				})}
			</svg>
			{tip ? (
				<div className="nf-dtip" style={tipStyle}>
					<b>{tip.title}</b>
					{tip.rows.map(([k, v]) => (
						<div className="r" key={k}>
							<span>{k}</span>
							<span>{v}</span>
						</div>
					))}
					{tip.hint ? (
						<div className="r">
							<span className="nf-dim">{tip.hint}</span>
							<span />
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}

/** The phone's version: one bar pair per owner, inbound to the left, outbound to the right. */
function OwnerBars({
	diagram,
	filters,
	onFilter,
	bytesOff,
}: {
	diagram: FlowQueryResult["diagram"];
	filters: Filters;
	onFilter: (patch: Partial<Filters>) => void;
	bytesOff: boolean;
}) {
	const bars = useMemo(() => ownerBars(diagram), [diagram]);
	return (
		<div className="nf-dv">
			{bars.map((b) => {
				const owner = b.node.owner ?? "";
				const selected = filters.owners.includes(owner);
				return (
					<button
						type="button"
						key={b.node.id}
						className={`nf-dv-r${selected ? " sel" : ""}`}
						aria-pressed={selected}
						onClick={() => onFilter(filterFor(b.node, filters))}
					>
						<div className="top">
							<span className="nf-owner">
								<span className="nf-tile">
									<Icon name={OWNER_ICON[ownerKindOf(owner)]} />
								</span>
								<b>{b.node.label}</b>
							</span>
							<span className="nf-mono nf-dim">
								{bytesOff ? "" : fmtBytes(b.inBytes + b.outBytes)}
							</span>
						</div>
						<div className="bars" aria-hidden="true">
							<span className="l">
								<i style={{ width: `${b.inPct.toFixed(0)}%` }} />
							</span>
							<span className="r">
								<i style={{ width: `${b.outPct.toFixed(0)}%` }} />
							</span>
						</div>
						<div className="nums">
							<span className="n">
								{b.sources ? `← in from ${b.sources}` : ""}
							</span>
							<span className="o">{b.tops.length ? "out →" : ""}</span>
						</div>
						{b.tops.length ? (
							<div className="tops">Out to {b.tops.join(", ")}</div>
						) : null}
					</button>
				);
			})}
		</div>
	);
}

/**
 * The traffic map: who comes in, which owner, where it goes. On a desktop a sankey with a square-root scale; on a phone diverging
 * bars per owner. A click filters the page (see `filterFor`); hovering a path shows its numbers.
 */
export function TrafficMap({
	diagram,
	filters,
	onFilter,
	phone,
	bytesOff,
}: {
	diagram: FlowQueryResult["diagram"];
	filters: Filters;
	onFilter: (patch: Partial<Filters>) => void;
	phone: boolean;
	bytesOff: boolean;
}) {
	const empty = !diagram.nodes.some((n) => n.column === "owner");
	return (
		<section className="nf-panel nf-diag" aria-label="Traffic map">
			<div className="nf-panel-h">
				<span className="nf-eyebrow out">Traffic map</span>
				<span className="sub">Who comes in, which owner, where it goes</span>
			</div>
			{empty ? (
				<div className="nf-empty">
					<Icon name="search" />
					<b>No traffic to draw</b>
					<span>
						{bytesOff
							? "The map is drawn from bytes, and the kernel is not counting them."
							: "Nothing matches these filters."}
					</span>
				</div>
			) : phone ? (
				<OwnerBars
					diagram={diagram}
					filters={filters}
					onFilter={onFilter}
					bytesOff={bytesOff}
				/>
			) : (
				<Sankey
					diagram={diagram}
					filters={filters}
					onFilter={onFilter}
					bytesOff={bytesOff}
				/>
			)}
			<p className="nf-note">
				{phone
					? "Left bar: they contact us. Right bar: we contact them. Square-root scale. Tap an owner to filter the page."
					: "Widths use a square-root scale so small flows stay visible. Hover a path for its numbers. Click an owner to filter the page, or a group on the right to filter by it."}
			</p>
		</section>
	);
}
