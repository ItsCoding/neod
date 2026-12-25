// A date in a line: the day as it was chosen, wherever it is read.
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCopy, needsOwnCopy } from "./copy-pictures";
import { formatDay, insertDate, today } from "./date-chip";
import { asStored, el, type Node, p, t } from "./drawn-fixture";
import { LocalNoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { withoutOwnIds } from "./test-ids";

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const date = (day: string) =>
	el("date", [t(day)], { neoInline: true, neoVoid: true });

async function open(value: Node[], options: { readOnly?: boolean } = {}) {
	let editor: PlateEditor | undefined;
	let changes = 0;
	const { container } = render(
		<LocalNoteEditor
			onChange={() => {
				if (editor?.operations.some((o) => o.type !== "set_selection"))
					changes++;
			}}
			onReady={(made) => {
				editor = made;
			}}
			readOnly={options.readOnly}
			value={copy(value) as never}
		/>,
	);
	await waitFor(() => expect(editor).toBeDefined());
	const made = editor as PlateEditor;
	return {
		editor: made,
		container,
		changes: () => changes,
		content: () => asStored(copy(made.children) as Node[]),
	};
}

const chip = () => screen.getByRole("button", { name: /^Date / });
const zone = process.env.TZ;

beforeEach(() => installEditorDom());
afterEach(() => {
	process.env.TZ = zone;
	vi.useRealTimers();
});

describe("a day", () => {
	it.each(["Pacific/Kiritimati", "America/Adak", "UTC"])(
		"is written the same in every time zone (%s)",
		(tz) => {
			process.env.TZ = tz;
			expect(formatDay("2027-02-15", 2026)).toBe("15 Feb 2027");
			expect(formatDay("2026-01-01", 2026)).toBe("1 Jan");
		},
	);

	it("that is none is shown as the text it is", () => {
		for (const bad of ["2027-02-30", "soon", "", "2027-2-1"])
			expect(formatDay(bad, 2026)).toBe(bad);
	});

	it("of today is the day of this device", () => {
		process.env.TZ = "Pacific/Kiritimati";
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-31T20:00:00Z"));
		expect(today()).toBe("2027-01-01");
	});
});

describe("a date chip", () => {
	const page = [p(t("sow "), date("2027-02-15"), t(" indoors"))];

	it("is shown without a change to the page, and read by its full day", async () => {
		const { content, changes } = await open(page);
		expect(chip().textContent).toContain("15 Feb 2027");
		expect(chip().getAttribute("aria-label")).toBe("Date 15 February 2027");
		expect(changes()).toBe(0);
		expect(withoutOwnIds(content(), page)).toEqual(page);
	});

	const field = () => screen.getByLabelText("Day");
	const choose = (day: string) =>
		act(async () => fireEvent.change(field(), { target: { value: day } }));
	const enter = () =>
		act(async () => fireEvent.keyDown(field(), { key: "Enter" }));

	it("is changed in a field, which writes when it closes", async () => {
		const { content, changes } = await open(page);
		fireEvent.click(chip());
		await choose("2027-03-01");
		expect(changes()).toBe(0);
		await enter();
		expect(content()[0]?.children?.[1]).toMatchObject(date("2027-03-01"));
		// an emptied field keeps the day
		fireEvent.click(chip());
		await choose("");
		await enter();
		expect(content()[0]?.children?.[1]).toMatchObject(date("2027-03-01"));
	});

	it("is written when the page is left, before what keeps unsent text hears of it", async () => {
		// as useNoteDoc does: registered before the date is on the screen
		let kept = "";
		let page: { children: unknown } | undefined;
		const keep = () => {
			kept = JSON.stringify(page?.children);
		};
		window.addEventListener("pagehide", keep);
		const { editor } = await open([p(t("on "), date("2027-02-15"), t(""))]);
		page = editor;
		fireEvent.click(screen.getByRole("button", { name: /^Date / }));
		fireEvent.change(field(), { target: { value: "2027-03-20" } });
		await act(async () => {
			window.dispatchEvent(new Event("pagehide"));
		});
		window.removeEventListener("pagehide", keep);
		expect(kept).toContain("2027-03-20");
	});

	it("has no field for someone who may only look", async () => {
		await open(page, { readOnly: true });
		expect(screen.queryByRole("button", { name: /^Date / })).toBeNull();
		expect(document.body.textContent).toContain("15 Feb 2027");
	});

	it("is put in with today's day, and typing goes on after it", async () => {
		const { editor, content } = await open([p(t("on "))]);
		await act(async () => {
			editor.tf.select({ path: [0, 0], offset: 3 });
			insertDate(editor);
			editor.tf.insertText(" then");
		});
		const made = [p(t("on "), date(today()), t(" then"))];
		expect(withoutOwnIds(content(), made)).toEqual(made);
	});

	it.each(["", "on "])("is made by // and a space after %j", async (before) => {
		const { editor, content } = await open([p(t(before))]);
		await act(async () => {
			editor.tf.select({ path: [0, 0], offset: before.length });
			editor.tf.insertText("/");
		});
		// the menu of "/" is open: a second "/" and a space are typed into it
		const field = await screen.findByRole("combobox");
		await act(async () => {
			fireEvent.change(field, { target: { value: "/" } });
		});
		await act(async () => {
			fireEvent.change(field, { target: { value: "/ " } });
		});
		const made = [p(...(before ? [t(before)] : []), date(today()))];
		await waitFor(() => expect(withoutOwnIds(content(), made)).toEqual(made));
	});

	it("leaves the two slashes of an address alone", async () => {
		const { editor, content } = await open([p(t("http:"))]);
		await act(async () => {
			editor.tf.select({ path: [0, 0], offset: 5 });
			for (const sign of "// ") editor.tf.insertText(sign);
		});
		expect(content()[0]?.children).toEqual([t("http:// ")]);
	});

	it("is copied to other programs as its day, in the line", () => {
		const fragment = [p(t("sow "), date("2027-02-15"), t(" indoors"))];
		expect(needsOwnCopy(fragment)).toBe(true);
		expect(buildCopy(fragment, "ENC", () => null).text).toBe(
			"sow 2027-02-15 indoors",
		);
	});
});
