import { validateUrl } from "@platejs/link";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Value } from "platejs";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { LocalNoteEditor } from "./Editor";
import { embedSrc, isOwnFileUrl } from "./embed";
import { NotesEditorKit } from "./plugins";
import { installEditorDom } from "./test-dom";

beforeEach(() => installEditorDom());

// Contrast needs real layout and styles, and landmarks are the page shell's job.
const check = (node: Element) =>
	axe(node, {
		rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
	});

/** Mounts the editor and hands back Plate's editor object, to drive it the way a keystroke would. */
async function mount(value?: Value) {
	let editor!: PlateEditor;
	const view = render(
		<LocalNoteEditor
			onReady={(e) => {
				editor = e;
			}}
			value={value}
		/>,
	);
	await screen.findByRole("textbox", { name: "Note text" });
	await waitFor(() => expect(editor).toBeTruthy());
	return { editor, ...view };
}

describe("the note editor", () => {
	it("says which width the page has", async () => {
		const view = render(<LocalNoteEditor />);
		const text = await screen.findByRole("textbox", { name: "Note text" });
		expect(text.getAttribute("data-width")).toBe("normal");
		view.rerender(<LocalNoteEditor fullWidth />);
		expect(text.getAttribute("data-width")).toBe("full");
	});

	it("renders an empty page with the fixed toolbar", async () => {
		render(<LocalNoteEditor />);
		const editor = await screen.findByRole("textbox", { name: "Note text" });
		expect(editor.getAttribute("contenteditable")).toBe("true");
		expect(screen.getByRole("toolbar")).toBeTruthy();
		for (const name of [
			"Bold (⌘+B)",
			"Italic (⌘+I)",
			"Insert",
			"Link",
			"Table",
			"Upload an image",
			"Upload a file",
		]) {
			expect(screen.getByLabelText(name)).toBeTruthy();
		}
	});

	it("opens the slash menu on / and inserts the chosen block", async () => {
		const { editor } = await mount();
		act(() => {
			editor.tf.select({ path: [0, 0], offset: 0 });
			editor.tf.insertText("/");
		});
		const list = await screen.findByRole("listbox");
		const items = within(list)
			.getAllByRole("option")
			.map((o) => o.querySelector("[data-slot=label]")?.textContent);
		for (const label of ["Heading 1", "Bulleted list", "Table", "Note box"]) {
			expect(items).toContain(label);
		}
		// Nothing of the template's AI is in the menu.
		expect(items.join(" ")).not.toMatch(/\bAI\b/);

		await userEvent.click(within(list).getByText("Heading 1"));
		await waitFor(() => expect(editor.children[0]?.type).toBe("h1"));
	});

	it.each([
		[
			"Bulleted list",
			(n: Record<string, unknown>) => n.listStyleType === "disc",
		],
		["Table", (n: Record<string, unknown>) => n.type === "table"],
	])("inserts %s from the slash menu", async (label, matches) => {
		const { editor } = await mount();
		act(() => {
			editor.tf.select({ path: [0, 0], offset: 0 });
			editor.tf.insertText("/");
		});
		const list = await screen.findByRole("listbox");
		await userEvent.click(within(list).getByText(label));
		await waitFor(() =>
			expect(
				editor.children.some((n) => matches(n as Record<string, unknown>)),
			).toBe(true),
		);
	});

	it("shows the floating toolbar over selected text", async () => {
		const { editor } = await mount([
			{ type: "p", children: [{ text: "select this text" }] },
		]);
		act(() => {
			editor.tf.focus();
			editor.tf.select({
				anchor: { path: [0, 0], offset: 0 },
				focus: { path: [0, 0], offset: 6 },
			});
		});
		// Two toolbars carry the bold button now: the fixed one and the floating one.
		await waitFor(() =>
			expect(screen.getAllByLabelText("Bold (⌘+B)").length).toBe(2),
		);
	});

	it("can be operated from the keyboard through the fixed toolbar", async () => {
		await mount();
		const toolbar = screen.getByRole("toolbar");
		const buttons = within(toolbar).getAllByRole("button");
		const first = buttons.find((b) => !b.hasAttribute("disabled"));
		act(() => first?.focus());
		expect(document.activeElement).toBe(first);
		await userEvent.keyboard("{ArrowRight}");
		expect(document.activeElement).not.toBe(first);
		expect(toolbar.contains(document.activeElement)).toBe(true);
	});

	it("is clean under axe", async () => {
		const { container } = await mount();
		const { violations } = await check(container);
		expect(
			violations.map(
				(v) =>
					`${v.id}: ${v.nodes.map((n) => n.html.slice(0, 200)).join(" | ")}`,
			),
		).toEqual([]);
	});
});

