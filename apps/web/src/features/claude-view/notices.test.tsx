import type { ThreadItem } from "@neo/server";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeThread } from "./ClaudeThread";
import { EMPTY_VIEW, type ViewState } from "./store";

const base = { at: "t", lane: "main" } as const;
const notice = (
	id: string,
	summary: string,
	status = "completed",
): ThreadItem =>
	({ ...base, id, kind: "task-notice", status, summary }) as ThreadItem;
const user = (text: string, id = `u-${text}`): ThreadItem =>
	({
		...base,
		id,
		kind: "user-message",
		text,
		origin: "human",
		images: 0,
	}) as ThreadItem;

const thread = (items: ThreadItem[]) => {
	const state: ViewState = {
		...EMPTY_VIEW,
		sessionId: "s1",
		items,
		summary: {
			turn: "idle",
			queued: [],
			todos: {},
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheCreation: 0,
				messages: 0,
			},
			contextTokens: 0,
			agents: {},
		},
	};
	return render(
		<ClaudeThread state={state} onLoadOlder={() => {}} loadingOlder={false} />,
	);
};

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
});

describe("background task notices", () => {
	it("one finished task is a muted one-line row with its summary, not a user bubble", () => {
		const { container } = thread([
			notice("n1", 'Background command "build" completed (exit code 0)'),
		]);
		expect(
			screen.getByText('Background command "build" completed (exit code 0)'),
		).toBeTruthy();
		expect(container.querySelector(".asst-user")).toBeNull();
		expect(container.querySelector(".cv-notice")).not.toBeNull();
		expect(container.querySelector(".cv-notice.is-warn")).toBeNull();
	});

	it("several in a row fold into one row that opens to the list", () => {
		thread([
			notice("n1", "job one"),
			notice("n2", "job two"),
			notice("n3", "job three"),
		]);
		expect(screen.queryByText("job two")).toBeNull();
		fireEvent.click(
			screen.getByRole("button", { name: "3 background tasks finished" }),
		);
		expect(screen.getByText("job one")).toBeTruthy();
		expect(screen.getByText("job two")).toBeTruthy();
		expect(screen.getByText("job three")).toBeTruthy();
		fireEvent.click(
			screen.getByRole("button", { name: "3 background tasks finished" }),
		);
		expect(screen.queryByText("job two")).toBeNull();
	});

	it("something between two notices keeps them apart", () => {
		thread([notice("n1", "job one"), user("hello"), notice("n2", "job two")]);
		expect(screen.getByText("job one")).toBeTruthy();
		expect(screen.getByText("job two")).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: /background tasks/ }),
		).toBeNull();
	});

	it("a failed or killed task is never folded away and shows in warning colour", () => {
		const { container } = thread([
			notice("n1", "job one"),
			notice("n2", "job two"),
			notice("n3", "migration", "failed"),
			notice("n4", "job four"),
			notice("n5", "stuck job", "killed"),
		]);
		expect(
			screen.getByRole("button", { name: "2 background tasks finished" }),
		).toBeTruthy();
		expect(screen.getByText("migration")).toBeTruthy();
		expect(screen.getByText("stuck job")).toBeTruthy();
		expect(screen.getByText("job four")).toBeTruthy();
		expect(container.querySelectorAll(".cv-notice.is-warn")).toHaveLength(2);
		expect(screen.getByText("failed")).toBeTruthy();
		expect(screen.getByText("killed")).toBeTruthy();
	});

	it("never shows markup, paths or ids even when the summary is empty", () => {
		thread([notice("n1", "", "completed"), user("x"), notice("n2", "", "")]);
		expect(screen.getByText("Background task completed")).toBeTruthy();
		expect(screen.getByText("Background task finished")).toBeTruthy();
	});
});
