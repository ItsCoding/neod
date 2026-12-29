import type { AppNav } from "@/features/native/app-navs";

/** Drop is one page (the list) with its settings behind the gear: no sections, so no sidebar and no tabs. */
export const dropNav: AppNav = {
	app: "drop",
	native: true,
	roots: [],
};
