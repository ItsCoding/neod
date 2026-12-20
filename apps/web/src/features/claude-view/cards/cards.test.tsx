import type { PatchHunk, ToolCallItem, ToolResultView } from "@neo/server";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { diffFromStrings } from "./Diff";
import { statusOf, ToolCard } from "./ToolCard";

const lines = (n: number) =>
	Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

function call(
	name: string,
	input: unknown,
	result?: {
		text?: string;
		view?: ToolResultView;
		isError?: boolean;
		images?: number;
		persisted?: string;
		permission?: {
			decision: "accept" | "reject";
			source?: string;
			reasonType?: string;
		};
	},
	over: Partial<ToolCallItem> = {},
): ToolCallItem {
	return {
		id: "toolu_1",
		at: "t",
		lane: "main",
		kind: "tool-call",
		messageId: "m",
		name,
		input,
		status: result ? (result.isError ? "error" : "done") : "running",
		...(result
			? {
					result: {
						at: "t",
						text: result.text ?? "",
						isError: result.isError ?? false,
						truncated: false,
						images: result.images ?? 0,
						...(result.view ? { view: result.view } : {}),
						...(result.persisted ? { persisted: result.persisted } : {}),
						...(result.permission ? { permission: result.permission } : {}),
					},
				}
			: {}),
		...over,
	};
}

const bash = (view?: ToolResultView, text = "out") =>
	call(
		"Bash",
		{ command: "ls -la\npwd", description: "List the files" },
		{ text, ...(view ? { view } : {}) },
	);

const open = (name: RegExp | string) =>
	fireEvent.click(screen.getByRole("button", { name }));

describe("Bash", () => {
	it("shows the command, a status chip, stdout folded to 12 lines and stderr apart", () => {
		render(
			<ToolCard
				item={bash({ stdout: lines(30), stderr: "warn" })}
				live={false}
			/>,
		);
		const header = screen.getByRole("button", { name: /\$ ls -la/ });
		expect(header.textContent).toContain("ok");
		fireEvent.click(header);
		expect(screen.getByText(/Show all 30 lines/)).toBeTruthy();
		expect(screen.getByText("warn")).toBeTruthy();
		expect(screen.getByText("List the files")).toBeTruthy();
		expect(screen.queryByText("line 13")).toBeNull();
		fireEvent.click(screen.getByText(/Show all 30 lines/));
		expect(screen.getByText(/line 30/)).toBeTruthy();
	});

	it("works from input and content alone", () => {
		render(
			<ToolCard item={bash(undefined, "plain result text")} live={false} />,
		);
		open(/\$ ls -la/);
		expect(screen.getByText("plain result text")).toBeTruthy();
	});

	it("says error, interrupted, background and no output", () => {
		const header = (item: ToolCallItem) => {
			const { unmount } = render(<ToolCard item={item} live={false} />);
			const text = screen.getByRole("button").textContent ?? "";
			unmount();
			return text;
		};
		expect(
			header(call("Bash", { command: "x" }, { text: "boom", isError: true })),
		).toContain("error");
		expect(header(bash({ interrupted: true }))).toContain("interrupted");
		expect(
			header(
				call(
					"Bash",
					{ command: "x", run_in_background: true },
					{ text: "started", view: { backgroundTaskId: "b1" } },
				),
			),
		).toContain("background");
		expect(
			header(
				call(
					"Bash",
					{ command: "x" },
					{ text: "", view: { noOutputExpected: true } },
				),
			),
		).toContain("no output");
	});
});

describe("status", () => {
	it("a running call shows running only while the turn is live", () => {
		const running = call("Bash", { command: "sleep 9" });
		expect(statusOf(running, true)).toBe("running");
		expect(statusOf(running, false)).toBe("no result");
		expect(statusOf(bash(), true)).toBe("ok");
		expect(
			statusOf(call("Bash", { command: "x" }, { isError: true }), false),
		).toBe("failed");
	});
});

