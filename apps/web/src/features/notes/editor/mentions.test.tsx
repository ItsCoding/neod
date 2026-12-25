// Mentions ("@") and live cards in the editor: how they are stored, what they show of a thing now, and that one request
// serves a page full of them.
import { mentionElement, type NoteNode, thingCardElement } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NotesLiveScope } from "../mentions/scope";
import { NotesApiContext, trpcNotesApi } from "../queries";
import { FakeThingsApi } from "../things/fake-api";
import { asStored, el, type Node, p, t } from "./drawn-fixture";
import { LocalNoteEditor } from "./Editor";
import { insertAtInput, insertCardInput } from "./mention-transforms";
import { installEditorDom } from "./test-dom";
import { withoutOwnIds } from "./test-ids";

const go = vi.fn();
vi.mock("@/components/shell/nav", async (original) => ({
	...(await original<typeof import("@/components/shell/nav")>()),
	useGo: () => go,
}));

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const node = (id: string, title: string, more: Partial<NoteNode> = {}) =>
	({
		id,
		parentId: null,
		kind: "page",
		title,
		sort: 0,
		tags: [],
		createdAt: 1,
		updatedAt: 1,
		trashedAt: null,
		fullWidth: false,
		...more,
	}) as NoteNode;

const PAGES = [
	node("aaaaaaaaaaaa", "Photo server"),
	node("bbbbbbbbbbbb", "Old plan", { trashedAt: 5 }),
];

function world() {
	const things = new FakeThingsApi();
	things.add("machine", "m1", { name: "build-vm" });
	things.add("stack", "s1", {
		name: "photos",
		state: "problem",
		word: "Partly running",
		href: "/docker/photos",
		facts: [{ label: "Containers", value: "2 of 3" }],
	});
	things.add("server", "v1", {
		name: null,
		state: "hidden",
		word: "Not visible from here",
		href: null,
	});
	const tree = vi.fn(async () => PAGES);
	return { things, tree, api: { ...trpcNotesApi, things, tree } };
}

async function open(
	value: Node[],
	made = world(),
	options: { readOnly?: boolean } = {},
) {
	let editor: PlateEditor | undefined;
	const view = render(
		<QueryClientProvider client={new QueryClient()}>
			<NotesApiContext.Provider value={made.api}>
				<NotesLiveScope online>
					<LocalNoteEditor
						onReady={(e) => {
							editor = e;
						}}
						readOnly={options.readOnly}
						value={copy(value) as never}
					/>
				</NotesLiveScope>
			</NotesApiContext.Provider>
		</QueryClientProvider>,
	);
	await waitFor(() => expect(editor).toBeDefined());
	const e = editor as PlateEditor;
	return {
		...made,
		...view,
		editor: e,
		content: () => asStored(copy(e.children) as Node[]),
	};
}

const chip = (name: string) =>
	screen.findByRole("button", { name: new RegExp(`^${name}`) });

beforeEach(() => {
	installEditorDom();
	go.mockClear();
});

const line = (...named: object[]) =>
	p(t("see "), ...(named as Node[]), t(" now"));

