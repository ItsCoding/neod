import { useEffect } from "react";

/** A visual viewport this much shorter than the window is a soft keyboard, not an address bar that moved. */
const KEYBOARD_MIN = 120;

/**
 * Writes the visible height (`--vvh`) and the height the soft keyboard covers (`--kb`) on the document, for the screens that
 * must stay above the keyboard (the Terminal's key bar, the Assistant's composer). `data-keyboard` is set while the keyboard
 * is up. Nothing is written where the browser has no visual viewport.
 */
export function useVisualViewport(): void {
	useEffect(() => {
		const viewport = window.visualViewport;
		if (!viewport) return;
		const root = document.documentElement;
		const update = () => {
			const covered = Math.max(
				0,
				window.innerHeight - viewport.height - viewport.offsetTop,
			);
			root.style.setProperty("--vvh", `${viewport.height}px`);
			root.style.setProperty("--kb", `${covered}px`);
			if (covered >= KEYBOARD_MIN) root.dataset.keyboard = "";
			else delete root.dataset.keyboard;
		};
		update();
		viewport.addEventListener("resize", update);
		viewport.addEventListener("scroll", update);
		return () => {
			viewport.removeEventListener("resize", update);
			viewport.removeEventListener("scroll", update);
			root.style.removeProperty("--vvh");
			root.style.removeProperty("--kb");
			delete root.dataset.keyboard;
		};
	}, []);
}
