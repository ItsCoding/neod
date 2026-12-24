// The other devices' cursors and selections, drawn over the editor (labelled with the device name). Not from the template:
// Plate's remote cursor overlay is built on `@slate-yjs/react`, which is what this uses.
import { useRemoteCursorOverlayPositions } from "@slate-yjs/react";
import { type RefObject, useEffect, useRef } from "react";
import { safeColor, safeName } from "../peers";

type CursorData = { name?: unknown; color?: unknown };

export function RemoteCursors() {
	// The hook measures in viewport coordinates and subtracts the box it is given. Without one it subtracts nothing, and the
	// overlay (positioned inside the editor container) lands as far from the text as the container is from the viewport's
	// top left corner. This box is the overlay's own origin, so what the hook subtracts is exactly what the overlay is offset by,
	// and it scrolls with the text, so a scroll changes nothing; a resize of it refreshes the positions.
	// (the library types the ref as non-null, which is what a ref is once mounted)
	const origin = useRef<HTMLDivElement>(null) as RefObject<HTMLDivElement>;
	const [cursors, refresh] = useRemoteCursorOverlayPositions<CursorData>({
		containerRef: origin,
	});
	// A column that scrolls (a window's, the phone's app) does not grow with the text, so the overlay never resizes and the hook
	// never measures again when text is typed above a cursor. A change of the text next to the overlay does the refresh (the
	// overlay's own redraw does not: it would be a loop).
	useEffect(() => {
		const parent = origin.current?.parentElement;
		if (!parent) return;
		const watch = new MutationObserver((records) => {
			if (records.every((record) => origin.current?.contains(record.target)))
				return;
			refresh();
		});
		watch.observe(parent, {
			subtree: true,
			childList: true,
			characterData: true,
			// A page switched to full width (or back) moves the text without changing it.
			attributeFilter: ["data-width"],
		});
		return () => watch.disconnect();
	}, [refresh]);
	return (
		<div
			aria-hidden="true"
			className="pointer-events-none absolute inset-0"
			data-remote-cursors=""
			ref={origin}
		>
			{cursors.map((cursor) => {
				const color = safeColor(cursor.data?.color);
				return (
					<div key={cursor.clientId}>
						{cursor.selectionRects.map((rect, index) => (
							<div
								className="absolute"
								key={index}
								style={{ ...rect, backgroundColor: color, opacity: 0.25 }}
							/>
						))}
						{cursor.caretPosition && (
							<div
								className="absolute w-0.5"
								data-remote-caret=""
								style={{ ...cursor.caretPosition, backgroundColor: color }}
							>
								<span
									className="absolute top-0 left-0 -translate-y-full whitespace-nowrap rounded-t-sm rounded-br-sm px-1.5 py-0.5 text-white text-xs"
									style={{ backgroundColor: color }}
								>
									{safeName(cursor.data?.name)}
								</span>
							</div>
						)}
					</div>
				);
			})}
		</div>
	);
}
