/**
 * The shape of a row of the page table. Each app lists its own rows in `features/<app>/pages.tsx`; `pages.tsx` joins them.
 * Kept free of page components so a feature module can import it without a cycle.
 */
import type { ReactNode } from "react";
import type { PathParams } from "@/lib/match-path";

/** The built-in apps; the Desktop's app registry (M3) maps each to its icon, feature and window defaults. */
export type BuiltinAppId =
	| "home"
	| "machines"
	| "docker"
	| "terminal"
	| "files"
	| "notes"
	| "activity"
	| "maintenance"
	| "assistant"
	| "settings"
	| "backups"
	| "disk"
	| "drop"
	| "network"
	| "store"
	| "memory";

/** `/machines/$name/$tab` gives `{ name: string; tab: string }`. */
type ParamsOf<P extends string> = P extends `${string}$${infer K}/${infer Rest}`
	? { [key in K]: string } & ParamsOf<`/${Rest}`>
	: P extends `${string}$${infer K}`
		? { [key in K]: string }
		: Record<never, never>;

export type PageDef<
	P extends string = string,
	S extends Record<string, unknown> = Record<string, unknown>,
> = {
	/** TanStack route syntax. A static segment beats a `$param`, whatever the order of the table. */
	path: P;
	app: BuiltinAppId;
	/** Rendered inside a shared layout route of the app's own router (the Docker list pages share `DockerLayout`). */
	group?: "dockerLists";
	/** Turns the raw query parameters into the typed `search` of `render` (and of `windowKey`/`title`). */
	validateSearch?: (raw: Record<string, unknown>) => S;
	/** Identity of the window that shows this page: the same key means "the same window" (desktop spec 2.2). */
	windowKey: (params: ParamsOf<P>, search: S) => string;
	title: (params: ParamsOf<P>, search: S) => string;
	/**
	 * The "up" screen (native UI spec 4.2): where the hero's back link and the phone navigation bar's back go. A row without
	 * one is a root of its app.
	 */
	parent?: (params: ParamsOf<P>, search: S) => string;
	render: (args: { params: ParamsOf<P>; search: S }) => ReactNode;
	/**
	 * Rows with the same `mountKey` keep their page mounted when the address moves from one to the other. Without it every row
	 * starts its page fresh (state, dialogs, typed input), also when two rows render the same component: the new-session dialog
	 * of `/terminal/new` takes its prefill into state once, so a kept page would open the previous container's shell. Only the
	 * Assistant sets it (the first send of a new chat moves `/assistant` -> `/assistant/<id>` while the answer streams).
	 */
	mountKey?: string;
	/** First size of a window opened on this page, when it differs from its app's default. */
	windowSize?: { w: number; h: number };
};

/** A row with its types erased: what the router builders and matchers work with. */
export type AnyPageDef = {
	path: string;
	app: BuiltinAppId;
	group?: "dockerLists";
	validateSearch?: (raw: Record<string, unknown>) => Record<string, unknown>;
	windowKey: (params: PathParams, search: Record<string, unknown>) => string;
	title: (params: PathParams, search: Record<string, unknown>) => string;
	parent?: (params: PathParams, search: Record<string, unknown>) => string;
	render: (args: {
		params: PathParams;
		search: Record<string, unknown>;
	}) => ReactNode;
	mountKey?: string;
	windowSize?: { w: number; h: number };
};

export function definePage<
	const P extends string,
	S extends Record<string, unknown> = Record<never, never>,
>(def: PageDef<P, S>): AnyPageDef {
	return def as unknown as AnyPageDef;
}
