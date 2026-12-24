import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { SafeText, visible, wordMarks } from "./safe-text";

// Text of a conversation is data a stranger may have written.

beforeEach(() => {
	mockViewport(true);
});

const show = (ui: React.ReactNode) => render(<div>{ui}</div>).container;

describe("hostile text", () => {
	test("markup is text, not markup", () => {
		const text =
			'<script>alert(1)</script><img src="https://example.com/p.png" onerror=x> **bold** ![p](https://example.com/q.png) [l](javascript:alert(1))';
		const box = show(<SafeText text={text} />);
		expect(box.textContent).toBe(text);
		expect(box.querySelectorAll("script, img, a, strong, iframe")).toHaveLength(
			0,
		);
	});

	test("javascript:, data: and file: addresses are never clickable", () => {
		const box = show(
			<SafeText text="javascript:alert(1) data:text/html,<b> file:///etc/passwd vbscript:x" />,
		);
		expect(box.querySelectorAll("button, a")).toHaveLength(0);
	});

	test("a web address opens only after a question that shows all of it", async () => {
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		const user = userEvent.setup();
		const box = show(
			<SafeText text="see https://example.com/a?b=1&c=2, and stop." />,
		);
		expect(box.textContent).toBe(
			"see https://example.com/a?b=1&c=2, and stop.",
		);
		expect(box.querySelector("a")).toBeNull();
		await user.click(
			screen.getByRole("button", { name: "https://example.com/a?b=1&c=2" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("Open this address?");
		expect(dialog.querySelector(".mm-address")?.textContent).toBe(
			"https://example.com/a?b=1&c=2",
		);
		expect(dialog.textContent).toContain("Leads to example.com");
		expect(open).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Open" }));
		expect(open).toHaveBeenCalledWith(
			"https://example.com/a?b=1&c=2",
			"_blank",
			"noopener,noreferrer",
		);
		open.mockRestore();
	});

	test("the question shows where an address with a disguise really leads", async () => {
		const user = userEvent.setup();
		show(<SafeText text="https://example.com@evil.test/x" />);
		await user.click(screen.getByRole("button"));
		expect((await screen.findByRole("dialog")).textContent).toContain(
			"Leads to evil.test",
		);
	});

	test("no link where the row is itself a link", () => {
		const box = show(<SafeText text="https://example.com" links={false} />);
		expect(box.querySelector("button")).toBeNull();
	});

	test("characters that hide or turn text around are made visible", () => {
		const text = "rm \u202etxt.exe\u2066 a\u200bb \u0007bell\u{e0041}";
		expect(visible(text)).toBe(
			"rm ⟨U+202E⟩txt.exe⟨U+2066⟩ a⟨U+200B⟩b ⟨U+0007⟩bell⟨U+E0041⟩",
		);
		expect(show(<SafeText text={text} />).textContent).toBe(visible(text));
	});

	test("real writing keeps its characters", () => {
		const text = "שלום مرحبا 👩‍💻 می‌خواهم ä\tb\nc";
		expect(visible(text)).toBe(text);
		expect(visible("a\r\nb")).toBe("a\nb");
		expect(visible("\u001b[31mred\u001b[0m")).toBe("red");
		expect(visible("a\rb")).toBe("a⟨U+000D⟩b");
	});

	test("60,000 characters in one line are shown quickly", () => {
		const text = `https://example.com/${".".repeat(30_000)}a ${"wort ".repeat(6000)}`;
		const started = performance.now();
		const box = show(
			<SafeText text={text} marks={wordMarks(text, ["wort"])} />,
		);
		expect(performance.now() - started).toBeLessThan(4000);
		expect(box.textContent).toBe(text);
		// marking has an end
		expect(box.querySelectorAll("mark").length).toBeLessThanOrEqual(500);
	});
});

describe("marks and removed secrets", () => {
	test("marks come as positions, and hidden characters do not move them", () => {
		const box = show(<SafeText text={"a\u202eb caddy c"} marks={[[4, 9]]} />);
		expect(box.querySelector("mark")?.textContent).toBe("caddy");
	});

	test("a removed secret is drawn as a placeholder", () => {
		const box = show(
			<SafeText text="TOKEN=[secret removed: token] and [secret removed: nonsense]" />,
		);
		const placeholders = box.querySelectorAll(".mm-secret");
		expect(placeholders).toHaveLength(1);
		expect(placeholders[0]?.textContent).toBe("secret removed: token");
		expect(box.textContent).toContain("[secret removed: nonsense]");
	});

	test("one word finds itself inside longer ones, several words only whole", () => {
		expect(wordMarks("Caddyfile", ["caddy"])).toEqual([[0, 5]]);
		expect(wordMarks("timer time zone", ["time", "zone"])).toEqual([
			[6, 10],
			[11, 15],
		]);
		expect(wordMarks("a.b axb", ["a.b"])).toEqual([[0, 3]]);
	});

	test("newlines become one separator in a passage", () => {
		const box = show(
			<SafeText text={"a\n  b caddy"} marks={[[6, 11]]} flat="  ·  " />,
		);
		expect(box.textContent).toBe("a  ·  b caddy");
		expect(box.querySelector("mark")?.textContent).toBe("caddy");
	});
});
