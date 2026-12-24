import type { FileCount, FileEntry, FileInfo } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import type { FilesApi } from "./client";
import { InfoDialog } from "./InfoDialog";

const file: FileEntry = {
	name: "a.txt",
	type: "file",
	size: 1500,
	mtime: 1_700_000_000_000,
	mode: 0o644,
	link: null,
};
const folder: FileEntry = { ...file, name: "docs", type: "dir", size: 4096 };
const link: FileEntry = {
	...file,
	name: "l",
	type: "symlink",
	link: { target: "../elsewhere", kind: "dir" },
};
const infoOf = (entry: FileEntry): FileInfo => ({
	...entry,
	uid: 1000,
	gid: 1000,
	owner: "user",
	group: null,
});
const counted: FileCount = {
	bytes: 1500,
	files: 3,
	folders: 1,
	unreadable: 0,
	complete: true,
};

function show(
	entry: FileEntry,
	calls: { info?: () => unknown; count?: () => unknown } = {},
) {
	const api = {
		info: vi.fn(calls.info ?? (async () => infoOf(entry))),
		count: vi.fn(calls.count ?? (async () => counted)),
		where: {},
		key: (...parts: string[]) => ["files", ...parts],
	};
	const onClose = vi.fn();
	const client = new QueryClient();
	const tree = (
		<QueryClientProvider client={client}>
			<InfoDialog
				path={`/home/user/${entry.name}`}
				entry={entry}
				api={api as unknown as FilesApi}
				onClose={onClose}
			/>
		</QueryClientProvider>
	);
	const view = render(tree);
	/** Closes the dialog and opens it again, in the same app. */
	const reopen = () => {
		view.rerender(
			<QueryClientProvider client={client}>{null}</QueryClientProvider>,
		);
		view.rerender(tree);
	};
	return { api, onClose, reopen };
}

const dialog = () => screen.getByRole("dialog", { name: "Info" });
/** The text of the row with this label. */
const value = (label: string) =>
	within(dialog()).getByText(label, { selector: "dt" }).nextElementSibling
		?.textContent;

describe("InfoDialog", () => {
	it("shows a file's details and counts nothing", async () => {
		const user = userEvent.setup();
		const { api, onClose } = show(file);
		await within(dialog()).findByText("rw-r--r-- (0644)");
		expect(value("Name")).toBe("a.txt");
		expect(value("Path")).toBe("/home/user/a.txt");
		expect(value("Type")).toBe("File");
		expect(value("Size")).toBe("1.5 kB");
		expect(value("Modified")).toMatch(/2023/);
		expect(value("Owner")).toBe("user");
		expect(value("Group")).toBe("1000");
		expect(within(dialog()).queryByText("Link target")).toBeNull();
		expect(api.info).toHaveBeenCalledWith("/home/user/a.txt");
		expect(api.count).not.toHaveBeenCalled();
		expect((await axe(dialog())).violations).toEqual([]);
		// read only: the footer has Close and nothing else
		const footer = dialog().querySelector(".dlg-f") as HTMLElement;
		expect(
			within(footer)
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["Close"]);
		await user.click(within(footer).getByRole("button", { name: "Close" }));
		expect(onClose).toHaveBeenCalled();
	});

	it("counts a folder, and says so while it does", async () => {
		let answer: (count: FileCount) => void = () => {};
		const { api } = show(folder, {
			count: () =>
				new Promise<FileCount>((resolve) => {
					answer = resolve;
				}),
		});
		await within(dialog()).findByText("Counting…");
		answer(counted);
		await within(dialog()).findByText("1.5 kB, 3 files, 1 folder");
		expect(api.count).toHaveBeenCalledWith("/home/user/docs");
	});

	it("does not count a folder again that was counted a moment ago", async () => {
		const { api, reopen } = show(folder);
		await within(dialog()).findByText("1.5 kB, 3 files, 1 folder");
		reopen();
		await within(dialog()).findByText("1.5 kB, 3 files, 1 folder");
		expect(api.count).toHaveBeenCalledTimes(1);
	});

	it("does not start a second count beside one that is still running", async () => {
		const { api, reopen } = show(folder, {
			count: () => new Promise<FileCount>(() => {}),
		});
		await within(dialog()).findByText("Counting…");
		reopen();
		await within(dialog()).findByText("Counting…");
		expect(api.count).toHaveBeenCalledTimes(1);
	});

	it('says "at least" for a count that was cut', async () => {
		show(folder, { count: async () => ({ ...counted, complete: false }) });
		await within(dialog()).findByText(/^at least 1\.5 kB/);
	});

	it("says when a folder could not be counted", async () => {
		show(folder, {
			count: () => Promise.reject(new Error("Permission denied")),
		});
		await within(dialog()).findByText("Could not be counted");
	});

	it("shows where a link points and does not count through it", async () => {
		const { api } = show(link);
		await within(dialog()).findByText("../elsewhere");
		expect(value("Type")).toBe("Link to a folder");
		expect(value("Link target")).toBe("../elsewhere");
		expect(api.count).not.toHaveBeenCalled();
	});

	it("shows why the details cannot be read", async () => {
		show(file, {
			info: () => Promise.reject(new Error("Permission denied for user")),
		});
		await within(dialog()).findByText(/Permission denied for user/);
	});
});