describe("mentions in a page", () => {
	it("show the name neod has now and the state in words, and write nothing", async () => {
		const page = [
			line(mentionElement("machine", "m1", "old-name")),
			line(mentionElement("stack", "s1", "photos")),
			line(mentionElement("server", "v1", "pi-attic")),
			line(mentionElement("machine", "gone1", "old-test-vm")),
			line(mentionElement("page", "aaaaaaaaaaaa", "Old title")),
			line(mentionElement("page", "bbbbbbbbbbbb", "Old plan")),
			line(mentionElement("page", "cccccccccccc", "Lost")),
		];
		const seen = await open(page);
		expect(await chip("build-vm, Machine, Running")).toBeTruthy();
		expect(await chip("photos, Stack, Partly running")).toBeTruthy();
		expect(await chip("pi-attic, Saved server, Not visible")).toBeTruthy();
		expect(await chip("old-test-vm, Machine, No longer there")).toBeTruthy();
		expect(await chip("Photo server, Page")).toBeTruthy();
		expect(await chip("Old plan, Page, In the Trash")).toBeTruthy();
		expect(await chip("Lost, Page, No longer there")).toBeTruthy();
		expect(withoutOwnIds(seen.content(), page)).toEqual(page);
		expect(seen.things.calls.filter((c) => c.name === "status")).toHaveLength(
			1,
		);
		expect(seen.tree).toHaveBeenCalledTimes(1);
	});

	it("open a thing only at the place neod names, and a page at its own", async () => {
		await open([
			line(mentionElement("stack", "s1", "photos")),
			line(mentionElement("page", "aaaaaaaaaaaa", "x")),
		]);
		fireEvent.click(await chip("photos, Stack"));
		fireEvent.click(await screen.findByRole("button", { name: "Open" }));
		expect(go).toHaveBeenCalledWith("/docker/photos");
		fireEvent.click(await chip("Photo server, Page"));
		fireEvent.click(await screen.findByRole("button", { name: "Open" }));
		expect(go).toHaveBeenLastCalledWith("/notes/aaaaaaaaaaaa");
	});

	it("keep hostile ids and names as text", async () => {
		const bad = [
			{
				...mentionElement("page", "aaaaaaaaaaaa", "<img src=x onerror=a()>"),
				ref: "../settings",
			},
			{
				...mentionElement("machine", "m1", "javascript:alert(1)"),
				kind: "constructor",
			},
		];
		const seen = await open([line(...bad)]);
		expect(await screen.findByText("<img src=x onerror=a()>")).toBeTruthy();
		expect(screen.getByText("javascript:alert(1)")).toBeTruthy();
		expect(seen.container.querySelectorAll(".nt-mention button")).toHaveLength(
			0,
		);
		expect(seen.container.querySelector("img")).toBeNull();
		expect(seen.things.calls).toEqual([]);
	});

	it("ask once for two hundred of them", async () => {
		const many = Array.from({ length: 200 }, (_, i) =>
			line(mentionElement("machine", i % 2 ? "m1" : `m${i}`, "x")),
		);
		const seen = await open(many);
		await waitFor(() =>
			expect(
				seen.things.calls.filter((c) => c.name === "status").length,
			).toBeGreaterThan(0),
		);
		await act(() => new Promise((done) => setTimeout(done, 200)));
		// at most 100 go into one request, so that its address stays short
		expect(
			seen.things.calls.filter((c) => c.name === "status").length,
		).toBeLessThanOrEqual(2);
		// drawing them takes seconds without a browser, more on a busy machine
	}, 20_000);

	it('are picked after "@" from pages and things in groups, as one step to undo', async () => {
		const seen = await open([p(t("run in "))]);
		act(() => {
			seen.editor.tf.select({ path: [0, 0], offset: 7 });
			insertAtInput(seen.editor);
		});
		const input = await screen.findByRole("combobox");
		for (const heading of ["Pages", "Machines", "Stacks", "Saved servers"])
			await screen.findByRole("group", { name: heading });
		// a page in the Trash is not offered
		expect(screen.queryByRole("option", { name: /Old plan/ })).toBeNull();
		fireEvent.change(input, { target: { value: "photos" } });
		fireEvent.click(await screen.findByRole("option", { name: /^photos/ }));
		await waitFor(() =>
			expect(JSON.stringify(seen.content())).toContain('"mention"'),
		);
		const [first] = seen.content();
		expect(first?.children?.[1]).toMatchObject(
			mentionElement("stack", "s1", "photos"),
		);
		expect(JSON.stringify(seen.content())).not.toContain("mention_input");
		act(() => seen.editor.tf.undo());
		expect(JSON.stringify(seen.content())).not.toContain('"mention"');
	});

	it("start at an @ after a space, not inside an address or a code block", async () => {
		const seen = await open([
			p(t("user")),
			el("code_block", [el("code_line", [t("")])]),
		]);
		const typed = () => JSON.stringify(seen.content());
		act(() => {
			seen.editor.tf.select({ path: [0, 0], offset: 4 });
			seen.editor.tf.insertText("@");
			seen.editor.tf.select({ path: [1, 0, 0], offset: 0 });
			seen.editor.tf.insertText("@");
		});
		expect(typed()).not.toContain("mention_input");
		act(() => {
			seen.editor.tf.select({ path: [0, 0], offset: 0 });
			seen.editor.tf.insertText("@");
		});
		expect(typed()).toContain("mention_input");
	});
});

describe("live cards", () => {
	const card = () => [
		thingCardElement("stack", "s1", "photos") as Node,
		p(t("")),
	];

	it("show the state, the few numbers and the way to the thing", async () => {
		await open(card());
		expect(await screen.findByText("Partly running")).toBeTruthy();
		expect(screen.getByText("2 of 3")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Open" }));
		expect(go).toHaveBeenCalledWith("/docker/photos");
		expect(screen.getByRole("button", { name: "Card menu" })).toBeTruthy();
	});

	it("have no menu for who may only look", async () => {
		await open(card(), world(), { readOnly: true });
		expect(await screen.findByText("Partly running")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Card menu" })).toBeNull();
	});

	it("say when the thing is gone", async () => {
		await open([thingCardElement("backup", "nope", "Photos nightly") as Node]);
		expect(await screen.findByText("No longer there")).toBeTruthy();
		expect(screen.getByText("Photos nightly")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
	});

	it("are chosen before they are put in, from machines, stacks and backups", async () => {
		const seen = await open([p(t(""))]);
		act(() => {
			seen.editor.tf.select({ path: [0, 0], offset: 0 });
			insertCardInput(seen.editor);
		});
		await screen.findByRole("combobox");
		fireEvent.click(await screen.findByRole("option", { name: /^build-vm/ }));
		expect(screen.queryByRole("group", { name: "Pages" })).toBeNull();
		await waitFor(() =>
			expect(seen.content()[0]).toMatchObject(
				thingCardElement("machine", "m1", "build-vm"),
			),
		);
		const search = seen.things.calls.find((c) => c.name === "search");
		expect(search?.input).toMatchObject({
			kinds: ["machine", "stack", "backup"],
		});
	});
});
