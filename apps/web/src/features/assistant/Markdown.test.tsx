import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { imageAsText, Markdown } from "./Markdown";

describe("the markdown renderer", () => {
	it("never loads a remote image: it shows the alt text and the address as text", async () => {
		const { container } = render(
			<Markdown>
				{"before ![secret](https://evil.example/a.png?d=token) after"}
			</Markdown>,
		);
		await waitFor(() => expect(container.textContent).toContain("before"));
		expect(container.querySelector("img")).toBeNull();
		expect(container.textContent).toContain("[image: secret]");
		expect(container.textContent).toContain(
			"https://evil.example/a.png?d=token",
		);
	});

	it("draws an image whose address is data or relative as text too", async () => {
		const { container } = render(
			<Markdown>
				{"![a](data:image/png;base64,AAAA) ![b](/api/x.png)"}
			</Markdown>,
		);
		await waitFor(() => expect(container.textContent).toContain("/api/x.png"));
		expect(container.textContent).not.toContain("AAAA");
		expect(container.querySelector("img")).toBeNull();
	});

	it("drops raw HTML that could run code", async () => {
		const { container } = render(
			<Markdown>
				{'ok <script>window.__x = 1</script><img src=x onerror="window.__y=1">'}
			</Markdown>,
		);
		await waitFor(() => expect(container.textContent).toContain("ok"));
		expect(container.querySelector("script")).toBeNull();
		expect(container.querySelector("img")).toBeNull();
		expect(container.innerHTML).not.toMatch(/onerror/i);
	});

	it("renders bold as a real <strong>", async () => {
		const { container } = render(<Markdown>{"a **b** c"}</Markdown>);
		await waitFor(() =>
			expect(container.querySelector("strong")?.textContent).toBe("b"),
		);
		void screen;
	});

	it("writes the image rule as one sentence the tests and the page share", () => {
		expect(imageAsText({ alt: "x", src: "https://a/b.png" })).toBe(
			"[image: x] (https://a/b.png)",
		);
		expect(imageAsText({})).toBe("[image: ] ()");
	});
});
