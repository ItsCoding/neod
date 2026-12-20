import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import type { AssistantPageProps } from "./AssistantPage";
import { AssistantRoute } from "./AssistantRoute";

/**
 * The page-table entry of the Assistant outside an app frame (the classic layout): the plain address is a new chat whatever the
 * viewport's width. Only a compact app frame (the phone, a narrow window) has `/assistant` as the chat list and `/assistant/new`.
 */

const seen = vi.hoisted(() => ({
	go: null as unknown as ReturnType<typeof vi.fn>,
	page: null as unknown,
}));
vi.mock("@/components/shell/nav", () => ({ useGo: () => seen.go }));
vi.mock("./LiveAssistant", () => ({
	LiveAssistant: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("./panes/AssistantPanes", () => ({ AssistantPanes: () => null }));
vi.mock("./AssistantPage", () => ({
	AssistantPage: (props: unknown) => {
		seen.page = props;
		return null;
	},
}));

const page = () => seen.page as AssistantPageProps;

beforeEach(() => {
	seen.go = vi.fn();
	seen.page = null;
});

describe("AssistantRoute in the classic layout", () => {
	it("sends New chat to the plain address on a narrow viewport as on a wide one", () => {
		for (const desktop of [true, false]) {
			mockViewport(desktop);
			seen.go = vi.fn();
			render(<AssistantRoute />);
			page().onChatChange?.(null);
			expect(seen.go).toHaveBeenCalledWith("/assistant");
		}
	});

	it("is the page, not a window, and opens a chat at its address", () => {
		mockViewport(false);
		render(<AssistantRoute />);
		expect(page().mode).toBe("page");
		page().onChatChange?.("abc");
		expect(seen.go).toHaveBeenCalledWith("/assistant/abc");
	});
});
