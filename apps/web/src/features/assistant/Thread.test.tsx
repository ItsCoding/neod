import { render, screen } from "@testing-library/react";
import type { UIMessage } from "ai";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { Thread } from "./Thread";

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
			screen.getByRole("button", { name: /Machine use/ }).textContent,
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
		expect(screen.getByText("Searched:")).toBeTruthy();
		expect(screen.getByText("nginx 1.27 release notes")).toBeTruthy();
		expect(screen.getByText("2 results")).toBeTruthy();
		expect(screen.getByText("Fetched:")).toBeTruthy();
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

	it("is not on the answer that is still streaming", () => {
		drawStored([turn("a1", "First."), turn("a2", "Second, so far")], true);
		expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(1);
	});
});
