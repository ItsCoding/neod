import { CONFIRM_MESSAGE } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { UIMessage } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { AppAccessBanner } from "./AppAccessBanner";
import { AppAccessCard, appAsksOf, appToolView } from "./AppAccessCard";
import { AppAccessPane } from "./AppAccessPane";
import { type ToolView, toolDetail, toolResult, toolView } from "./tools";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	question: vi.fn(),
	allow: vi.fn(),
	list: vi.fn(),
	log: vi.fn(),
	end: vi.fn(),
	confirm: vi.fn(),
	totp: vi.fn(),
	status: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		totp: { status: { query: mocks.totp } },
		auth: {
			confirm: { mutate: mocks.confirm },
			status: { query: mocks.status },
		},
		network: {
			gateway: {
				assistant: {
					question: { query: mocks.question },
					allow: { mutate: mocks.allow },
					list: { query: mocks.list },
					log: { query: mocks.log },
					end: { mutate: mocks.end },
				},
			},
		},
	},
}));

const ROUTE = "aaaaaaaaaaaa";
const QUESTION = {
	name: "wiki",
	host: "wiki.lab.example.org",
	passkey: false,
	unseen: false,
	refused: null,
};
const NOW = Date.now();
const leave = (over: Record<string, unknown> = {}) => ({
	id: "l1",
	chatId: "c1",
	name: "wiki",
	host: "wiki.lab.example.org",
	createdAt: NOW - 60_000,
	expiresAt: NOW + 14 * 60_000,
	endedAt: null,
	state: "running",
	running: true,
	requests: 2,
	...over,
});

function wrap(ui: React.ReactNode) {
	return render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<ConfirmProvider>
				<main>{ui}</main>
			</ConfirmProvider>
		</QueryClientProvider>,
	);
}
const card = () =>
	wrap(<AppAccessCard chatId="c1" route={ROUTE} maxMinutes={60} />);

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.features.mockResolvedValue(["app-login", "gateway"]);
	mocks.question.mockResolvedValue(QUESTION);
	mocks.list.mockResolvedValue([]);
	mocks.totp.mockResolvedValue({ enabled: false });
	mocks.status.mockResolvedValue({});
	mocks.confirm.mockResolvedValue({ csrfToken: "c" });
	mocks.allow.mockImplementation(async () => {
		if (!mocks.confirm.mock.calls.length)
			throw trpcError(CONFIRM_MESSAGE, "FORBIDDEN");
		return leave();
	});
});

describe("the question whether the Assistant may use an app", () => {
	it("names the app, its address and the time, and that things can be changed", async () => {
		card();
		expect(await screen.findByText("Let the Assistant use wiki?")).toBeTruthy();
		screen.getByText(
			"The Assistant may read and change things in wiki (wiki.lab.example.org) with your rights, for 15 minutes.",
		);
		expect(mocks.question).toHaveBeenCalledWith({ route: ROUTE });
	});

	it("says it where neod cannot see what the machine reaches", async () => {
		mocks.question.mockResolvedValue({ ...QUESTION, unseen: true });
		card();
		await screen.findByText(
			/neod cannot see what this machine or device can reach from there\./,
		);
	});

	it("changes the words and the call with a longer time", async () => {
		const user = userEvent.setup();
		card();
		await user.selectOptions(
			await screen.findByLabelText("For how long"),
			"60",
		);
		screen.getByText(/for 60 minutes\./);
		await user.click(screen.getByRole("button", { name: "Allow" }));
		await waitFor(() => expect(mocks.allow).toHaveBeenCalled());
		expect(mocks.allow.mock.calls[0]?.[0]).toEqual({
			route: ROUTE,
			host: "wiki.lab.example.org",
			minutes: 60,
			chatId: "c1",
		});
	});

	it("asks for the password and sends what was shown", async () => {
		const user = userEvent.setup();
		card();
		await user.click(await screen.findByRole("button", { name: "Allow" }));
		const question = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		await user.type(within(question).getByLabelText("Password"), "pw");
		await user.click(within(question).getByRole("button", { name: "Confirm" }));
		await waitFor(() => expect(mocks.allow).toHaveBeenCalledTimes(2));
		expect(mocks.allow.mock.calls[1]).toEqual(mocks.allow.mock.calls[0]);
	});

	it("offers no password where the app asks for a passkey", async () => {
		mocks.question.mockResolvedValue({ ...QUESTION, passkey: true });
		const user = userEvent.setup();
		card();
		await user.click(await screen.findByRole("button", { name: "Allow" }));
		const question = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		expect(within(question).queryByLabelText("Password")).toBeNull();
	});

	it("has no Allow where the app is refused, and says why", async () => {
		mocks.question.mockResolvedValue({
			...QUESTION,
			refused: "it is another neod",
		});
		card();
		await screen.findByText(
			"The Assistant cannot be given wiki: it is another neod",
		);
		expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
	});

	it("goes away with Not now, and nothing is sent", async () => {
		const user = userEvent.setup();
		card();
		await user.click(await screen.findByRole("button", { name: "Not now" }));
		expect(screen.queryByText("Let the Assistant use wiki?")).toBeNull();
		expect(mocks.allow).not.toHaveBeenCalled();
	});

	it("is not shown while the leave of this chat runs", async () => {
		mocks.list.mockResolvedValue([leave()]);
		card();
		await waitFor(() => expect(mocks.list).toHaveBeenCalled());
		await waitFor(() => expect(mocks.question).toHaveBeenCalled());
		expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
	});

	it("is not shown without sign-in to apps", async () => {
		mocks.features.mockResolvedValue(["gateway"]);
		card();
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(mocks.question).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
	});
});