describe("Edit and Write", () => {
	const hunks: PatchHunk[] = [
		{
			oldStart: 1,
			oldLines: 3,
			newStart: 1,
			newLines: 3,
			lines: [" a", "-b", "+c"],
		},
	];

	it("Edit renders the structured patch, else a diff of old and new", () => {
		const input = { file_path: "/w/a.ts", old_string: "b", new_string: "c" };
		const { container, unmount } = render(
			<ToolCard
				item={call("Edit", input, {
					view: {
						structuredPatch: hunks,
						userModified: true,
						replaceAll: true,
					},
				})}
				live={false}
			/>,
		);
		open(/\/w\/a\.ts/);
		expect(container.querySelector(".cv-dl.is-del")?.textContent).toContain(
			"b",
		);
		expect(container.querySelector(".cv-dl.is-add")?.textContent).toContain(
			"c",
		);
		expect(screen.getByText("changed by you")).toBeTruthy();
		expect(screen.getByText("replace all")).toBeTruthy();
		unmount();
		const second = render(
			<ToolCard item={call("Edit", input, { text: "ok" })} live={false} />,
		);
		open(/\/w\/a\.ts/);
		expect(
			second.container.querySelector(".cv-dl.is-del .cv-dt")?.textContent,
		).toBe("-b");
		expect(
			second.container.querySelector(".cv-dl.is-add .cv-dt")?.textContent,
		).toBe("+c");
		expect(screen.queryByText("changed by you")).toBeNull();
	});

	it("Edit says how many lines changed", () => {
		render(
			<ToolCard
				item={call(
					"Edit",
					{ file_path: "/w/a.ts", old_string: "b", new_string: "c" },
					{ view: { structuredPatch: hunks } },
				)}
				live={false}
			/>,
		);
		expect(screen.getByRole("button").textContent).toContain("+1 -1");
	});

	it("Write says created or updated and shows the first lines of a new file", () => {
		const created = call(
			"Write",
			{ file_path: "/w/n.ts", content: lines(30) },
			{ text: "ok", view: { writeType: "create", structuredPatch: [] } },
		);
		const { unmount } = render(<ToolCard item={created} live={false} />);
		expect(screen.getByRole("button").textContent).toContain("created");
		open(/\/w\/n\.ts/);
		expect(screen.getByText(/Show all 30 lines/)).toBeTruthy();
		expect(screen.queryByText("line 13")).toBeNull();
		unmount();
		const { container } = render(
			<ToolCard
				item={call(
					"Write",
					{ file_path: "/w/n.ts", content: "x" },
					{
						view: {
							writeType: "update",
							structuredPatch: [
								{
									oldStart: 1,
									oldLines: 1,
									newStart: 1,
									newLines: 1,
									lines: ["-a", "+b"],
								},
							],
						},
					},
				)}
				live={false}
			/>,
		);
		expect(screen.getByRole("button").textContent).toContain("updated");
		open(/\/w\/n\.ts/);
		expect(container.querySelector(".cv-dl.is-add")).not.toBeNull();
	});

	it("diffFromStrings makes one hunk of removed then added lines", () => {
		expect(diffFromStrings("a\nb", "c")).toEqual([
			{
				oldStart: 1,
				oldLines: 2,
				newStart: 1,
				newLines: 1,
				lines: ["-a", "-b", "+c"],
			},
		]);
	});
});

describe("Read, Grep and Glob", () => {
	it("Read shows the line range and an image chip", () => {
		render(
			<ToolCard
				item={call(
					"Read",
					{ file_path: "/w/a.ts" },
					{
						text: "1→x",
						images: 1,
						view: {
							file: {
								filePath: "/w/a.ts",
								startLine: 1,
								numLines: 20,
								totalLines: 300,
							},
						},
					},
				)}
				live={false}
			/>,
		);
		expect(screen.getByRole("button").textContent).toContain("20 of 300 lines");
		expect(screen.getByText("1 image not shown")).toBeTruthy();
	});

	it("Read of an image says image", () => {
		render(
			<ToolCard
				item={call(
					"Read",
					{ file_path: "/w/p.png" },
					{
						images: 1,
						view: {
							file: { image: { type: "image/png", width: 8, height: 6 } },
						},
					},
				)}
				live={false}
			/>,
		);
		expect(screen.getByRole("button").textContent).toContain("image");
	});

	it("Grep and Glob list their results folded", () => {
		const grep = render(
			<ToolCard
				item={call(
					"Grep",
					{ pattern: "foo" },
					{ text: "/w/a.ts:3:foo bar\n/w/b.ts:9:foo", view: { numFiles: 3 } },
				)}
				live={false}
			/>,
		);
		expect(screen.getByRole("button").textContent).toContain("3 files");
		open(/foo/);
		expect(grep.container.textContent).toContain("/w/a.ts");
		expect(grep.container.textContent).toContain("3:foo bar");
		grep.unmount();
		const paths = Array.from({ length: 30 }, (_, i) => `/w/f${i}.ts`);
		render(
			<ToolCard
				item={call(
					"Glob",
					{ pattern: "**/*.ts" },
					{ text: paths.join("\n"), view: { filenames: paths, numFiles: 30 } },
				)}
				live={false}
			/>,
		);
		expect(screen.getByRole("button").textContent).toContain("30 paths");
		open(/\*\*\/\*\.ts/);
		expect(screen.getByText("/w/f19.ts", { exact: false })).toBeTruthy();
		expect(screen.queryByText("/w/f20.ts", { exact: false })).toBeNull();
		expect(screen.getByText(/Show all 30/)).toBeTruthy();
	});
});

