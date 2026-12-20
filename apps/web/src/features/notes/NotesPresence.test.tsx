import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { guessDeviceLabel } from "./device";
import { FakeNotesApi, makeNote } from "./fake-api";
import { NotesApp } from "./NotesApp";
import { PresenceChips } from "./PresenceChips";

// Re-authentication has its own tests; here the call just goes through.
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

type EditorProps = {
	noteId: string;
	label?: string;
	onPeers?: (
		peers: { clientId: number; name: string; color: string }[],
	) => void;
	onState: (s: "synced") => void;
};
let editor: EditorProps | undefined;
vi.mock("./NoteEditorLazy", () => ({
	LazyNoteEditor: (props: EditorProps) => {
		editor = props;
		props.onState("synced");
		return <div data-testid="editor">editor for {props.noteId}</div>;
	},
}));

const page = makeNote("home");
let api: FakeNotesApi;

function mount() {
	api = new FakeNotesApi([page]);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<NotesApp api={api} noteId={page.id} />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mockViewport(true);
	localStorage.clear();
	editor = undefined;
});

describe("presence chips", () => {
	it("draw nothing when you are alone", () => {
		const { container } = render(<PresenceChips peers={[]} />);
		expect(container.textContent).toBe("");
	});

	it("name each other device once, with a count for several tabs", () => {
		render(
			<PresenceChips
				peers={[
					{ clientId: 1, name: "Mac", color: "hsl(10 65% 50%)" },
					{ clientId: 2, name: "Phone", color: "hsl(200 65% 50%)" },
					{ clientId: 3, name: "Mac", color: "hsl(10 65% 50%)" },
				]}
			/>,
		);
		const list = screen.getByRole("list", { name: "Also in this page" });
		const items = within(list).getAllByRole("listitem");
		expect(items.map((item) => item.textContent)).toEqual(["Mac2", "Phone"]);
		expect(items[0]?.getAttribute("title")).toBe("Mac (2 tabs)");
	});

	it("have no axe violations", async () => {
		const { container } = render(
			<PresenceChips
				peers={[{ clientId: 1, name: "Mac", color: "hsl(10 65% 50%)" }]}
			/>,
		);
		const result = await axe(container, {
			rules: { "color-contrast": { enabled: false } },
		});
		expect(result.violations.map((v) => v.id)).toEqual([]);
	});
});

describe("presence in the app", () => {
	it("shows who else is in the open page, from what the editor reports", async () => {
		mount();
		await screen.findByTestId("editor");
		expect(
			screen.queryByRole("list", { name: "Also in this page" }),
		).toBeNull();
		act(() => {
			editor?.onPeers?.([{ clientId: 7, name: "Phone", color: "#445566" }]);
		});
		const list = await screen.findByRole("list", { name: "Also in this page" });
		expect(within(list).getByText("Phone")).toBeTruthy();
		act(() => editor?.onPeers?.([]));
		await waitFor(() =>
			expect(
				screen.queryByRole("list", { name: "Also in this page" }),
			).toBeNull(),
		);
	});
});

describe("notes settings", () => {
	it("saves this device's name in the browser and hands it to the open page", async () => {
		mount();
		await screen.findByTestId("editor");
		expect(editor?.label).toBe(guessDeviceLabel());
		await userEvent.click(
			screen.getByRole("button", { name: "Notes settings" }),
		);
		const dialog = await screen.findByRole("dialog");
		const field = within(dialog).getByLabelText(
			"Name shown next to your cursor",
		);
		expect((field as HTMLInputElement).value).toBe(guessDeviceLabel());
		await userEvent.clear(field);
		await userEvent.type(field, "  Study   desk  ");
		await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(localStorage.getItem("neo.notes.device-label")).toBe("Study desk");
		await waitFor(() => expect(editor?.label).toBe("Study desk"));
		expect(await screen.findByText("Name saved")).toBeTruthy();
	});

	it("goes back to the automatic name when emptied", async () => {
		localStorage.setItem("neo.notes.device-label", "Old");
		mount();
		await screen.findByTestId("editor");
		await userEvent.click(
			screen.getByRole("button", { name: "Notes settings" }),
		);
		const dialog = await screen.findByRole("dialog");
		const field = within(dialog).getByLabelText(
			"Name shown next to your cursor",
		);
		await userEvent.clear(field);
		await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(localStorage.getItem("neo.notes.device-label")).toBeNull();
		await waitFor(() => expect(editor?.label).toBe(guessDeviceLabel()));
	});

	it("chooses the NAS share for the files and says when the server refuses", async () => {
		mount();
		await screen.findByTestId("editor");
		await userEvent.click(
			screen.getByRole("button", { name: "Notes settings" }),
		);
		const dialog = await screen.findByRole("dialog");
		const select = await within(dialog).findByLabelText("Storage");
		expect(
			within(select)
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual([
			"The host's data folder (no NAS)",
			"nas1",
			"nas2 (not mounted now)",
		]);
		const use = within(dialog).getByRole("button", { name: "Use this" });
		expect((use as HTMLButtonElement).disabled).toBe(true);

		api.failNext.set("chooseShare", new Error("Notes already has attachments"));
		await userEvent.selectOptions(select, "nas1");
		await userEvent.click(use);
		expect(await within(dialog).findByRole("alert")).toBeTruthy();
		expect(within(dialog).getByRole("alert").textContent).toContain(
			"already has attachments",
		);

		await userEvent.click(
			within(dialog).getByRole("button", { name: "Use this" }),
		);
		await waitFor(() =>
			expect(api.called("chooseShare")).toEqual([
				{ share: "nas1" },
				{ share: "nas1" },
			]),
		);
		expect(
			await screen.findByText("Notes now keep their files on nas1"),
		).toBeTruthy();
		// The status line follows.
		expect(await screen.findByText(/on the NAS \(nas1\)/)).toBeTruthy();
	});

	it("has no axe violations", async () => {
		mount();
		await screen.findByTestId("editor");
		await userEvent.click(
			screen.getByRole("button", { name: "Notes settings" }),
		);
		const dialog = await screen.findByRole("dialog");
		await within(dialog).findByLabelText("Storage");
		const result = await axe(dialog, {
			rules: {
				"color-contrast": { enabled: false },
				region: { enabled: false },
			},
		});
		expect(result.violations.map((v) => v.id)).toEqual([]);
	});
});
