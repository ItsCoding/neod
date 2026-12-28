import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import type { UIMessage } from "ai";
import type { ComponentProps, ReactElement } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { AskingRouter } from "@/test/asking-router";
import { createJobWatch } from "@/test/job-watch";
import { Thread } from "./Thread";

const { watch } = vi.hoisted(() => ({ watch: vi.fn() }));
vi.mock("@/lib/trpc", async (actual) => {
	const real = await actual<typeof import("@/lib/trpc")>();
	return {
		...real,
		trpcClient: { jobs: { watch: { subscribe: watch } } },
	};
});

// The thread draws a live message (the AI SDK's parts of a running turn) the way it draws the stored message of the same turn.

// jsdom has no ResizeObserver; the thread's scroll-follower uses one.
beforeAll(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
});

const SENTENCE = 'There is no machine named "web01".';
const card = (stepNo: number, label: string, shotId: string | null = null) => ({
	type: "data-step",
	data: { stepNo, machine: "web01", shotId, x: null, y: null, label },
});

function draw(parts: unknown[]) {
	const message = {
		id: "m1",
		role: "assistant",
		parts,
	} as unknown as UIMessage;
	return render(
		<Thread
			chatId="c1"
			messages={[message]}
			notices={[]}
			state="running"
			streaming={true}
			pending={[]}
			access={{ kind: "actionable" }}
			shotUrl={() => undefined}
			loading={false}
			onSuggest={() => {}}
			onAnswer={async () => {}}
		/>,
	);
}

describe("the thread of a running turn", () => {
	it("draws one card for a step that has the tool's card and the stored one", () => {
		draw([
			{ type: "step-start" },
			{
				type: "tool-machine_use",
				toolCallId: "t1",
				state: "output-available",
				input: { machine: "web01" },
				output: { text: "ok" },
			},
			card(4, "Use web01"),
			card(1, "Use web01"),
		]);
		const cards = document.querySelectorAll("figure.asst-step");
		expect(cards).toHaveLength(1);
		expect(cards[0]?.querySelector(".asst-sn")?.textContent).toBe("1");
	});

	it("shows the sentence of a failed call while the step is running", () => {
		draw([
			{ type: "step-start" },
			{
				type: "tool-machine_use",
				toolCallId: "t1",
				state: "output-available",
				input: { machine: "web01" },
				output: { text: SENTENCE, failed: true },
			},
		]);
		expect(
			screen.getByRole("button", { name: /Use machine/ }).textContent,
		).toContain(SENTENCE);
	});
});

describe("the thread of an answer that used the web", () => {
	const web = [
		{
			type: "tool-web_search",
			toolCallId: "s1",
			providerExecuted: true,
			state: "output-available",
			outcome: "ran",
			input: { query: "nginx 1.27 release notes" },
			output: {
				text: "2 results",
				results: [{ url: "https://a.example/" }, { url: "https://b.example/" }],
			},
		},
		{
			type: "tool-web_fetch",
			toolCallId: "f1",
			providerExecuted: true,
			state: "output-error",
			outcome: "failed",
			input: { url: "https://nginx.org/en/CHANGES" },
			errorText: "Fetch failed: url_not_accessible",
		},
		{ type: "text", text: "nginx 1.27 changes the default ciphers." },
		{
			type: "source-url",
			sourceId: "x1",
			url: "https://nginx.org/en/CHANGES",
			title: "nginx changes",
		},
	];

	it("shows each search and fetch as a collapsed row, and the cited pages as numbered links", () => {
		draw(web);
		expect(screen.getByText("Search on the web")).toBeTruthy();
		expect(screen.getByText("nginx 1.27 release notes")).toBeTruthy();
		expect(screen.getByText("2 results")).toBeTruthy();
		expect(screen.getByText("Read page")).toBeTruthy();
		expect(screen.getByText("Fetch failed: url_not_accessible")).toBeTruthy();
		// collapsed: no detail text until a row is opened
		expect(document.querySelector(".asst-tx")).toBeNull();
		const links = screen.getAllByRole("link");
		expect(links).toHaveLength(1);
		expect(links[0]?.textContent).toBe("1nginx.org");
		expect(links[0]?.getAttribute("href")).toBe("https://nginx.org/en/CHANGES");
	});
});

describe("the copy button of an answer", () => {
	const turn = (id: string, text: string) =>
		({
			id,
			role: "assistant",
			parts: [{ type: "text", text }],
		}) as unknown as UIMessage;

	function drawStored(messages: UIMessage[], streaming: boolean) {
		return render(
			<Thread
				chatId="c1"
				messages={messages}
				notices={[]}
				state="idle"
				streaming={streaming}
				pending={[]}
				access={{ kind: "actionable" }}
				shotUrl={() => undefined}
				loading={false}
				onSuggest={() => {}}
				onAnswer={async () => {}}
			/>,
		);
	}

	it("is on every stored answer", () => {
		drawStored([turn("a1", "First."), turn("a2", "Second.")], false);
		expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(2);
	});

	it("is only under what the Assistant wrote, not under a run's calls", () => {
		const called = {
			id: "a2",
			role: "assistant",
			parts: [
				{
					type: "tool-host_status",
					toolCallId: "t1",
					state: "output-available",
					input: {},
					output: { text: "fine" },
				},
			],
		} as unknown as UIMessage;
		drawStored([turn("a1", "First."), called], false);
		expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(1);
	});

	it("is not on the answer that is still streaming", () => {
		drawStored([turn("a1", "First."), turn("a2", "Second, so far")], true);
		expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(1);
	});
});

