import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "./Markdown";

const draw = vi.hoisted(() => vi.fn());
vi.mock("@/features/notes/editor/diagram-draw", () => ({
	drawAnswerDiagram: draw,
}));

const TEXT = "flowchart TD\n  you[Phone] --> caddy[Caddy on neo-host]";
const ANSWER = `Before.\n\n\`\`\`mermaid\n${TEXT}\n\`\`\`\n\nAfter.`;

beforeEach(() => {
	vi.resetAllMocks();
	URL.createObjectURL = vi.fn(() => "blob:drawing");
	URL.revokeObjectURL = vi.fn();
	draw.mockResolvedValue({ ok: true, svg: "<svg/>", width: 100 });
});

const picture = () => document.querySelector("img");
const source = () => document.querySelector(".asst-dia pre");

describe("a diagram in an answer", () => {
	it("is drawn as a picture, with its text one button away", async () => {
		render(<Markdown>{ANSWER}</Markdown>);
		await waitFor(() => expect(picture()).not.toBeNull());
		expect(draw).toHaveBeenCalledWith(TEXT, "dark");
		expect(picture()?.getAttribute("src")).toBe("blob:drawing");
		expect(picture()?.getAttribute("alt")).toBe(
			"Diagram, drawn from the answer",
		);
		expect(source()).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Show text" }));
		expect(source()?.textContent).toBe(TEXT);
		expect(picture()).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Show diagram" }));
		expect(picture()).not.toBeNull();
		expect(document.body.textContent).toContain("Before.");
		expect(document.body.textContent).toContain("After.");
	});

	it("shows its text where it cannot be drawn", async () => {
		draw.mockResolvedValue({ ok: false, reason: "no", line: 2 });
		render(<Markdown>{ANSWER}</Markdown>);
		await screen.findByText("This diagram cannot be drawn. Here is its text.");
		expect(source()?.textContent).toBe(TEXT);
		expect(picture()).toBeNull();
		expect(screen.queryByRole("button", { name: "Show text" })).toBeNull();
	});

	it("is not drawn while the answer is still written", async () => {
		render(<Markdown animating>{ANSWER}</Markdown>);
		await waitFor(() => expect(source()).not.toBeNull());
		expect(source()?.textContent).toBe(TEXT);
		expect(draw).not.toHaveBeenCalled();
	});

	it("leaves other code as code", async () => {
		render(<Markdown>{"```sh\nuname -a\n```"}</Markdown>);
		await waitFor(() =>
			expect(document.body.textContent).toContain("uname -a"),
		);
		expect(document.querySelector(".asst-dia")).toBeNull();
		expect(draw).not.toHaveBeenCalled();
	});
});
