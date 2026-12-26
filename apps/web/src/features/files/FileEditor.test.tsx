import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { FileEditor } from "./FileEditor";

const api = vi.hoisted(() => ({
	key: (...parts: unknown[]) => ["files", ...parts],
	read: vi.fn(),
	save: vi.fn(),
}));
vi.mock("./client", () => ({ useFilesApi: () => api }));

const onDisk = (content: string, token = content) => ({
	kind: "text" as const,
	content,
	token,
	size: content.length,
});

beforeEach(() => {
	api.read.mockReset().mockResolvedValue(onDisk("one"));
	api.save.mockReset();
});

async function open() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<FileEditor path="/home/user/todo.txt" onClose={() => {}} />
			</ToastProvider>
		</QueryClientProvider>,
	);
	const editor = (await screen.findByLabelText(
		"Contents of todo.txt",
	)) as HTMLTextAreaElement;
	/** Something on the page reads the file again, whatever the cause. */
	const readAgain = () => act(() => client.invalidateQueries());
	return { editor, readAgain, user: userEvent.setup() };
}

const changed = "This file changed on the host";

describe("a file read again while it is open", () => {
	it("shows the new text when nothing was typed", async () => {
		const { editor, readAgain } = await open();
		api.read.mockResolvedValue(onDisk("two"));
		await readAgain();
		await waitFor(() => expect(editor.value).toBe("two"));
		expect(screen.queryByText(changed)).toBeNull();
	});

	it("keeps the typed text and says that the file changed", async () => {
		const { editor, readAgain, user } = await open();
		await user.type(editor, " typed");
		api.read.mockResolvedValue(onDisk("two"));
		await readAgain();
		expect(await screen.findByText(changed)).toBeTruthy();
		expect(editor.value).toBe("one typed");
	});

	it("keeps the typed text quietly when only the file's mark changed, and saves with the new one", async () => {
		const { editor, readAgain, user } = await open();
		await user.type(editor, " typed");
		api.read.mockResolvedValue(onDisk("one", "touched"));
		await readAgain();
		expect(screen.queryByText(changed)).toBeNull();
		api.save.mockResolvedValue({
			status: "saved",
			token: "after",
			size: 9,
			atomic: true,
		});
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(api.save.mock.calls[0]?.[0]).toMatchObject({
			content: "one typed",
			token: "touched",
		});
	});

	it("counts other line endings as a change", async () => {
		api.read.mockResolvedValue(onDisk("one\ntwo", "first"));
		const { editor, readAgain, user } = await open();
		await user.type(editor, " typed");
		api.read.mockResolvedValue(onDisk("one\r\ntwo", "second"));
		await readAgain();
		expect(await screen.findByText(changed)).toBeTruthy();
		expect(editor.value).toBe("one\ntwo typed");
	});

	it("counts no line ending as no other one", async () => {
		api.read.mockResolvedValue(onDisk("one\r\ntwo", "first"));
		const { editor, readAgain, user } = await open();
		await user.clear(editor);
		await user.type(editor, "one");
		api.save.mockResolvedValue({
			status: "saved",
			token: "after",
			size: 3,
			atomic: true,
		});
		await user.click(screen.getByRole("button", { name: "Save" }));
		await user.type(editor, " more");
		api.read.mockResolvedValue(onDisk("one", "later"));
		await readAgain();
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(api.save.mock.calls[1]?.[0]).toMatchObject({
			content: "one more",
			token: "later",
		});
		expect(screen.queryByText(changed)).toBeNull();
		expect(editor.value).toBe("one more");
	});

	it("keeps text typed while a save ran on top of what was saved, with no question", async () => {
		const { editor, readAgain, user } = await open();
		await user.type(editor, " typed");
		let finish: () => void = () => {};
		api.save.mockImplementationOnce(
			({ content }: { content: string }) =>
				new Promise((resolve) => {
					finish = () => {
						api.read.mockResolvedValue(onDisk(content, "after"));
						resolve({
							status: "saved",
							token: "after",
							size: content.length,
							atomic: true,
						});
					};
				}),
		);
		await user.click(screen.getByRole("button", { name: "Save" }));
		await user.type(editor, " more");
		await act(async () => finish());
		await readAgain();
		expect(screen.queryByText(changed)).toBeNull();
		expect(editor.value).toBe("one typed more");
	});

	it("loads the file as it is when the person asks for it", async () => {
		const { editor, readAgain, user } = await open();
		await user.type(editor, " typed");
		api.read.mockResolvedValue(onDisk("two"));
		await readAgain();
		await user.click(await screen.findByRole("button", { name: "Reload" }));
		await waitFor(() => expect(editor.value).toBe("two"));
		expect(screen.queryByText(changed)).toBeNull();
	});

	it("keeps the typed text when the file is no longer one the editor opens", async () => {
		const { editor, readAgain, user } = await open();
		await user.type(editor, " typed");
		api.read.mockResolvedValue({ kind: "binary", size: 3 });
		await readAgain();
		expect(await screen.findByText(changed)).toBeTruthy();
		expect(
			(screen.getByLabelText("Contents of todo.txt") as HTMLTextAreaElement)
				.value,
		).toBe("one typed");
	});
});