describe("MCP, unknown and malformed", () => {
	it("an MCP call shows server and tool and its input as collapsed JSON", () => {
		const { container } = render(
			<ToolCard
				item={call("mcp__neo__notify", { title: "hi" }, { text: "sent" })}
				live={false}
			/>,
		);
		expect(screen.getByRole("button").textContent).toContain("neo · notify");
		open(/neo · notify/);
		const details = container.querySelector("details");
		expect(details).not.toBeNull();
		expect(details?.open).toBe(false);
		expect(details?.textContent).toContain('"title": "hi"');
		expect(screen.getByText("sent")).toBeTruthy();
	});

	it("an unknown tool shows its name, JSON input and the result", () => {
		const { container } = render(
			<ToolCard
				item={call("FutureTool", { a: 1 }, { text: "result text" })}
				live={false}
			/>,
		);
		expect(screen.getByRole("button").textContent).toContain("FutureTool");
		open(/FutureTool/);
		expect(container.querySelector("details")?.textContent).toContain('"a": 1');
		expect(screen.getByText("result text")).toBeTruthy();
	});

	it("a malformed input falls back to the generic card instead of failing", () => {
		const { container } = render(
			<ToolCard
				item={call("Bash", "not-an-object", { text: "x" })}
				live={false}
			/>,
		);
		expect(screen.getByRole("button").textContent).toContain("Bash");
		open(/Bash/);
		expect(container.querySelector("details")).not.toBeNull();
	});

	it("an orphan result is shown as a result without a call", () => {
		const orphan = call("", null, { text: "late result" }, {
			orphan: true,
		} as Partial<ToolCallItem>);
		render(<ToolCard item={orphan} live={false} />);
		open(/result/i);
		expect(screen.getByText("late result")).toBeTruthy();
	});
});

describe("oversize lines", () => {
	it("an oversize call says it is too large and shows no body", () => {
		const item = call(
			"Write",
			null,
			{ text: "ok" },
			{ oversize: { bytes: 5_000_000 } },
		);
		render(<ToolCard item={item} live={false} />);
		expect(screen.getByText("input too large to show (4.8 MB)")).toBeTruthy();
		// no body to open
		expect(screen.queryByRole("button", { expanded: false })).toBeNull();
	});

	it("an oversize result says so, and sizes under 1 MB are in KB", () => {
		const item = call("Bash", { command: "x" }, { text: "" });
		if (item.result) item.result.oversize = { bytes: 600_000 };
		render(<ToolCard item={item} live={false} />);
		expect(
			screen.getByText("output too large to show (585.9 KB)"),
		).toBeTruthy();
	});
});

describe("chips and safety", () => {
	it("shows the permission, persisted-output and image chips", () => {
		const { unmount } = render(
			<ToolCard
				item={call(
					"Bash",
					{ command: "x" },
					{
						text: "o",
						permission: {
							decision: "accept",
							source: "hook",
							reasonType: "hook",
						},
						persisted: "15.8KB",
						images: 2,
					},
				)}
				live={false}
			/>,
		);
		expect(screen.getByText("allowed by hook")).toBeTruthy();
		expect(screen.getByText("large output saved (15.8KB)")).toBeTruthy();
		expect(screen.getByText("2 images not shown")).toBeTruthy();
		unmount();
		render(
			<ToolCard
				item={call(
					"Bash",
					{ command: "x" },
					{
						text: "o",
						permission: { decision: "reject", source: "user_temporary" },
					},
				)}
				live={false}
			/>,
		);
		expect(screen.getByText("denied")).toBeTruthy();
	});

	it("names how an allowed call was decided", () => {
		const chip = (permission: {
			decision: "accept";
			source?: string;
			reasonType?: string;
		}) => {
			const { unmount } = render(
				<ToolCard
					item={call("Bash", { command: "x" }, { text: "o", permission })}
					live={false}
				/>,
			);
			const found = screen.getByText(/^allowed by/).textContent;
			unmount();
			return found;
		};
		expect(
			chip({ decision: "accept", source: "config", reasonType: "mode" }),
		).toBe("allowed by mode");
		expect(
			chip({ decision: "accept", source: "config", reasonType: "rule" }),
		).toBe("allowed by rule");
		expect(
			chip({ decision: "accept", source: "config", reasonType: "classifier" }),
		).toBe("allowed by classifier");
		expect(chip({ decision: "accept", source: "user_temporary" })).toBe(
			"allowed by you",
		);
	});

	it("never renders tool output as HTML", () => {
		const { container } = render(
			<ToolCard
				item={bash({ stdout: "<img src=x onerror=alert(1)>" })}
				live={false}
			/>,
		);
		open(/\$ ls/);
		expect(container.querySelector("img")).toBeNull();
		expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
	});
});