describe("a host command that ran", () => {
	it("shows what came of it inside its card, with the command once", () => {
		render(
			<QueryClientProvider client={new QueryClient()}>
				<Thread
					chatId="c1"
					messages={[
						{
							id: "m1",
							role: "assistant",
							parts: [
								{
									type: "tool-host_shell",
									toolCallId: "t1",
									state: "output-available",
									input: { command: "uptime" },
									output: {
										text: "Exit code: 0",
										view: {
											kind: "command",
											command: "uptime",
											end: "exit",
											exit: 0,
											out: ["up 3 days"],
											err: [],
										},
									},
								},
							],
						} as unknown as UIMessage,
					]}
					notices={[]}
					state="idle"
					streaming={false}
					pending={[]}
					access={{ kind: "actionable" }}
					shotUrl={() => undefined}
					loading={false}
					onSuggest={() => {}}
					onAnswer={async () => {}}
				/>
			</QueryClientProvider>,
		);
		const card = document.querySelector(".asst-ap") as HTMLElement;
		expect(card.querySelector(".asst-res")?.textContent).toContain("up 3 days");
		expect(card.textContent?.match(/\$ uptime/g)).toHaveLength(1);
		expect(card.querySelector("pre.is-out")).toBeNull();
		expect(screen.getByRole("button", { name: "Show raw" })).toBeTruthy();
	});
});

describe("a job under an approval card", () => {
	it("is followed as on a row, until it has ended", async () => {
		const jobs = createJobWatch();
		watch.mockImplementation(jobs.subscribe);
		const message = {
			id: "m1",
			role: "assistant",
			parts: [
				{
					type: "tool-image_pull",
					toolCallId: "t1",
					state: "output-available",
					input: { ref: "nginx:1.27" },
					output: {
						text: "Pull of nginx:1.27 is still running.",
						view: {
							kind: "job",
							state: "running",
							id: "abcdefgh1234",
							steps: [{ label: "Pull the image", state: "running" }],
						},
					},
				},
			],
		} as unknown as UIMessage;
		const thread = (
			pending: ComponentProps<typeof Thread>["pending"],
		): ReactElement => (
			<Thread
				chatId="c1"
				messages={[message]}
				notices={[]}
				state="idle"
				streaming={false}
				pending={pending}
				access={{ kind: "actionable" }}
				shotUrl={() => undefined}
				loading={false}
				onSuggest={() => {}}
				onAnswer={async () => {}}
			/>
		);
		const page = render(
			<QueryClientProvider client={new QueryClient()}>
				<AskingRouter
					at="/assistant"
					page={thread([
						{
							chatId: "c1",
							approvalId: "t1",
							tool: "image_pull",
							summary: "Pull nginx:1.27",
							risk: "control",
							input: { ref: "nginx:1.27" },
						},
					])}
				/>
			</QueryClientProvider>,
		);
		await waitFor(() => expect(jobs.ids()).toEqual(["abcdefgh1234"]));
		act(() =>
			jobs.emit("abcdefgh1234", {
				state: "succeeded",
				steps: [{ label: "Pull the image", state: "done" }],
			}),
		);
		const card = page.container.querySelector(".asst-ap") as HTMLElement;
		expect(card.querySelector(".asst-res")?.textContent).toContain("Done");
		expect(card.querySelector(".asst-res")?.textContent).not.toContain(
			"Running",
		);
	});
});

describe("the card of the web gate", () => {
	it("keeps its own words, not the sentence written for the model", () => {
		const message = {
			id: "m1",
			role: "assistant",
			parts: [
				{
					type: "tool-web_access",
					toolCallId: "t1",
					state: "output-available",
					input: { reason: "look it up", queries: [] },
					output: {
						text: "Use web_search now.",
						view: { kind: "pairs", pairs: [{ value: "Use web_search now." }] },
					},
				},
			],
		} as unknown as UIMessage;
		render(
			<Thread
				chatId="c1"
				messages={[message]}
				notices={[]}
				state="running"
				streaming={true}
				pending={[
					{
						chatId: "c1",
						approvalId: "t1",
						tool: "web_access",
						summary: "Web access",
						risk: "always",
						input: { reason: "look it up", queries: [] },
					},
				]}
				access={{ kind: "actionable" }}
				shotUrl={() => undefined}
				loading={false}
				onSuggest={() => {}}
				onAnswer={async () => {}}
			/>,
		);
		expect(document.querySelector(".asst-ap")).not.toBeNull();
		expect(document.querySelector(".asst-ap .asst-res")).toBeNull();
	});
});
