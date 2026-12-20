/**
 * Where the owner left the map: pan and zoom, the groups opened with "+N", and how wide the map was drawn. It lives outside the
 * component so that a switch to another tab of the Network app and back finds the map as it was (until the page is reloaded).
 */
export type GraphView = { x: number; y: number; k: number };

type Saved = {
	/** The width the map was last drawn at: the direction of the layout (and so the meaning of `view`) follows from it. */
	width: number;
	view: GraphView | null;
	expanded: ReadonlySet<string>;
};

const EMPTY: Saved = { width: 900, view: null, expanded: new Set() };
let saved: Saved = EMPTY;

export const graphViewStore = {
	get: (): Saved => saved,
	set: (patch: Partial<Saved>) => {
		saved = { ...saved, ...patch };
	},
	/** Forgets everything (tests; the next map starts fitted). */
	reset: () => {
		saved = EMPTY;
	},
};
