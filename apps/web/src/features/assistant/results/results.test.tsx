import type { ToolResultView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AskingRouter } from "@/test/asking-router";
import { trpcError } from "@/test/errors";
import { createJobWatch } from "@/test/job-watch";
import { ToolRow } from "../ToolRow";
import type { ToolView } from "../tools";

const api = vi.hoisted(() => ({ watch: vi.fn(), info: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		jobs: { watch: { subscribe: api.watch } },
		host: { info: { query: api.info } },
	},
}));

let jobs: ReturnType<typeof createJobWatch>;
beforeEach(() => {
	vi.resetAllMocks();
	jobs = createJobWatch();
	api.watch.mockImplementation(jobs.subscribe);
	api.info.mockResolvedValue({ hostname: "neo-host" });
});

const tool = (name: string, over: Partial<ToolView> = {}): ToolView => ({
	toolCallId: "t1",
	name,
	state: "ok",
	input: {},
	output: { text: "the text the model read" },
	errorText: null,
	title: null,
	...over,
});

const withView = (
	name: string,
	view: ToolResultView,
	over: Partial<ToolView> = {},
) =>
	tool(name, {
		output: { text: "the text the model read", view },
		...over,
	});

async function draw(view: ToolView, jobId?: string) {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<AskingRouter
				at="/assistant"
				page={<ToolRow view={view} jobId={jobId} />}
			/>
		</QueryClientProvider>,
	);
	await waitFor(() => expect(line()).not.toBeNull());
}

const line = () => document.querySelector("button.asst-tool") as HTMLElement;
const body = () => document.querySelector(".asst-res") as HTMLElement | null;
const openRow = () => fireEvent.click(line());

/** Text from outside, with what could change how a page reads. */
const HOSTILE = '<img src=x onerror="steal()"> \u202egnp.exe \u001b[31mred';

describe("a command", () => {
	const view: ToolResultView = {
		kind: "command",
		command: "curl -fsS http://127.0.0.1:8080/health",
		end: "exit",
		exit: 7,
		out: [HOSTILE],
		err: ["curl: (7) Failed to connect"],
		ms: 180,
	};

	it("opens by itself when it failed, with the streams apart and everything as text", async () => {
		await draw(withView("host_shell", view));
		expect(line().textContent).toContain("failed with code 7");
		expect(line()?.getAttribute("aria-expanded")).toBe("true");
		const open = body() as HTMLElement;
		expect(await within(open).findByText("on neo-host")).toBeTruthy();
		expect(open.textContent).toContain("Failed with code 7");
		expect(open.textContent).toContain("0.2 s");
		expect(open.textContent).toContain("$ curl -fsS");
		expect(open.textContent).toContain("⟨U+202E⟩gnp.exe red");
		expect(open.textContent).toContain("<img src=x");
		expect(open.querySelector("img")).toBeNull();
		expect(open.querySelector(".asst-res-err")?.textContent).toContain(
			"curl: (7)",
		);
		// which stream a line is from is said, not only coloured
		expect(open.querySelector("pre")?.textContent).toMatch(
			/Error output\s*curl: \(7\)/,
		);
		const raw = within(open).getByRole("button", { name: "Show raw" });
		expect(raw.hasAttribute("aria-pressed")).toBe(false);
	});

	it("opens its output at the newest line, under a note of what is older", async () => {
		const top = vi.fn();
		vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(900);
		vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(top);
		await draw(withView("host_shell", { ...view, cut: { lines: 10 } }));
		expect(top).toHaveBeenCalledWith(900);
		expect(body()?.querySelector("pre .asst-res-older")?.textContent).toBe(
			"10 older lines are not shown here. Show raw has all 12.",
		);
		expect(body()?.querySelector(".asst-res-cut")).toBeNull();
		vi.restoreAllMocks();
	});

	it("stays closed when it went well, and names where it ran", async () => {
		await draw(
			withView("container_exec", {
				...view,
				exit: 0,
				on: "tracker-1",
				err: [],
			}),
		);
		expect(line()?.getAttribute("aria-expanded")).toBe("false");
		openRow();
		expect(body()?.textContent).toContain("in the container tracker-1");
	});

	it("marks a command without an exit code neither done nor failed", async () => {
		await draw(withView("host_shell", { ...view, exit: null }));
		openRow();
		const badge = (body() as HTMLElement).querySelector(".badge");
		expect(badge?.textContent).toBe("Ended, no exit code");
		expect(badge?.className).toContain("badge-neutral");
	});

	it("shows the input and the result as they were under Show raw", async () => {
		await draw(
			withView("host_shell", view, {
				input: { command: "curl \u202e" },
				output: { text: "Exit code: 7\u001b[0m", view },
			}),
		);
		fireEvent.click(screen.getByRole("button", { name: "Show raw" }));
		const raw = body()?.querySelector("pre.asst-res-raw");
		expect(raw?.textContent).toContain("input\n");
		expect(raw?.textContent).toContain("⟨U+202E⟩");
		expect(raw?.textContent).toContain("⟨U+001B⟩[0m");
		fireEvent.click(screen.getByRole("button", { name: "Show result" }));
		expect(body()?.querySelector("pre.asst-res-raw")).toBeNull();
	});
});

