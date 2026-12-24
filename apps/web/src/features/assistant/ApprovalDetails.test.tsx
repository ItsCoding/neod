import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ApprovalCard } from "./ApprovalCard";
import { ApprovalDetails, parseFileCall } from "./ApprovalDetails";
import type { ApprovalView } from "./tools";

const STACK = { stack: "web" };
const PROJECT = { imageProject: "hello" };

function show(tool: string, input: unknown) {
	const call = parseFileCall(tool, input);
	if (!call) throw new Error("expected the input to be understood");
	return render(<ApprovalDetails call={call} />);
}

describe("files_edit", () => {
	it("shows the path, the scope and a diff of the old text against the new one", () => {
		const { container } = show("files_edit", {
			scope: PROJECT,
			path: "docker/Dockerfile",
			oldString: "FROM debian:13-slim\nRUN apt-get update",
			newString: "FROM alpine:3.20\nRUN apt-get update",
		});
		expect(screen.getByText("docker/Dockerfile")).toBeTruthy();
		expect(screen.getByText(/image project hello/)).toBeTruthy();
		const removed = container.querySelectorAll(".dkr-dl2.is-del code");
		const added = container.querySelectorAll(".dkr-dl2.is-add code");
		expect([...removed].map((e) => e.textContent)).toEqual([
			"FROM debian:13-slim",
		]);
		expect([...added].map((e) => e.textContent)).toEqual(["FROM alpine:3.20"]);
		expect(screen.queryByText(/every occurrence/)).toBeNull();
	});

	it("says it changes every occurrence when replaceAll is set", () => {
		show("files_edit", {
			scope: STACK,
			path: "a.txt",
			oldString: "x",
			newString: "y",
			replaceAll: true,
		});
		expect(screen.getByText(/every occurrence/)).toBeTruthy();
	});

	it("does not draw a table for a very large edit: it says how many lines go and come", () => {
		const big = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
		const { container } = show("files_edit", {
			scope: STACK,
			path: "big.txt",
			oldString: big,
			newString: `${big}\nmore`,
		});
		expect(container.querySelector(".dkr-diff")).toBeNull();
		expect(screen.getByText(/2000 lines/)).toBeTruthy();
		expect(screen.getByText(/2001 lines/)).toBeTruthy();
	});
});

describe("files_write", () => {
	it("shows the path, the scope, the size in bytes of the UTF-8 text and its first 20 lines", () => {
		const content = Array.from({ length: 30 }, (_, i) => `row ${i + 1} é`).join(
			"\n",
		);
		const { container } = show("files_write", {
			scope: STACK,
			path: "sub/new.txt",
			content,
		});
		expect(screen.getByText("sub/new.txt")).toBeTruthy();
		expect(screen.getByText(/stack web/)).toBeTruthy();
		const bytes = new TextEncoder().encode(content).length;
		expect(screen.getByText(new RegExp(`${bytes} bytes`))).toBeTruthy();
		const text = container.querySelector("pre")?.textContent ?? "";
		expect(text).toContain("row 1 é");
		expect(text).toContain("row 20 é");
		expect(text).not.toContain("row 21 é");
		expect(screen.getByText(/10 more lines/)).toBeTruthy();
	});

	it("a short text is shown whole, an empty one says so", () => {
		const { container, unmount } = show("files_write", {
			scope: STACK,
			path: "a.txt",
			content: "one\ntwo\n",
		});
		expect(container.querySelector("pre")?.textContent).toContain("two");
		expect(screen.queryByText(/more line/)).toBeNull();
		unmount();
		show("files_write", { scope: STACK, path: "empty.txt", content: "" });
		expect(screen.getByText(/0 bytes/)).toBeTruthy();
	});
});

describe("files_delete", () => {
	it("lists every path, and says when a folder goes with everything inside", () => {
		const { rerender } = show("files_delete", {
			scope: STACK,
			paths: ["a.txt", "old/b.txt"],
		});
		expect(screen.getByText("a.txt")).toBeTruthy();
		expect(screen.getByText("old/b.txt")).toBeTruthy();
		expect(screen.queryByText(/everything inside/)).toBeNull();
		const call = parseFileCall("files_delete", {
			scope: STACK,
			paths: ["old"],
			recursive: true,
		});
		if (!call) throw new Error("expected a call");
		rerender(<ApprovalDetails call={call} />);
		expect(screen.getByText(/with everything inside/)).toBeTruthy();
	});
});

describe("files_move", () => {
	it("shows from and to", () => {
		show("files_move", { scope: PROJECT, from: "a.txt", to: "src/b.txt" });
		expect(screen.getByText("a.txt")).toBeTruthy();
		expect(screen.getByText("src/b.txt")).toBeTruthy();
		expect(screen.getByText(/image project hello/)).toBeTruthy();
	});
});

describe("files_mkdir", () => {
	it("shows the folder", () => {
		show("files_mkdir", { scope: STACK, path: "data/sub" });
		expect(screen.getByText("data/sub")).toBeTruthy();
	});
});