const asked = (route: string, text: unknown, id: string): UIMessage => ({
	id,
	role: "assistant",
	parts: [
		{
			type: "tool-app_request",
			toolCallId: id,
			state: "output-available",
			input: { route },
			output: { text },
		} as never,
	],
});
const needsOwner = (route: string) =>
	JSON.stringify({
		needsOwner: true,
		route,
		name: "from the chat",
		host: "chat.example.org",
		maxMinutes: 30,
		reason: "no leave",
	});

describe("which calls of a chat ask the owner", () => {
	it("only the newest request of an app, and only while it needs the owner", () => {
		const other = "bbbbbbbbbbbb";
		const asks = appAsksOf([
			asked(ROUTE, needsOwner(ROUTE), "t1"),
			asked(other, needsOwner(other), "t2"),
			asked(ROUTE, needsOwner(ROUTE), "t3"),
			asked(other, JSON.stringify({ status: 200, body: "" }), "t4"),
		]);
		expect([...asks.keys()]).toEqual(["t3"]);
		expect(asks.get("t3")).toEqual({ route: ROUTE, maxMinutes: 30 });
	});

	it("nothing for an answer of an app that only looks like it", () => {
		expect(
			appAsksOf([
				asked(
					ROUTE,
					JSON.stringify({ status: 200, body: needsOwner(ROUTE) }),
					"t1",
				),
				asked(ROUTE, "not json", "t2"),
			]).size,
		).toBe(0);
	});

	it("never carries text of the chat into the card", async () => {
		card();
		await screen.findByText("Let the Assistant use wiki?");
		expect(document.body.textContent).not.toContain("from the chat");
		expect(document.body.textContent).not.toContain("chat.example.org");
	});
});

describe("the row of an app request", () => {
	const row = (text: string) => {
		const part = asked(ROUTE, text, "t1").parts[0] as { type: string };
		return appToolView(toolView(part) as ToolView);
	};

	it("says in words that nothing was sent, never neod's raw answer", () => {
		const view = row(needsOwner(ROUTE));
		expect(toolResult(view)).toBe(
			"Nothing was sent: the Assistant needs your OK first.",
		);
		expect(toolDetail(view)).not.toContain("needsOwner");
		expect(toolDetail(view)).toContain(ROUTE);
	});

	it("leaves the answer of a request that was sent as it came", () => {
		const sent = JSON.stringify({ status: 200, body: needsOwner(ROUTE) });
		expect(toolDetail(row(sent))).toContain('"status":200');
	});
});

describe("the running leave of a chat", () => {
	it("says what and until when, and ends without a password", async () => {
		mocks.list.mockResolvedValue([leave()]);
		mocks.end.mockResolvedValue({ ok: true });
		const user = userEvent.setup();
		wrap(<AppAccessBanner chatId="c1" />);
		await screen.findByText(/The Assistant may change things in wiki until /);
		await user.click(screen.getByRole("button", { name: "End" }));
		await waitFor(() => expect(mocks.end).toHaveBeenCalledWith({ id: "l1" }));
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("shows nothing for another chat or an ended leave", async () => {
		mocks.list.mockResolvedValue([
			leave({ chatId: "c2" }),
			leave({ id: "l2", running: false, state: "ended" }),
		]);
		wrap(<AppAccessBanner chatId="c1" />);
		await waitFor(() => expect(mocks.list).toHaveBeenCalled());
		expect(screen.queryByRole("button", { name: "End" })).toBeNull();
	});
});

describe("Access to apps", () => {
	it("lists the leaves, ends a running one and shows what was asked", async () => {
		mocks.list.mockResolvedValue([
			leave(),
			leave({
				id: "l0",
				name: "music",
				host: "music.lab.example.org",
				running: false,
				state: "expired",
				requests: 1,
			}),
		]);
		mocks.log.mockResolvedValue([
			{ at: NOW, method: "GET", path: "/api/pages", status: 200 },
			{ at: NOW, method: "POST", path: "/api/pages", status: null },
		]);
		mocks.end.mockResolvedValue({ ok: true });
		const user = userEvent.setup();
		wrap(<AppAccessPane />);
		await screen.findByText("Running");
		screen.getByText("Ended");
		await user.click(screen.getByRole("button", { name: "End wiki" }));
		await waitFor(() => expect(mocks.end).toHaveBeenCalledWith({ id: "l1" }));
		await user.click(
			screen.getByRole("button", { name: "What the Assistant asked in music" }),
		);
		await screen.findByText("GET /api/pages");
		screen.getByText("No answer");
		expect(mocks.log).toHaveBeenCalledWith({ id: "l0" });
	});

	it("says when the Assistant has not been given an app", async () => {
		wrap(<AppAccessPane />);
		await screen.findByText("The Assistant has not been given an app.");
	});
});
