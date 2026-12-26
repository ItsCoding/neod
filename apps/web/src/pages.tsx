/**
 * The page table: the one place that maps URL grammar to page components. The shell's router (`router.ts`: which addresses are
 * pages) and every app's own router (`features/desktop/window-router.ts`, via `page-routes.tsx`) are built from `PAGES`, and
 * `windowKeyOf` / `titleOf` answer "which window is this href" from the same rows. Each app lists its own rows
 * (`features/<app>/pages.tsx`).
 */
import { defaultParseSearch } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { activityPages } from "@/features/activity/pages";
import { assistantPages } from "@/features/assistant/pages";
import { backupsPages } from "@/features/backups/pages";
import { diskPages } from "@/features/disk/pages";
import { DockerLayout } from "@/features/docker/DockerLayout";
import { dockerPages } from "@/features/docker/pages";
import { dropPages } from "@/features/drop/pages";
import { filesPages } from "@/features/files/pages";
import { homePages } from "@/features/home/pages";
import { machinesPages } from "@/features/machines/pages";
import { maintenancePages } from "@/features/maintenance/pages";
import { memoryPages } from "@/features/memory/pages";
import { networkPages } from "@/features/network/pages";
import { notesPages } from "@/features/notes/pages";
import { settingsPages } from "@/features/settings/pages";
import { storePages } from "@/features/store/pages";
import { terminalPages } from "@/features/terminal/pages";
import { bestMatch, type PathParams } from "@/lib/match-path";
import type { AnyPageDef } from "@/page-def";

export type { AnyPageDef, BuiltinAppId, PageDef } from "@/page-def";

export const PAGES: AnyPageDef[] = [
	...homePages,
	...machinesPages,
	...dockerPages,
	...terminalPages,
	...notesPages,
	...memoryPages,
	...activityPages,
	...maintenancePages,
	...assistantPages,
	...filesPages,
	...settingsPages,
	...backupsPages,
	...diskPages,
	...dropPages,
	...networkPages,
	...storePages,
];

/** Layout routes shared by the pages of a `group` in an app's own router. The route id is `_docker_lists`. */
export const PAGE_GROUPS = {
	dockerLists: {
		id: "_docker_lists",
		layout: (outlet: ReactNode) => <DockerLayout>{outlet}</DockerLayout>,
	},
} as const;

export type PageMatch = {
	page: AnyPageDef;
	params: PathParams;
	search: Record<string, unknown>;
	/** The path without query and fragment. */
	pathname: string;
};

/** Splits an href like the router does; the query goes through the router's own parser (`takeover=true` is `true`). */
function splitHref(href: string) {
	const noHash = href.split("#")[0] ?? "";
	const at = noHash.indexOf("?");
	const pathname = at < 0 ? noHash : noHash.slice(0, at);
	const query = at < 0 ? "" : noHash.slice(at);
	return {
		pathname,
		raw: defaultParseSearch(query) as Record<string, unknown>,
	};
}

/** The page of `href`, or null when the page table has no row for it (login, setup, kit, unknown paths). */
export function matchPage(
	href: string,
	pages: readonly AnyPageDef[] = PAGES,
): PageMatch | null {
	// One leading slash only: `//machines/x` and `/\machines` are protocol-relative to a browser, not a page.
	if (!/^\/(?![/\\])/.test(href)) return null;
	const { pathname, raw } = splitHref(href);
	const found = bestMatch(pages, pathname);
	if (!found) return null;
	let search = raw;
	if (found.item.validateSearch) {
		try {
			search = found.item.validateSearch(raw);
		} catch {
			search = {};
		}
	}
	return { page: found.item, params: found.params, search, pathname };
}

/** The window an href belongs to (desktop spec 2.2), or null for hrefs that are not a page. */
export function windowKeyOf(href: string): string | null {
	const m = matchPage(href);
	return m ? m.page.windowKey(m.params, m.search) : null;
}

/** The default window title of an href, or null for hrefs that are not a page. */
export function titleOf(href: string): string | null {
	const m = matchPage(href);
	return m ? m.page.title(m.params, m.search) : null;
}
