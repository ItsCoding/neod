import { describe, expect, it } from "vitest";
import { filesLayout } from "./layout";

const no = false;
const yes = true;
const unmeasured = undefined;

// hosted, wide frame, sidebar column, own width -> toolbar, tree, tray, an open file is its own screen, place switch
const TABLE = [
	// not measured: the app frame alone decides
	[no, no, no, unmeasured, "wide", "side", "list", no, "select"],
	[no, yes, no, unmeasured, "wide", "side", "list", no, "select"],
	[yes, yes, no, unmeasured, "wide", "side", "list", no, "select"],
	[yes, no, no, unmeasured, "narrow", "sheet", "bar", yes, "none"],
	[yes, yes, yes, unmeasured, "wide", "slot", "list", no, "none"],
	// the browser's own width: below 560 px the bar is narrow, whatever the frame
	[no, yes, no, 400, "narrow", "sheet", "list", no, "menu"],
	[no, yes, no, 559, "narrow", "sheet", "list", no, "menu"],
	[no, yes, no, 559.5, "narrow", "sheet", "list", no, "menu"],
	[no, yes, no, 560, "wide", "side", "list", no, "select"],
	[no, no, no, 400, "narrow", "sheet", "list", no, "menu"],
	[yes, yes, no, 400, "narrow", "sheet", "list", no, "menu"],
	[yes, yes, no, 1200, "wide", "side", "list", no, "select"],
	// with a sidebar column the tree and the places stay there
	[yes, yes, yes, 400, "narrow", "slot", "list", no, "none"],
	[yes, yes, yes, 1200, "wide", "slot", "list", no, "none"],
	// a narrow app frame is narrow at any width, and the places are its root screen
	[yes, no, no, 600, "narrow", "sheet", "bar", yes, "none"],
	[yes, no, yes, 400, "narrow", "slot", "bar", yes, "none"],
] as const;

describe("filesLayout", () => {
	it.each(TABLE)(
		"hosted %s, wide %s, slot %s, width %s",
		(hosted, wideFrame, slot, width, toolbar, tree, tray, editorScreen, places) => {
			expect(filesLayout({ hosted, wideFrame, slot, width })).toEqual({
				toolbar,
				tree,
				tray,
				editorScreen,
				places,
			});
		},
	);
});