describe("what the editor lets in", () => {
	it("does not link a javascript: address", async () => {
		const { editor } = await mount();
		expect(validateUrl(editor, "javascript:alert(1)")).toBe(false);
		expect(validateUrl(editor, "https://example.org/")).toBe(true);
		expect(validateUrl(editor, "mailto:a@example.org")).toBe(true);
		expect(validateUrl(editor, "data:text/html;base64,AAAA")).toBe(false);
	});

	it("renders a stored javascript: link without an href", async () => {
		await mount([
			{
				type: "p",
				children: [
					{
						type: "a",
						url: "javascript:alert(1)",
						children: [{ text: "click me" }],
					},
				],
			},
		]);
		const link = await screen.findByText("click me");
		expect(link.closest("a")?.getAttribute("href") ?? null).toBeNull();
	});

	it("shows an embed outside the allow-list as a plain link, never a frame", async () => {
		const { container } = await mount([
			{
				type: "media_embed",
				url: "https://evil.example.org/frame",
				children: [{ text: "" }],
			},
			{ type: "p", children: [{ text: "after" }] },
		]);
		const link = await screen.findByRole("link", {
			name: "https://evil.example.org/frame",
		});
		expect(link.getAttribute("rel")).toContain("noopener");
		expect(container.querySelector("iframe")).toBeNull();
	});

	it("loads pictures only from this server's attachments", async () => {
		const { container } = await mount([
			{
				type: "img",
				url: "https://tracker.example.org/pixel.png",
				children: [{ text: "" }],
			},
			{
				type: "img",
				url: "/api/notes/files/abcdefghij12",
				children: [{ text: "" }],
			},
			{ type: "p", children: [{ text: "after" }] },
		]);
		await screen.findByText(/Picture from another site/);
		const sources = Array.from(container.querySelectorAll("img[src]")).map(
			(i) => i.getAttribute("src"),
		);
		expect(sources).toEqual(["/api/notes/files/abcdefghij12"]);
	});

	it("frames only https addresses one label below the panel's parent domain", () => {
		const panel = "neo.lab.example.org";
		expect(embedSrc("https://wiki.lab.example.org/page", panel)).toBe(
			"https://wiki.lab.example.org/page",
		);
		expect(embedSrc("http://wiki.lab.example.org/", panel)).toBeNull();
		expect(embedSrc("https://neo.lab.example.org/", panel)).toBeNull();
		expect(embedSrc("https://lab.example.org/", panel)).toBeNull();
		expect(embedSrc("https://evil.example.org/", panel)).toBeNull();
		expect(
			embedSrc("https://wiki.lab.example.org.evil.org/", panel),
		).toBeNull();
		expect(embedSrc("https://u:p@wiki.lab.example.org/", panel)).toBeNull();
		expect(embedSrc("javascript:alert(1)", panel)).toBeNull();
		expect(embedSrc("not a url", panel)).toBeNull();
		// A panel on an IP address or a bare host has no zone.
		expect(embedSrc("https://a.b.c/", "10.0.0.5")).toBeNull();
		expect(embedSrc("https://a.b.c/", "localhost")).toBeNull();
		expect(isOwnFileUrl("/api/notes/files/abcdefghij12")).toBe(true);
		expect(isOwnFileUrl("/api/notes/files/../../etc")).toBe(false);
		expect(isOwnFileUrl("https://x/api/notes/files/abcdefghij12")).toBe(false);
	});

	it("has no AI plugin and makes no network call on import or mount", async () => {
		const fetchSpy = vi.fn();
		const xhrSpy = vi.fn();
		const socketSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		vi.stubGlobal("XMLHttpRequest", xhrSpy);
		vi.stubGlobal("WebSocket", socketSpy);
		const keys = NotesEditorKit.map((p) => String(p.key));
		expect(
			keys.filter((k) => /^(ai|aiChat|copilot|comment|suggestion)/.test(k)),
		).toEqual([]);
		await mount();
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(xhrSpy).not.toHaveBeenCalled();
		expect(socketSpy).not.toHaveBeenCalled();
		vi.unstubAllGlobals();
	});
});