describe("logs and files", () => {
	it("tints a line by its level and says how much is not shown", async () => {
		await draw(
			withView(
				"stack_logs",
				{
					kind: "log",
					lines: [
						"tracker | INFO  starting",
						"tracker | WARN  no cache",
						"2026-12-27T08:00:00Z ERROR could not sign in",
						"tracker | the ERROR word in a sentence further on is not a level",
					],
					cut: { lines: 196 },
				},
				{ input: { name: "tracker" } },
			),
		);
		openRow();
		const rows = [
			...(body()?.querySelectorAll(
				"pre.asst-res-term > span:not(.asst-res-older)",
			) ?? []),
		];
		expect(rows.map((row) => row.className)).toEqual([
			"",
			"is-warn",
			"is-bad",
			"",
		]);
		expect(body()?.textContent).toContain("Logs of tracker");
		// on top of the box, where the older lines would be
		expect(body()?.querySelector("pre > :first-child")?.textContent).toBe(
			"196 older lines are not shown here. Show raw has all 200.",
		);
	});

	it("numbers the lines of a file and keeps its text as it is", async () => {
		await draw(
			withView("files_read", {
				kind: "read",
				path: "tracker/compose.yaml",
				lines: [
					{ no: 4, text: "  image: <b>x</b>" },
					{ no: 5, text: "  # note" },
				],
			}),
		);
		openRow();
		const open = body() as HTMLElement;
		expect(open.textContent).toContain("tracker/compose.yaml");
		expect(open.textContent).toContain("lines 4 to 5");
		expect(
			[...open.querySelectorAll(".asst-res-ln > i")].map((n) => n.textContent),
		).toEqual(["4", "5"]);
		expect(open.textContent).toContain("<b>x</b>");
		expect(open.querySelector("code b")).toBeNull();
	});

	it("opens a change by itself and says what went and what came", async () => {
		await draw(
			withView("files_edit", {
				kind: "change",
				path: "tracker/compose.yaml",
				added: 1,
				removed: 1,
				lines: [
					{ type: "ctx", no: 7, text: "environment:" },
					{ type: "del", no: 8, text: "WORKERS: 2" },
					{ type: "add", no: 8, text: "WORKERS: 1" },
				],
				// a call stored before there were sentences for a person: what was written for the model is not drawn
				notes: ["Changed tracker/compose.yaml. Link: /docker/tracker"],
			}),
		);
		expect(line()?.getAttribute("aria-expanded")).toBe("true");
		const open = body() as HTMLElement;
		expect(open.textContent).toContain("+1");
		expect(open.textContent).toContain("-1");
		expect(open.querySelector(".asst-res-ln.is-del")?.textContent).toContain(
			"removed",
		);
		expect(open.querySelector(".asst-res-ln.is-add")?.textContent).toContain(
			"added",
		);
		expect(open.textContent).not.toContain("Changed tracker/compose.yaml.");
		expect(open.textContent).not.toContain("Link:");
		fireEvent.click(line());
		expect(line()?.getAttribute("aria-expanded")).toBe("false");
	});

	it("says of a change what neod says to a person, and links its stack", async () => {
		await draw(
			withView("stack_update", {
				kind: "change",
				path: "compose.yaml",
				added: 1,
				removed: 0,
				lines: [{ type: "add", no: 1, text: "x" }],
				said: ["Saved as a draft. It runs when you deploy it."],
				warnings: [`web: ${HOSTILE}`],
				stack: "tracker",
			}),
		);
		const open = body() as HTMLElement;
		expect(open.textContent).toContain(
			"Saved as a draft. It runs when you deploy it.",
		);
		expect(open.querySelector(".asst-res-warn")?.textContent).toContain(
			"<img src=x",
		);
		expect(open.querySelector("img")).toBeNull();
		expect(open.textContent).not.toContain("\u202e");
		expect(
			within(open)
				.getByRole("link", { name: "Open the stack" })
				.getAttribute("href"),
		).toBe("/docker/tracker");
	});
});

