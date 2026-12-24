import {
	act,
	fireEvent,
	render,
	renderHook,
	screen,
	waitFor,
} from "@testing-library/react";
import type { Value } from "platejs";
import type { PlateEditor } from "platejs/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCsrfToken } from "@/lib/session";
import { keptApp } from "@/test/kept-app";
import { NoteEditorContext } from "./context";
import { LocalNoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { FakeXhr, STORED } from "./test-xhr";
import { useUploadFile } from "./use-upload-file";

const NOTE = "abcdefghij12";
const png = (name = "pic.png") =>
	new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });

let editor: PlateEditor;
const notify = vi.fn();

async function mount(value?: Value) {
	render(
		<LocalNoteEditor
			env={{ noteId: NOTE, notify }}
			onReady={(e) => {
				editor = e;
			}}
			value={value}
		/>,
	);
	const box = await screen.findByRole("textbox", { name: "Note text" });
	await waitFor(() => expect(editor).toBeTruthy());
	act(() => {
		editor.tf.focus();
		editor.tf.select({ path: [0, 0], offset: 0 });
	});
	return box;
}

const paste = (box: HTMLElement, files: File[], text = "") =>
	fireEvent.paste(box, {
		clipboardData: {
			files,
			items: [],
			types: files.length > 0 ? ["Files"] : ["text/plain"],
			getData: (type: string) => (type === "text/plain" ? text : ""),
		},
	});

const types = () => editor.children.map((n) => n.type);

beforeEach(() => {
	installEditorDom();
	FakeXhr.reset();
	notify.mockClear();
	vi.stubGlobal("XMLHttpRequest", FakeXhr);
	vi.stubGlobal("URL", {
		...URL,
		createObjectURL: () => "blob:test",
		revokeObjectURL: () => {},
	});
	setCsrfToken("csrf-token");
});
afterEach(() => {
	vi.unstubAllGlobals();
	setCsrfToken(null);
});

describe("attachments in the editor", () => {
	it("uploads a pasted image and replaces the placeholder with the picture", async () => {
		const box = await mount();
		paste(box, [png()]);
		await waitFor(() => expect(FakeXhr.instances).toHaveLength(1));
		const xhr = FakeXhr.last;
		expect(xhr.url).toBe(`/api/notes/${NOTE}/files`);
		expect(xhr.headers["x-neo-csrf"]).toBe("csrf-token");
		// While it uploads there is a placeholder with the progress.
		expect(types()).toContain("placeholder");
		act(() => xhr.progress(1, 3));
		await screen.findByText("33%");

		act(() => xhr.respond(200, STORED));
		await waitFor(() => expect(types()).toContain("img"));
		expect(types()).not.toContain("placeholder");
		const image = editor.children.find((n) => n.type === "img");
		expect(image?.url).toBe(STORED.url);
		// kept for the download and the line it gets in a copied text
		expect(image?.name).toBe(STORED.name);
		expect(notify).not.toHaveBeenCalled();
	});

	it("turns a pasted file that is not a picture into a file block", async () => {
		const box = await mount();
		paste(box, [new File(["%PDF-1"], "plan.pdf", { type: "application/pdf" })]);
		await waitFor(() => expect(FakeXhr.instances).toHaveLength(1));
		act(() =>
			FakeXhr.last.respond(200, {
				...STORED,
				name: "plan.pdf",
				mime: "application/pdf",
			}),
		);
		await waitFor(() => expect(types()).toContain("file"));
		expect(editor.children.find((n) => n.type === "file")?.name).toBe(
			"plan.pdf",
		);
	});

	it("uploads several pasted files, three at a time", async () => {
		const box = await mount();
		paste(box, [png("a.png"), png("b.png"), png("c.png"), png("d.png")]);
		await waitFor(() => expect(FakeXhr.instances).toHaveLength(3));
		act(() => FakeXhr.instances[0]?.respond(200, STORED));
		await waitFor(() => expect(FakeXhr.instances).toHaveLength(4));
		for (const xhr of FakeXhr.instances.slice(1)) {
			act(() => xhr.respond(200, STORED));
		}
		await waitFor(() =>
			expect(types().filter((t) => t === "img")).toHaveLength(4),
		);
	});

	it("does not upload a paste that is only text", async () => {
		const box = await mount();
		paste(box, [], "just some words");
		await act(async () => {
			await Promise.resolve();
		});
		expect(FakeXhr.instances).toHaveLength(0);
		expect(types()).not.toContain("placeholder");
	});

	it("leaves the document intact when the server refuses, and says why", async () => {
		const box = await mount([{ type: "p", children: [{ text: "keep me" }] }]);
		paste(box, [png()]);
		await waitFor(() => expect(FakeXhr.instances).toHaveLength(1));
		act(() => FakeXhr.last.respond(415, { error: "unknown type" }));
		await waitFor(() => expect(notify).toHaveBeenCalled());
		await waitFor(() => expect(types()).not.toContain("placeholder"));
		expect(JSON.stringify(editor.children)).toContain("keep me");
		expect(types()).not.toContain("img");
	});

	it("shows the NAS-down message on a 503", async () => {
		const box = await mount();
		paste(box, [png()]);
		await waitFor(() => expect(FakeXhr.instances).toHaveLength(1));
		act(() => FakeXhr.last.respond(503, { error: "The share is not mounted" }));
		await waitFor(() =>
			expect(notify).toHaveBeenCalledWith(
				expect.stringMatching(/NAS storage is down.*share is not mounted/),
				"error",
			),
		);
		await waitFor(() => expect(types()).not.toContain("placeholder"));
	});

	it("uploads files chosen with the toolbar's Upload button", async () => {
		await mount();
		const input = screen.getByLabelText("Choose files to upload");
		fireEvent.change(input, { target: { files: [png("chosen.png")] } });
		await waitFor(() => expect(FakeXhr.instances).toHaveLength(1));
		act(() => FakeXhr.last.respond(200, STORED));
		await waitFor(() => expect(types()).toContain("img"));
	});

	it("tells the person when a file is too big, before sending anything", async () => {
		const box = await mount();
		const huge = png("huge.png");
		Object.defineProperty(huge, "size", { value: 60 * 1024 * 1024 });
		paste(box, [huge]);
		await waitFor(() => expect(notify).toHaveBeenCalled());
		expect(FakeXhr.instances).toHaveLength(0);
		expect(types()).not.toContain("placeholder");
	});
});

describe("a running note upload", () => {
	it("keeps its phone app mounted until the file is stored", async () => {
		const { Kept, held } = keptApp();
		const env = { noteId: NOTE, notify };
		const { result } = renderHook(() => useUploadFile(), {
			wrapper: ({ children }) => (
				<Kept>
					<NoteEditorContext.Provider value={env}>
						{children}
					</NoteEditorContext.Provider>
				</Kept>
			),
		});
		let running: Promise<unknown> = Promise.resolve();
		act(() => {
			running = result.current.uploadFile(png());
		});
		expect(held()).toBe(true);
		await act(async () => {
			FakeXhr.last.respond(200, STORED);
			await running;
		});
		expect(held()).toBe(false);
	});
});
