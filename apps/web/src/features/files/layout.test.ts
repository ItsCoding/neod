import { describe, expect, it } from "vitest";
import { filesLayout } from "./layout";

const no = false;
const yes = true;

// hosted, wide frame, split, sidebar column -> toolbar, tree, tray, an open file is its own screen
const TABLE = [
	[no, no, no, no, "wide", "side", "list", no],
	[no, yes, no, no, "wide", "side", "list", no],
	[yes, yes, no, no, "wide", "side", "list", no],
	[yes, no, no, no, "narrow", "sheet", "bar", yes],
	[no, no, yes, no, "split", "side", "list", no],
	[no, yes, yes, no, "split", "side", "list", no],
	[yes, yes, yes, no, "split", "side", "list", no],
	[yes, no, yes, no, "split", "sheet", "bar", yes],
	[no, no, no, yes, "wide", "slot", "list", no],
	[no, yes, no, yes, "wide", "slot", "list", no],
	[yes, yes, no, yes, "wide", "slot", "list", no],
	[yes, no, no, yes, "narrow", "slot", "bar", yes],
	[no, no, yes, yes, "split", "slot", "list", no],
	[no, yes, yes, yes, "split", "slot", "list", no],
	[yes, yes, yes, yes, "split", "slot", "list", no],
	[yes, no, yes, yes, "split", "slot", "bar", yes],
] as const;

describe("filesLayout", () => {
	it.each(TABLE)(
		"hosted %s, wide %s, split %s, slot %s",
		(hosted, wideFrame, split, slot, toolbar, tree, tray, editorScreen) => {
			expect(filesLayout({ hosted, wideFrame, split, slot })).toEqual({
				toolbar,
				tree,
				tray,
				editorScreen,
			});
		},
	);
});