describe("searches", () => {
	it("links a web result only to an http address that is its site's", async () => {
		const results = [
			{ url: "https://docs.example.com/env", title: "Environment" },
			{ url: "javascript:alert(1)", title: "[Click](javascript:alert(1))" },
			{ url: "https://other.example.org/x", title: "Moved" },
		];
		await draw(
			tool("web_search", {
				input: { query: "tracker" },
				output: {
					text: "3 results",
					results,
					view: {
						kind: "web",
						hits: [
							{ title: "Environment", site: "docs.example.com" },
							{ title: "[Click](javascript:alert(1))", site: "" },
							{ title: "Moved", site: "docs.example.com" },
						],
					},
				},
			}),
		);
		openRow();
		const links = [...(body()?.querySelectorAll("a") ?? [])];
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"https://docs.example.com/env",
		]);
		expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer");
		expect(links[0]?.getAttribute("target")).toBe("_blank");
		expect(body()?.textContent).toContain("[Click](javascript:alert(1))");
	});

	it("opens a file of a stack in Files and a note in Notes", async () => {
		await draw(
			withView(
				"files_grep",
				{
					kind: "find",
					hits: [
						{ file: "compose.yaml", line: 8, text: "TOKEN: x" },
						{ file: "compose.yaml", line: 9, text: "around", around: true },
					],
				},
				{ input: { scope: { stack: "tracker" }, pattern: "TOKEN" } },
			),
		);
		openRow();
		expect(body()?.textContent).toContain(
			"1 place in 1 file in the stack tracker",
		);
		expect(
			within(body() as HTMLElement)
				.getByRole("link", { name: "Open in Files" })
				.getAttribute("href"),
		).toBe("/docker/tracker/files");
		expect(body()?.querySelector("li.is-around")?.textContent).toContain(
			"line 9",
		);
		expect(body()?.querySelector("mark")?.textContent).toBe("TOKEN");
	});

	it("links a note by its id, and nothing without one", async () => {
		await draw(
			withView("notes_search", {
				kind: "find",
				hits: [
					{ file: "Trouble log", text: "Home lab", id: "abcdefgh1234" },
					{ file: "Other", text: "", id: "../settings" },
				],
			}),
		);
		openRow();
		const links = [...(body()?.querySelectorAll("a") ?? [])];
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"/notes/abcdefgh1234",
		]);
		expect(links[0]?.textContent).toBe("Open in Notes");
	});
});

describe("a list", () => {
	const rows = Array.from({ length: 12 }, (_, i) => [
		`app-${i}`,
		i === 0 ? "restarting" : "running",
		"",
		i === 1 ? "running" : "",
	]);

	it("drops empty columns, shows ten rows and then all, and marks only the state", async () => {
		await draw(
			withView("containers_list", {
				kind: "list",
				columns: ["Name", "State", "Memory", "Note"],
				rows,
			}),
		);
		openRow();
		const open = body() as HTMLElement;
		expect(
			[...open.querySelectorAll("th")].map((th) => th.textContent),
		).toEqual(["Name", "State", "Note"]);
		expect(open.querySelectorAll("tbody tr")).toHaveLength(10);
		expect(open.querySelectorAll(".asst-res-dot")).toHaveLength(10);
		expect(open.querySelector(".asst-res-dot.is-bad")).not.toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Show all 12" }));
		expect(open.querySelectorAll("tbody tr")).toHaveLength(12);
		fireEvent.click(screen.getByRole("button", { name: "Show 10" }));
		expect(open.querySelectorAll("tbody tr")).toHaveLength(10);
	});
});

