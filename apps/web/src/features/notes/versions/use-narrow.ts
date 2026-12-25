import { type RefObject, useEffect, useState } from "react";
import { useWideLayout } from "@/features/native/app-host";

/** Below this width there is no room for a version and the list beside each other. */
const NARROW_PX = 620;

/** Whether the box is narrow; where it cannot be measured, whether the app's layout is. */
export function useNarrow(box: RefObject<HTMLElement | null>): boolean {
	const wide = useWideLayout();
	const [measured, setMeasured] = useState<boolean | null>(null);
	useEffect(() => {
		const element = box.current;
		if (!element || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => {
			// A box that is not on screen has no width: keep what was known.
			const width = element.clientWidth;
			if (width > 0) setMeasured(width < NARROW_PX);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [box]);
	return measured ?? !wide;
}
