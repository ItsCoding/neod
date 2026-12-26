import type { Page } from "@playwright/test";

/**
 * How many letters of the session's name the phone header shows before it cuts it: the name is where the open sessions
 * are tapped and swiped.
 */
export async function lettersShown(page: Page): Promise<number> {
	return page.locator(".trm-ph-n b").evaluate((el) => {
		const text = el.firstChild as Text;
		const cut = el.scrollWidth > el.clientWidth;
		// the "…" takes about a letter's place
		const end =
			el.getBoundingClientRect().right -
			(cut ? Number.parseFloat(getComputedStyle(el).fontSize) : 0);
		const range = document.createRange();
		let shown = 0;
		while (shown < text.length) {
			range.setStart(text, shown);
			range.setEnd(text, shown + 1);
			if (range.getBoundingClientRect().right > end + 0.5) break;
			shown++;
		}
		return shown;
	});
}

/** True when nothing in the header stands past the side of the screen. */
export async function headerFits(page: Page): Promise<boolean> {
	return page.locator(".trm-ph").evaluate((el) => {
		const inside = [...el.children].every((child) => {
			const box = child.getBoundingClientRect();
			// the hidden file input has no box
			return box.width === 0 || (box.left >= 0 && box.right <= innerWidth);
		});
		return inside && el.scrollWidth <= el.clientWidth;
	});
}