describe("a job", () => {
	const running: ToolResultView = {
		kind: "job",
		state: "running",
		id: "abcdefgh1234",
		steps: [
			{ label: "Check the compose file", state: "done" },
			{ label: "Pull the image", state: "running" },
		],
	};

	it("is followed while it runs, open, and says what became of it", async () => {
		await draw(
			withView("stack_deploy", running, { input: { name: "tracker" } }),
		);
		expect(line().textContent).toContain("running, step 2 of 2");
		// open once the job is seen running, not for what was stored
		expect(line()?.getAttribute("aria-expanded")).toBe("false");
		act(() =>
			jobs.emit("abcdefgh1234", {
				state: "running",
				steps: [
					{ label: "Check the compose file", state: "done" },
					{ label: "Pull the image", state: "running" },
				],
			}),
		);
		expect(line()?.getAttribute("aria-expanded")).toBe("true");
		act(() =>
			jobs.emit("abcdefgh1234", {
				state: "succeeded",
				steps: [
					{ label: "Check the compose file", state: "done" },
					{ label: "Pull the image", state: "done" },
				],
			}),
		);
		expect(line().textContent).toContain("done");
		expect(line().textContent).not.toContain("running");
		expect(
			within(body() as HTMLElement)
				.getByRole("link", { name: /Open the job/ })
				.getAttribute("href"),
		).toBe("/settings/about?job=abcdefgh1234");
	});

	it("says what neod says of it, links only a web address, and drops a sentence the job has passed", async () => {
		await draw(
			withView("app_release", {
				...running,
				said: ["It goes on in the background."],
				address: "javascript:alert(1)",
				stack: "tracker",
			}),
		);
		openRow();
		const open = () => body() as HTMLElement;
		expect(open().textContent).toContain("It goes on in the background.");
		expect(
			within(open())
				.getAllByRole("link")
				.map((link) => link.getAttribute("href")),
		).toEqual(["/settings/about?job=abcdefgh1234", "/docker/tracker"]);
		expect(open().textContent).not.toContain("javascript:");
		act(() =>
			jobs.emit("abcdefgh1234", {
				state: "succeeded",
				steps: [{ label: "Pull the image", state: "done" }],
			}),
		);
		expect(open().textContent).not.toContain("It goes on in the background.");
		expect(
			within(open()).getByRole("link", { name: "Open the stack" }),
		).toBeTruthy();
	});

	it("links the address of what a job made", async () => {
		await draw(
			withView("app_release", {
				kind: "job",
				state: "done",
				steps: [],
				said: ["It is live, behind the neod sign-in."],
				address: "https://hello.example.com",
			}),
		);
		openRow();
		const link = within(body() as HTMLElement).getByRole("link", {
			name: "https://hello.example.com",
		});
		expect(link.getAttribute("href")).toBe("https://hello.example.com");
		expect(link.getAttribute("rel")).toBe("noopener noreferrer");
	});

	it("says of a job that cannot be followed that it was running when the answer came", async () => {
		await draw(withView("stack_deploy", running));
		act(() => jobs.fail("abcdefgh1234", new Error("the link broke")));
		expect(line().textContent).toContain("was running when the answer came");
		expect(line().querySelector(".is-spin, .spin")).toBeNull();
	});

	it("says of a job neod has forgotten just that, and spins nothing", async () => {
		await draw(withView("stack_deploy", running));
		act(() => jobs.fail("abcdefgh1234", trpcError("No such job", "NOT_FOUND")));
		expect(line().textContent).toContain("neod no longer has this job");
		expect(line().querySelector(".is-spin, .spin")).toBeNull();
		openRow();
		expect(body()?.textContent).toContain("neod no longer has this job");
		expect(body()?.textContent).not.toContain("Running");
		expect(body()?.querySelector("a")).toBeNull();
	});

	it("is followed by its id while the call still waits for it", async () => {
		await draw(
			tool("stack_deploy", {
				state: "running",
				input: { name: "tracker" },
				output: undefined,
			}),
			"abcdefgh1234",
		);
		expect(line().textContent).toContain("working");
		act(() =>
			jobs.emit("abcdefgh1234", {
				state: "running",
				progress: 45,
				steps: [{ label: "Pull the image", state: "running" }],
			}),
		);
		expect(line().textContent).toContain("running, step 1 of 1");
		expect(body()?.textContent).toContain("Pull the image");
		expect(
			body()
				?.querySelector('[role="progressbar"]')
				?.getAttribute("aria-valuenow"),
		).toBe("45");
	});
});

describe("names and values", () => {
	it("folds what is nested below a section", async () => {
		await draw(
			withView("host_status", {
				kind: "pairs",
				pairs: [
					{ name: "State", value: "running" },
					{
						name: "Services",
						pairs: [
							{
								name: "web",
								pairs: [
									{ name: "image", value: "nginx" },
									{ name: "memory", value: "1 GB" },
								],
							},
						],
					},
				],
			}),
		);
		openRow();
		const folds = [...(body()?.querySelectorAll("details") ?? [])];
		expect(folds.map((d) => d.querySelector("summary")?.textContent)).toEqual([
			"1 value",
			"2 values",
		]);
		expect(folds.map((d) => d.open)).toEqual([true, false]);
	});
});

describe("a call without a view", () => {
	it("keeps the plain row, with characters that would turn the text shown", async () => {
		await draw(
			tool("machine_exec", {
				input: { machine: "dev\u202e" },
				output: { text: "ran \u202e" },
			}),
		);
		expect(line()?.getAttribute("aria-expanded")).toBe("false");
		expect(line().textContent).toContain("⟨U+202E⟩");
		openRow();
		expect(body()).toBeNull();
		expect(document.querySelector(".asst-tx")?.textContent).toContain(
			"⟨U+202E⟩",
		);
	});
});