describe("files_extract", () => {
	it("shows the zip and where it goes; replace carries a warning, ask and skip do not", () => {
		const { unmount } = show("files_extract", {
			scope: PROJECT,
			path: "site.zip",
			target: "folder",
			onConflict: "replace",
		});
		expect(screen.getByText("site.zip")).toBeTruthy();
		expect(screen.getByText(/new folder named like the zip/)).toBeTruthy();
		expect(screen.getByText("Existing files will be replaced")).toBeTruthy();
		unmount();
		show("files_extract", {
			scope: PROJECT,
			path: "sub/site.zip",
			target: "here",
			onConflict: "skip",
			removeZip: true,
		});
		expect(screen.getByText(/folder the zip is in/)).toBeTruthy();
		expect(screen.queryByText("Existing files will be replaced")).toBeNull();
		expect(screen.getByText(/zip is deleted afterwards/)).toBeTruthy();
		expect(screen.getByText(/existing files are kept/i)).toBeTruthy();
	});
});

describe("live data", () => {
	it("any call with liveData shows the warning, one without does not", () => {
		const { unmount } = show("files_write", {
			scope: STACK,
			path: "data/x",
			content: "x",
			liveData: true,
		});
		expect(
			screen.getByText("This changes live data of a running service"),
		).toBeTruthy();
		unmount();
		show("files_write", { scope: STACK, path: "x", content: "x" });
		expect(screen.queryByText(/live data/)).toBeNull();
	});

	it("also on a delete, a move and an extract", () => {
		for (const [tool, input] of [
			["files_delete", { scope: STACK, paths: ["data"], liveData: true }],
			["files_move", { scope: STACK, from: "a", to: "b", liveData: true }],
			[
				"files_extract",
				{ scope: STACK, path: "a.zip", target: "here", liveData: true },
			],
		] as const) {
			const { unmount } = show(tool, input);
			expect(screen.getByText(/changes live data/)).toBeTruthy();
			unmount();
		}
	});
});

describe("input that is not understood", () => {
	it("gives no call, so the card keeps its summary and input", () => {
		for (const [tool, input] of [
			["files_edit", { scope: STACK, path: "a" }],
			["files_edit", "not an object"],
			["files_edit", null],
			["files_write", { scope: { stack: 5 }, path: "a", content: "x" }],
			["files_write", { scope: { path: "/etc" }, path: "a", content: "x" }],
			["files_write", { scope: STACK, path: "a", content: 5 }],
			["files_delete", { scope: STACK, paths: "a" }],
			["files_delete", { scope: STACK, paths: [1, 2] }],
			["files_move", { scope: STACK, from: "a" }],
			["files_extract", { scope: STACK, path: "a.zip", target: "sideways" }],
			[
				"files_write",
				{ scope: STACK, path: "a", content: "x", liveData: "yes" },
			],
			["some_other_tool", { scope: STACK, path: "a", content: "x" }],
		] as const) {
			expect(
				parseFileCall(tool, input),
				`${tool} ${JSON.stringify(input)}`,
			).toBeNull();
		}
	});
});

const view = (patch: Partial<ApprovalView> = {}): ApprovalView => ({
	approvalId: "a1",
	toolCallId: "a1",
	tool: "files_edit",
	status: "wait",
	title: "Edit Dockerfile in image project hello",
	command: null,
	details: '{\n  "scope": 5\n}',
	machine: null,
	risk: "safe",
	canGrant: false,
	web: null,
	canGrantWeb: false,
	lines: null,
	output: null,
	failure: null,
	...patch,
});

describe("the approval card", () => {
	it("draws the diff of a files_edit instead of the input's JSON", () => {
		const { container } = render(
			<ApprovalCard
				view={view({
					input: {
						scope: PROJECT,
						path: "Dockerfile",
						oldString: "FROM debian",
						newString: "FROM alpine",
					},
				})}
				access={{ kind: "actionable" }}
				onAnswer={async () => undefined}
			/>,
		);
		expect(container.querySelectorAll(".dkr-dl2.is-add").length).toBe(1);
		expect(screen.queryByText(/"oldString"/)).toBeNull();
		expect(
			within(container).getByRole("button", { name: "Allow" }),
		).toBeTruthy();
	});

	it("falls back to the summary and the input for input it does not understand", () => {
		const { container } = render(
			<ApprovalCard
				view={view({ input: { scope: 5 } })}
				access={{ kind: "actionable" }}
				onAnswer={async () => undefined}
			/>,
		);
		expect(
			screen.getByText("Edit Dockerfile in image project hello"),
		).toBeTruthy();
		expect(container.querySelector("pre.asst-cmd")?.textContent).toContain(
			'"scope": 5',
		);
		expect(container.querySelector(".dkr-diff")).toBeNull();
	});

	it("leaves the card of any other tool as it was", () => {
		const { container } = render(
			<ApprovalCard
				view={view({
					tool: "stack_delete",
					title: "Delete web",
					details: '{\n  "name": "web"\n}',
					input: { name: "web", scope: PROJECT },
				})}
				access={{ kind: "actionable" }}
				onAnswer={async () => undefined}
			/>,
		);
		expect(container.querySelector("pre.asst-cmd")?.textContent).toContain(
			'"name": "web"',
		);
	});

	it("shows the live data warning on the card of a call that asks because of it", () => {
		render(
			<ApprovalCard
				view={view({
					tool: "files_write",
					risk: "always",
					input: { scope: STACK, path: "data/x", content: "x", liveData: true },
				})}
				access={{ kind: "actionable" }}
				onAnswer={async () => undefined}
			/>,
		);
		expect(
			screen.getByText("This changes live data of a running service"),
		).toBeTruthy();
	});
});
