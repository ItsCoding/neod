import { BoxId } from "@neo/shared";
import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { chooseBox } from "./box-choice";
import type { useActivityBox } from "./useActivityBox";

// The computer on the screen is in the address, so that a reload, Back and a copied link show it again: `?box=` on a tab and
// a breakdown screen, a part of the path on Disk use, nothing for this server.

type Shown = Pick<ReturnType<typeof useActivityBox>, "asked" | "view" | "gone">;

/** The address that names what is shown, or null where the one there is says it already. */
function named(
	{ pathname, search }: { pathname: string; search: string },
	{ asked, view, gone }: Shown,
): string | null {
	const [, app, tab, segment] = pathname.split("/");
	if (app !== "activity") return null;
	// Disk use has a way of its own to say that its box is not there
	if (tab === "use")
		return view && !segment ? `/activity/use/${view.box}${search}` : null;
	const query = new URLSearchParams(search);
	const there = query.get("box");
	const box = BoxId.safeParse(there).data;
	if (view) {
		// a name of another computer is a link on its way: the page follows it
		if (box !== undefined) return null;
		query.set("box", view.box);
	} else {
		const tidy =
			there !== null &&
			(box === undefined || box === "local" || (gone && box === asked));
		if (!tidy) return null;
		query.delete("box");
	}
	const rest = query.toString();
	return rest ? `${pathname}?${rest}` : pathname;
}

export function useBoxInAddress(shown: Shown): void {
	const router = useRouter({ warn: false });
	// after every render: a link may leave the box out and change nothing else of the page
	useEffect(() => {
		if (!router) return;
		const href = named(router.history.location, shown);
		if (href === null) return;
		router.history.replace(href);
		// a box that was removed, and is taken out of the address, is no choice any more
		if (shown.gone) chooseBox("local");
	});
}
