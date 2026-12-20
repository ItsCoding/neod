import { describe, expect, it } from "vitest";
import { appsFor, BUILTIN_APPS } from "@/features/desktop/builtin-apps";
import { matchPage, titleOf, windowKeyOf } from "@/pages";

// The Assistant's registration: the shell app (Dock, launcher, phone dock) and the page table rows are gated by the feature id
// `assistant` like `activity`, and a deep link `/assistant/<chatId>` opens that chat in the one Assistant window.

describe("the Assistant's registration", () => {
	it("is a single-window Desktop app of the assistant feature, launched at /assistant", () => {
		const app = BUILTIN_APPS.find((candidate) => candidate.id === "assistant");
		expect(app).toMatchObject({
			feature: "assistant",
			single: true,
			launchHref: "/assistant",
			launchKey: "assistant",
		});
		expect(windowKeyOf("/assistant")).toBe("assistant");
	});

	it("is hidden with its feature off and shown with it on", () => {
		expect(appsFor(["home", "activity"]).map((app) => app.id)).not.toContain(
			"assistant",
		);
		expect(appsFor(["assistant"]).map((app) => app.id)).toEqual([
			"assistant",
			"disk",
			"drop",
		]);
	});

	it("is offered by the shell as Assistant with its feature, and not without it", () => {
		expect(
			appsFor(["home"]).some((app) => app.launchHref === "/assistant"),
		).toBe(false);
		const entry = appsFor(["assistant"]).find(
			(app) => app.launchHref === "/assistant",
		);
		expect(entry).toMatchObject({ title: "Assistant", icon: "sparkles" });
	});

	it("the page table has the plain address and the chat's deep link, both in the one window", () => {
		expect(matchPage("/assistant")?.page.path).toBe("/assistant");
		const deep = matchPage("/assistant/c1a2b3");
		expect(deep?.page.path).toBe("/assistant/$chatId");
		expect(deep?.params).toEqual({ chatId: "c1a2b3" });
		expect(windowKeyOf("/assistant/c1a2b3")).toBe("assistant");
		expect(titleOf("/assistant/c1a2b3")).toBe("Assistant");
	});
});
