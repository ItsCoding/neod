import type { AssistantModel } from "@neo/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ContextRing } from "./ContextRing";

const draw = (used: number, model: string = "claude-sonnet-5-6") =>
	render(
		<ContextRing
			used={used}
			model={model as AssistantModel}
			costMicros={370_000}
			phone={false}
		/>,
	);
const ring = () => screen.getByRole("button", { name: /^Context/ });

describe("the context ring", () => {
	it("says the share and opens a card with the numbers", () => {
		draw(92_400);
		expect(ring().getAttribute("aria-label")).toBe("Context 9% full");
		expect(ring().className).not.toContain("is-high");
		fireEvent.click(ring());
		const card = screen.getByRole("dialog", { name: "Context" });
		expect(card.textContent).toContain("Tokens used92,400");
		expect(card.textContent).toContain("Limit1,000,000");
		expect(card.textContent).toContain("Cost of this chat$0.37");
		fireEvent.keyDown(window, { key: "Escape" });
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("is highlighted and shows the share from 80 percent", () => {
		draw(840_000);
		expect(ring().className).toContain("is-high");
		expect(ring().textContent).toBe("84%");
		fireEvent.click(ring());
		expect(screen.getByRole("dialog").textContent).toContain(
			"This chat is nearly full. A new chat starts empty.",
		);
	});

	it("shows no share for a model whose limit neod does not know", () => {
		draw(92_400, "claude-new-9");
		expect(ring().getAttribute("aria-label")).toBe("Context, limit not known");
		fireEvent.click(ring());
		expect(screen.getByRole("dialog").textContent).toContain("Limitnot known");
	});

	it("opens in the shared sheet on the phone, above the dock", () => {
		const { container } = render(
			<ContextRing
				used={92_400}
				model="claude-sonnet-5-6"
				costMicros={370_000}
				phone={true}
			/>,
		);
		fireEvent.click(ring());
		const sheet = screen.getByRole("dialog", { name: "Context" });
		expect(container.contains(sheet)).toBe(false);
		expect(sheet.textContent).toContain("9% full");
		expect(sheet.textContent).toContain("Tokens used92,400");
		fireEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});
