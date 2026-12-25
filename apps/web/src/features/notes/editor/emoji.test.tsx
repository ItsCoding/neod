// ":" and a word finds an emoji of the system. The list of names is loaded when it is first asked for.
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asStored, el, type Node, p, t } from "./drawn-fixture";
import { LocalNoteEditor } from "./Editor";
import { askForEmoji, searchEmoji } from "./emoji";
import { installEditorDom } from "./test-dom";
import { withoutOwnIds } from "./test-ids";

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

async function open(value: Node[], options: { readOnly?: boolean } = {}) {
	let editor: PlateEditor | undefined;
	render(
		<LocalNoteEditor
			onReady={(made) => {
				editor = made;
			}}
			readOnly={options.readOnly}
			value={copy(value) as never}
		/>,
	);
	await waitFor(() => expect(editor).toBeDefined());
	const made = editor as PlateEditor;
	const type = async (text: string) => {
		for (const sign of text) await act(async () => made.tf.insertText(sign));
	};
	const end = async () => {
		await act(async () => {
			made.tf.select(made.api.end([]) as never);
		});
	};
	return {
		editor: made,
		type,
		end,
		text: () => made.api.string([]),
		content: () => asStored(copy(made.children) as Node[]),
	};
}

const list = () => screen.queryByRole("listbox", { name: "Emoji" });
const found = () => screen.findByRole("listbox", { name: "Emoji" });
/** A key as the page gets it. */
const press = (key: string) =>
	act(async () => {
		fireEvent.keyDown(screen.getByRole("textbox", { name: "Note text" }), {
			key,
		});
	});

beforeEach(() => installEditorDom());

describe("searching", () => {
	it("finds by name and by word, the closest first", async () => {
		expect((await searchEmoji("seedling"))[0]?.native).toBe("🌱");
		expect((await searchEmoji("plant")).map((e) => e.native)).toContain("🌱");
		expect(await searchEmoji("qqqqzz")).toEqual([]);
		expect((await searchEmoji("", 8)).length).toBe(8);
	});
});

describe("typing", () => {
	it("opens the list after two letters, and Enter puts the emoji in", async () => {
		const page = await open([p(t("ready"))]);
		await page.end();
		await page.type(" :s");
		expect(list()).toBeNull();
		await page.type("eedling");
		const options = (await found()).querySelectorAll('[role="option"]');
		expect(options[0]?.getAttribute("aria-selected")).toBe("true");
		await press("Enter");
		expect(page.text()).toBe("ready 🌱");
		expect(page.content()).toHaveLength(1);
		expect(list()).toBeNull();
	});

	it("moves with the arrows, and a click picks too", async () => {
		const page = await open([p(t(""))]);
		await page.end();
		await page.type(":tree");
		const box = await found();
		const names = () => [...box.querySelectorAll('[role="option"]')];
		const second = names()[1] as HTMLElement;
		await press("ArrowRight");
		expect(second.getAttribute("aria-selected")).toBe("true");
		await act(async () => fireEvent.click(second));
		expect(page.text()).toBe(second.textContent);
	});

	it("is closed by Escape and leaves what was typed", async () => {
		const page = await open([p(t(""))]);
		await page.end();
		await page.type(":seed");
		await found();
		await press("Escape");
		expect(list()).toBeNull();
		await page.type("l");
		expect(list()).toBeNull();
		expect(page.text()).toBe(":seedl");
	});

	it.each(["10:30", "note: ab", ":) ab", "http://ab"])(
		"stays out of %j",
		async (typed) => {
			const page = await open([p(t(""))]);
			await page.end();
			await page.type(typed);
			await act(async () => {
				await searchEmoji("a");
			});
			expect(list()).toBeNull();
		},
	);

	it("does not open for a time or a ratio, but for +1 and -1", async () => {
		const page = await open([p(t(""))]);
		await page.end();
		await page.type("at :15 past, 3 :00");
		await act(() => new Promise((done) => setTimeout(done, 100)));
		expect(list()).toBeNull();
		await page.type(" :+1");
		expect((await found()).textContent).toContain("👍");
	});

	it("opens again at the same place once another ':' is typed there", async () => {
		const page = await open([p(t(""))]);
		await page.end();
		await page.type(":se");
		await found();
		await press("Escape");
		expect(list()).toBeNull();
		await act(async () => {
			for (let n = 0; n < 3; n++) page.editor.tf.deleteBackward("character");
		});
		await page.type(":se");
		await found();
	});

	it("stays out of code", async () => {
		const page = await open([
			el("code_block", [el("code_line", [t("x")])]),
			p({ text: "y", code: true }),
		]);
		for (const at of [
			{ path: [0, 0, 0], offset: 1 },
			{ path: [1, 0], offset: 1 },
		]) {
			await act(async () => page.editor.tf.select(at));
			await page.type(" :seed");
			await act(async () => {
				await searchEmoji("a");
			});
			expect(list()).toBeNull();
		}
	});

	it("is opened from the menu with nothing typed yet", async () => {
		const page = await open([p(t("a"))]);
		await page.end();
		await act(async () => askForEmoji(page.editor));
		expect(
			(await found()).querySelectorAll('[role="option"]').length,
		).toBeGreaterThan(8);
		await press("Enter");
		const made = page.content();
		expect(withoutOwnIds(made, made)[0]?.children?.[0]?.text).not.toContain(
			":",
		);
	});

	it("goes when the cursor leaves", async () => {
		const page = await open([p(t("one")), p(t("two"))]);
		await page.end();
		await page.type(" :seed");
		await found();
		await act(async () => page.editor.tf.select({ path: [0, 0], offset: 1 }));
		await waitFor(() => expect(list()).toBeNull());
	});
});

vi.setConfig({ testTimeout: 20_000 });
