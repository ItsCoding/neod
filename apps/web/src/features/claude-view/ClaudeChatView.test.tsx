import type { LiveStatus, SendView } from "@neo/server";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keptApp } from "@/test/kept-app";

const mocks = vi.hoisted(() => ({ sends: [] as SendView[] }));

vi.mock("./useClaudeView", () => ({
	useClaudeView: () => ({
		state: {
			status: {
				state: "idle",
				newerThanTested: false,
				ambiguous: false,
				sender: { kind: "tmux" },
			} satisfies LiveStatus,
			summary: null,
			skipped: 0,
			sends: mocks.sends,
		},
		error: null,
		loadOlder: async () => {},
		loadingOlder: false,
	}),
}));
vi.mock("./useClaudeSend", () => ({
	useClaudeSend: () => ({
		send: async () => true,
		stop: async () => true,
		cancel: async () => {},
		commands: [],
		blocked: null,
		error: null,
	}),
}));
vi.mock("./approvals/useApprovals", () => ({
	useApprovals: () => ({ message: null, error: null }),
}));
vi.mock("./approvals/ApprovalDock", () => ({ ApprovalDock: () => null }));
vi.mock("./approvals/ArmSwitch", () => ({ ArmSwitch: () => null }));
vi.mock("./ClaudeThread", () => ({ ClaudeThread: () => null }));
vi.mock("./Composer", () => ({
	Composer: (props: { value: string; onChange(value: string): void }) => (
		<input
			aria-label="message"
			value={props.value}
			onChange={(event) => props.onChange(event.target.value)}
		/>
	),
}));
vi.mock("./ScreenSheet", () => ({
	ScreenSheet: () => <div role="dialog" aria-label="sheet" />,
}));

import { ClaudeChatView } from "./ClaudeChatView";

const row = (over: Partial<SendView>): SendView => ({
	id: `s_${"a".repeat(22)}`,
	kind: "command",
	source: "tmux",
	state: "queued",
	command: "status",
	preview: "/status",
	queuedAt: 1,
	...over,
});

const view = () => (
	<ClaudeChatView terminalId="abcdefghij" onShowTerminal={() => {}} />
);

beforeEach(() => {
	mocks.sends = [];
});
afterEach(cleanup);

describe("ClaudeChatView screen sheet", () => {
	it("opens after a tmux command that draws on the screen only reaches ran", () => {
		mocks.sends = [row({ state: "queued" })];
		const { rerender } = render(view());
		expect(screen.queryByRole("dialog", { name: "sheet" })).toBeNull();
		mocks.sends = [row({ state: "ran" })];
		rerender(view());
		expect(screen.getByRole("dialog", { name: "sheet" })).toBeTruthy();
	});

	it("also opens when the command's row ends 'not confirmed': a panel writes no transcript record while it is open", () => {
		mocks.sends = [row({ state: "offered" })];
		const { rerender } = render(view());
		mocks.sends = [row({ state: "unconfirmed" })];
		rerender(view());
		expect(screen.getByRole("dialog", { name: "sheet" })).toBeTruthy();
	});

	it("does not open for a command whose answer is in the transcript, or for a model switch", () => {
		mocks.sends = [
			row({ state: "queued", command: "compact", preview: "/compact" }),
			row({
				id: `s_${"b".repeat(22)}`,
				state: "queued",
				command: "model",
				preview: "/model sonnet",
			}),
		];
		const { rerender } = render(view());
		mocks.sends = mocks.sends.map((r) => ({ ...r, state: "ran" as const }));
		rerender(view());
		expect(screen.queryByRole("dialog", { name: "sheet" })).toBeNull();
	});

	it("does not open for a row it only sees finished (the thread was opened again), or for the mod's rows", () => {
		mocks.sends = [row({ state: "ran" })];
		const { rerender } = render(view());
		expect(screen.queryByRole("dialog", { name: "sheet" })).toBeNull();
		mocks.sends = [
			row({ id: `s_${"c".repeat(22)}`, source: "mod", state: "queued" }),
		];
		rerender(view());
		mocks.sends = [
			row({ id: `s_${"c".repeat(22)}`, source: "mod", state: "ran" }),
		];
		rerender(view());
		expect(screen.queryByRole("dialog", { name: "sheet" })).toBeNull();
	});

	it("the status line's 'Show terminal screen' opens it with no command behind it", async () => {
		render(view());
		await userEvent.click(
			screen.getByRole("button", { name: "Show terminal screen" }),
		);
		expect(screen.getByRole("dialog", { name: "sheet" })).toBeTruthy();
	});
});

describe("ClaudeChatView on the phone", () => {
	it("keeps its app mounted while a message is typed and not sent", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		render(view(), { wrapper: Kept });
		expect(held()).toBe(false);
		await user.type(screen.getByLabelText("message"), "fix the test");
		expect(held()).toBe(true);
		await user.clear(screen.getByLabelText("message"));
		expect(held()).toBe(false);
	});
});
