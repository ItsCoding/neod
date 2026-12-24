import { useController } from "./context";
import { LayoutTile } from "./LayoutPicker";
import { offeredLayouts } from "./layouts";
import { useSignal, useStoreSelector } from "./store";

/**
 * The bar at the top while a window is moved: a closed pill "Layouts" that opens when the pointer comes near (the drag
 * in `pointer.ts` decides that and which place is under the pointer). It never takes the pointer itself.
 */
export function SnapBar() {
	const controller = useController();
	const { bar } = useSignal(controller.drag);
	const area = useStoreSelector(controller.store, (s) => s.area);
	if (!bar) return null;
	const hit = bar.hit?.kind === "place" ? bar.hit : null;
	return (
		<div
			className={bar.open ? "wm-snapbar" : "wm-snapbar is-closed"}
			style={{ left: area.x + area.w / 2 }}
			aria-hidden="true"
		>
			{bar.open
				? offeredLayouts(area.w).map((layout) => (
						<LayoutTile
							key={layout.id}
							layout={layout}
							hit={hit?.layout === layout.id ? hit.index : null}
						/>
					))
				: "Layouts"}
		</div>
	);
}
