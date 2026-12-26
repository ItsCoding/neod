import { BoxId } from "@neo/shared";
import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { chooseBox } from "./box-choice";
import type { useActivityBox } from "./useActivityBox";

// The computer on the screen is in the address, so that a reload, Back and a copied link show it again: `?box=` on a tab and
// a breakdown screen, a part of the path on Disk use, nothing for this server. An address that names no computer keeps the
// one chosen (a plain link), so a history entry that showed this server says it in its state: Back and Forward read it there.

type Shown = Pick<ReturnType<typeof useActivityBox>, "asked" | "view" | "gone">;

/** The state of a history entry that showed this server. */
const HERE = { neodHere: true } as const;
const showedHere = (state: object): boolean => "neodHere" in state;

/** What the page is opened for: the box its address names, else this server on an entry that showed it. */
export function useAddressBox(address: string | undefined): string | undefined {
	const router = useRouter({ warn: false });
	if (address !== undefined || !router) return address;
	return showedHere(router.history.location.state) ? "local" : undefined;
}

/** An address of Activity that names no box: with this server chosen, this server is what it shows. */
function namesNoBox({
	pathname,
	search,
}: {
	pathname: string;
	search: string;
}): boolean {
	const [, app, tab, segment] = pathname.split("/");
	if (app !== "activity" || (tab === "use" && segment)) return false;
	const box = BoxId.safeParse(new URLSearchParams(search).get("box")).data;
	return box === undefined || box === "local";
}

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
		const at = router.history.location;
		const href = named(at, shown);
		const here =
			(shown.asked === "local" && namesNoBox(at)) ||
			(shown.gone && href !== null);
		if (href === null && (!here || showedHere(at.state))) return;
		router.history.replace(href ?? at.href, here ? HERE : undefined);
		// a box that was removed, and is taken out of the address, is no choice any more
		if (shown.gone) chooseBox("local");
	});
}
