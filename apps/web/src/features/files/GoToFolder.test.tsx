import type { FileEntry } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { trpcError } from "@/test/errors";
import type { FilesApi } from "./client";
import { GoToFolder } from "./GoToFolder";

const dir = (name: string): FileEntry => ({
	name,
	type: "dir",
	size: 0,
	mtime: 0,
	mode: 0o755,
	link: null,
});

const FOLDERS: Record<string, FileEntry[]> = {
	"/home/user": [
		dir("Documents"),
		dir("Downloads"),
		dir(".config"),
		{ ...dir("Dump.txt"), type: "file" },
	],
	"/home/user/Documents": [],
};

function open(
	why: (path: string) => string | undefined = () => undefined,
	down = false,
) {
	const list = vi.fn(async (path: string) => {
		const entries = FOLDERS[path];
		if (!entries) throw trpcError("Not found", "NOT_FOUND");
		return { path, entries, truncated: false };
	});
	const onGo = vi.fn();
	const onClose = vi.fn();
	render(
		<QueryClientProvider client={new QueryClient()}>
			<GoToFolder
				current="/home/user"
				home="/home/user"
				showHidden={false}
				api={
					{
						list,
						listKey: (path: string) => ["list", path],
						down: () => down,
					} as unknown as FilesApi
				}
				why={why}
				onGo={onGo}
				onClose={onClose}
			/>
		</QueryClientProvider>,
	);
	const field = screen.getByRole("combobox", { name: "Go to folder" });
	return { field, list, onGo, onClose, user: userEvent.setup() };
}

const options = () => screen.queryAllByRole("option").map((o) => o.textContent);

describe("GoToFolder", () => {
	it("goes nowhere when it was closed while the folder was still looked at", async () => {
		let answer: () => void = () => {};
		const list = vi.fn(
			(path: string) =>
				new Promise<{ path: string; entries: []; truncated: false }>(
					(resolve) => {
						answer = () => resolve({ path, entries: [], truncated: false });
					},
				),
		);
		const onGo = vi.fn();
		const view = render(
			<QueryClientProvider client={new QueryClient()}>
				<GoToFolder
					current="/home/user"
					home="/home/user"
					showHidden={false}
					api={
						{
							list,
							listKey: (path: string) => ["list", path],
							down: () => true,
						} as unknown as FilesApi
					}
					why={() => undefined}
					onGo={onGo}
					onClose={vi.fn()}
				/>
			</QueryClientProvider>,
		);
		const user = userEvent.setup();
		await user.clear(screen.getByRole("combobox", { name: "Go to folder" }));
		await user.keyboard("/home/user/Documents{Enter}");
		await waitFor(() => expect(list).toHaveBeenCalled());
		view.unmount();
		await act(async () => answer());
		expect(onGo).not.toHaveBeenCalled();
	});

	it("starts at the folder shown and offers its folders, hidden ones only when asked for", async () => {
		const { field, user } = open();
		expect((field as HTMLInputElement).value).toBe("/home/user/");
		await screen.findAllByRole("option");
		expect(options()).toEqual([
			"/home/user/Documents/",
			"/home/user/Downloads/",
		]);
		await user.type(field, ".");
		expect(options()).toEqual(["/home/user/.config/"]);
	});

	it("completes with Tab and the arrows, and goes with Enter", async () => {
		const { field, onGo, user } = open();
		await screen.findAllByRole("option");
		await user.type(field, "do{ArrowDown}{ArrowDown}{Tab}");
		expect((field as HTMLInputElement).value).toBe("/home/user/Downloads/");
		await user.clear(field);
		await user.type(field, "~/Documents{Enter}");
		expect(onGo).toHaveBeenCalledWith("/home/user/Documents");
	});

	it("says that there is no such folder and stays", async () => {
		const { field, onGo, user } = open();
		await user.clear(field);
		await user.type(field, "/nowhere{Enter}");
		expect((await screen.findByRole("alert")).textContent).toBe(
			"There is no folder at /nowhere.",
		);
		expect(onGo).not.toHaveBeenCalled();
		await user.type(field, "x");
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("does not ask a share that does not answer", async () => {
		const { field, list, user } = open((path) =>
			path.startsWith("/mnt/neo/slow") ? "The NAS does not answer" : undefined,
		);
		await user.clear(field);
		await user.type(field, "/mnt/neo/slow/{Enter}");
		expect((await screen.findByRole("alert")).textContent).toBe(
			"/mnt/neo/slow: The NAS does not answer.",
		);
		expect(list).not.toHaveBeenCalledWith("/mnt/neo/slow");
	});

	it("completes nothing by itself for a server that refused: each list is a sign-in", async () => {
		const { field, list, user } = open(undefined, true);
		await user.clear(field);
		await user.type(field, "/home/user/Documents/");
		expect(list).not.toHaveBeenCalled();
		// the person's own Enter asks
		await user.keyboard("{Enter}");
		expect(list).toHaveBeenCalledTimes(1);
	});

	it("closes on Escape", async () => {
		const { field, onClose, user } = open();
		await user.type(field, "{Escape}");
		expect(onClose).toHaveBeenCalled();
	});
});
