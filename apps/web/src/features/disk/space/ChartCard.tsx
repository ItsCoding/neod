import type { DiskNode, DiskOwner } from "@neo/shared";
import {
	type PointerEvent as ReactPointerEvent,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { formatShare, sizeText } from "../format";
import { entriesBelow } from "./layout";
import { ownerText } from "./OwnerChips";

/** What the card of a segment says. */
export type CardInfo = {
	/** The segment, so the card is dropped when the pointer leaves exactly this one. */
	key: string;
	name: string;
	/** Null for the cell of many small items. */
	path: string | null;
	disk: number;
	size: number;
	dir: boolean;
	/** The segment stands for many small items. */
	smaller: number | null;
	/** The size of the folder it is in, and of everything the scan counted; null when unknown. */
	parentDisk: number | null;
	rootDisk: number | null;
	/** Files and folders in the scan's tree below it; null for a file. */
	entries: number | null;
	owners: readonly DiskOwner[];
};

/** The facts of one node for the card. `owners` is what the owners query already holds for the path; nothing is asked here. */
export function describeNode(
	key: string,
	node: DiskNode,
	path: string | null,
	parentDisk: number | null,
	rootDisk: number | null,
	owners: Record<string, DiskOwner[]> | undefined,
): CardInfo {
	return {
		key,
		name: node.name,
		path,
		disk: node.disk,
		size: node.size,
		dir: node.dir,
		smaller: node.other?.count ?? null,
		parentDisk: parentDisk !== null && parentDisk > 0 ? parentDisk : null,
		rootDisk: rootDisk !== null && rootDisk > 0 ? rootDisk : null,
		entries: entriesBelow(node),
		owners: (path && owners?.[path]) || [],
	};
}

type Card = { info: CardInfo; x: number; y: number };

/**
 * Where the card is, outside React's state of the chart: a pointer move changes it up to 60 times a second, and only the card
 * (which listens) is drawn again, not the hundreds of cells of the chart.
 */
export type CardStore = {
	get: () => Card | null;
	set: (card: Card | null) => void;
	subscribe: (listener: () => void) => () => void;
};

function createCardStore(): CardStore {
	let card: Card | null = null;
	const listeners = new Set<() => void>();
	return {
		get: () => card,
		set: (next) => {
			card = next;
			for (const listener of listeners) listener();
		},
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}

/**
 * The small card that follows the pointer over a chart. `bind(info)` gives the props of one segment; `shouldOpen(key)` says
 * whether a click on it may open the folder: on a touch screen the first tap only shows the card, the second one (on the same
 * segment) opens. The card is placed inside `containerRef`'s box and never takes the pointer, so the click still reaches the
 * segment under it.
 */
export function useChartCard() {
	const containerRef = useRef<HTMLDivElement>(null);
	const [store] = useState(createCardStore);
	const setCard = store.set;
	const shown = useRef<string | null>(null);
	const touch = useRef<{ armed: boolean } | null>(null);
	const place = (
		info: CardInfo,
		event: { clientX: number; clientY: number },
	) => {
		const box = containerRef.current?.getBoundingClientRect();
		shown.current = info.key;
		setCard({
			info,
			x: event.clientX - (box?.left ?? 0),
			y: event.clientY - (box?.top ?? 0),
		});
	};
	const drop = (key?: string) => {
		if (key !== undefined && shown.current !== key) return;
		shown.current = null;
		setCard(null);
	};
	return {
		containerRef,
		store,
		bind: (info: CardInfo) => ({
			onPointerEnter: (e: ReactPointerEvent) => {
				if (e.pointerType !== "touch") place(info, e);
			},
			onPointerMove: (e: ReactPointerEvent) => {
				if (e.pointerType !== "touch") place(info, e);
			},
			onPointerLeave: (e: ReactPointerEvent) => {
				if (e.pointerType !== "touch") drop(info.key);
			},
			onPointerDown: (e: ReactPointerEvent) => {
				if (e.pointerType === "touch") {
					touch.current = { armed: shown.current === info.key };
					place(info, e);
				} else touch.current = null;
			},
		}),
		shouldOpen: () => {
			const t = touch.current;
			touch.current = null;
			return t === null || t.armed;
		},
		/** A tap on the chart's own background (not on a segment) drops the card. */
		containerProps: {
			onPointerDown: (e: ReactPointerEvent) => {
				if (e.target === e.currentTarget) drop();
			},
			onPointerLeave: (e: ReactPointerEvent) => {
				if (e.pointerType !== "touch") drop();
			},
		},
		show: (info: CardInfo, x: number, y: number) => {
			shown.current = info.key;
			setCard({ info, x, y });
		},
		hide: drop,
	};
}

const GAP = 14;

/** The card itself; `container` is the box it must stay inside (the chart's). */
export function ChartCard({ store }: { store: CardStore }) {
	const card = useSyncExternalStore(store.subscribe, store.get);
	const ref = useRef<HTMLDivElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: placed again whenever the pointer or the segment changes
	useLayoutEffect(() => {
		const el = ref.current;
		const parent = el?.offsetParent;
		if (!el || !card || !parent) return;
		const room = { w: parent.clientWidth, h: parent.clientHeight };
		const own = { w: el.offsetWidth, h: el.offsetHeight };
		let left = card.x + GAP;
		if (left + own.w > room.w) left = card.x - GAP - own.w;
		let top = card.y + GAP;
		if (top + own.h > room.h) top = card.y - GAP - own.h;
		el.style.left = `${Math.max(0, Math.min(left, room.w - own.w))}px`;
		el.style.top = `${Math.max(0, Math.min(top, room.h - own.h))}px`;
	}, [card?.x, card?.y, card?.info.key]);
	if (!card) return null;
	const { info } = card;
	return (
		<div
			ref={ref}
			className="dsk-card"
			role="tooltip"
			style={{ left: card.x + GAP, top: card.y + GAP }}
		>
			<b className="dsk-card-name">{info.name}</b>
			{info.path ? <span className="dsk-card-path">{info.path}</span> : null}
			<span className="dsk-card-size">
				{sizeText(info.disk, info.size)}
				{info.smaller !== null
					? ` in ${info.smaller.toLocaleString("en-US")} entries`
					: ""}
			</span>
			{info.parentDisk !== null || info.rootDisk !== null ? (
				<span className="dsk-card-share">
					{info.parentDisk !== null
						? `${formatShare(info.disk, info.parentDisk)} of its folder`
						: null}
					{info.parentDisk !== null && info.rootDisk !== null ? " · " : null}
					{info.rootDisk !== null
						? `${formatShare(info.disk, info.rootDisk)} of the scan`
						: null}
				</span>
			) : null}
			{info.entries !== null ? (
				<span
					className="dsk-card-entries"
					title="Counted in the scan's tree; a folder may hold more than the scan kept"
				>
					{info.entries === 0
						? "No entries kept in the scan"
						: `${info.entries.toLocaleString("en-US")} ${info.entries === 1 ? "entry" : "entries"} inside`}
				</span>
			) : null}
			{info.owners.length > 0 ? (
				<ul className="dsk-card-owners" aria-label="Used by">
					{info.owners.slice(0, 3).map((owner) => (
						<li key={ownerText(owner)}>{ownerText(owner)}</li>
					))}
					{info.owners.length > 3 ? (
						<li>+{info.owners.length - 3} more</li>
					) : null}
				</ul>
			) : null}
		</div>
	);
}
