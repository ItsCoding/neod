import { FOLDER_MAX_FILES } from "@neo/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { setCover } from "@/lib/signed-out";
import {
	DropZone,
	FolderTooLargeError,
	folderFromPicker,
	readDropped,
	usePasteToDrop,
} from "./DropZone";

const file = (name: string, path?: string) => {
	const f = new File(["x"], name);
	if (path) Object.defineProperty(f, "webkitRelativePath", { value: path });
	return f;
};

describe("a folder with more files than one upload takes", () => {
	const many = (n: number) =>
		Array.from({ length: n }, (_, i) => file(`f${i}`, `big/d/f${i}`));

	it("is refused whole by the picker, with a sentence that says what to do", () => {
		expect(folderFromPicker(many(FOLDER_MAX_FILES)) ?? null).not.toBeNull();
		expect(() => folderFromPicker(many(FOLDER_MAX_FILES + 1))).toThrow(
			FolderTooLargeError,
		);
		expect(() => folderFromPicker(many(FOLDER_MAX_FILES + 1))).toThrow(
			/big has more than 20,000 files.*Zip it first/,
		);
	});

	it("is refused whole when dropped, not cut short", async () => {
		const entries = Array.from({ length: FOLDER_MAX_FILES + 1 }, (_, i) => ({
			isFile: true,
			isDirectory: false,
			name: `f${i}`,
			file: (done: (f: File) => void) => done(file(`f${i}`)),
		}));
		let given = false;
		const dir = {
			isFile: false,
			isDirectory: true,
			name: "big",
			createReader: () => ({
				readEntries: (done: (e: unknown[]) => void) => {
					done(given ? [] : entries);
					given = true;
				},
			}),
		};
		const data = {
			items: [{ kind: "file", webkitGetAsEntry: () => dir }],
			files: [],
		} as unknown as DataTransfer;
		await expect(readDropped(data)).rejects.toBeInstanceOf(FolderTooLargeError);
	});

	it("tells the owner and uploads nothing when it is chosen", () => {
		const onDropped = vi.fn();
		const onError = vi.fn();
		render(
			<DropZone
				onDropped={onDropped}
				onError={onError}
				onText={async () => {}}
			/>,
		);
		fireEvent.change(screen.getByLabelText("Choose a folder"), {
			target: { files: many(FOLDER_MAX_FILES + 1) },
		});
		expect(onDropped).not.toHaveBeenCalled();
		expect(onError).toHaveBeenCalledWith(
			expect.stringMatching(/more than 20,000 files/),
		);
	});
});

/** What the Drop window installs while its history is on screen. */
function PasteListener({ onText }: { onText: (text: string) => void }) {
	usePasteToDrop({ onText, onFiles: () => {} });
	return null;
}

describe("a paste on the page", () => {
	const clipboard = (text: string) => ({
		clipboardData: { getData: () => text, files: [] },
	});

	it("is taken while nothing covers the desktop, and not while the signed-out sign-in does", () => {
		const onText = vi.fn();
		render(<PasteListener onText={onText} />);
		fireEvent.paste(document.body, clipboard("one"));
		expect(onText).toHaveBeenCalledWith("one");
		setCover("signed-out");
		try {
			fireEvent.paste(document.body, clipboard("two"));
			expect(onText).toHaveBeenCalledTimes(1);
		} finally {
			setCover(null);
		}
	});
});
