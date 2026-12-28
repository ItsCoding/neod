import { describe, expect, it, vi } from "vitest";
import { ASSETS, SCRIPT_PATH } from "./assets.js";

// The upload script of the public pages, run against a small stand-in for the page it sits on.

class El {
	children: El[] = [];
	textContent = "";
	className = "";
	value: unknown = "";
	hidden = false;
	onclick?: () => void;
	max = 0;
	files: unknown[] = [];
	listeners: Record<string, () => void> = {};
	getAttribute(name: string) {
		return { "data-base": "/u/abc", "data-remaining": "1000" }[name] ?? null;
	}
	setAttribute() {}
	appendChild(child: El) {
		this.children.push(child);
		return child;
	}
	addEventListener(name: string, listener: () => void) {
		this.listeners[name] = listener;
	}
}

/** The page with one file picked; `answers` says what the server answers to each request. */
function pick(answers: (path: string) => number, lang = "en") {
	const els: Record<string, El> = {};
	const at = (id: string) => {
		els[id] ??= new El();
		return els[id];
	};
	const calls: string[] = [];
	const waits: number[] = [];
	const fetchLike = async (path: string) => {
		calls.push(path.replace("/u/abc", ""));
		const status = answers(path);
		return { status, json: async () => ({ id: "up1" }) };
	};
	const timer = (done: () => void, ms: number) => {
		waits.push(ms);
		queueMicrotask(done);
	};
	new Function(
		"document",
		"window",
		"fetch",
		"setTimeout",
		String(ASSETS[SCRIPT_PATH]?.body),
	)(
		{
			documentElement: { lang },
			getElementById: at,
			createElement: () => new El(),
		},
		{},
		fetchLike,
		timer,
	);
	const input = at("drop-input");
	input.files = [{ name: "a.txt", size: 0 }];
	input.listeners.change?.();
	const note = () => at("drop-list").children[0]?.children[2]?.textContent;
	const again = () => input.listeners.change?.();
	return { at, calls, waits, note, again };
}

describe("the upload script", () => {
	it("says that the files have arrived when a second try worked", async () => {
		let status = 500;
		const p = pick(() => status);
		await vi.waitFor(() =>
			expect(p.at("drop-list").children[0]?.className).toBe("failed"),
		);
		expect(p.at("send-more").hidden).toBe(false);
		p.at("send-more").hidden = true;
		status = 200;
		p.at("drop-input").files = [{ name: "a.txt", size: 0 }];
		p.again();
		await vi.waitFor(() => expect(p.at("send-more").hidden).toBe(false));
	});

	it("waits and asks again while the server is still busy with a file", async () => {
		let begins = 0;
		const p = pick((path) =>
			path.endsWith("/upload/begin") && ++begins < 4 ? 409 : 200,
		);
		await vi.waitFor(() => expect(p.note()).toBe("Sent"));
		expect(begins).toBe(4);
		expect(p.waits).toEqual([5000, 5000, 5000]);
	});

	it("turns a send page to its sent state once everything has arrived, and back for more", async () => {
		const p = pick(() => 200);
		await vi.waitFor(() =>
			expect(p.at("send-title").textContent).toBe("1 file sent"),
		);
		expect(p.at("send-text").textContent).toBe(
			"It arrived. You can close this page, or send more.",
		);
		expect(p.at("drop-zone").hidden).toBe(true);
		expect(p.at("send-more").hidden).toBe(false);
		p.at("send-more").onclick?.();
		expect(p.at("send-title").textContent).toBe("");
		expect(p.at("drop-zone").hidden).toBe(false);
		expect(p.at("send-more").hidden).toBe(true);
	});

	it("keeps the send page as it is when a file did not arrive", async () => {
		const p = pick((path) => (path.endsWith("/upload/begin") ? 413 : 200));
		await vi.waitFor(() =>
			expect(p.note()).toBe("This link has no room left for that file."),
		);
		expect(p.at("send-title").textContent).toBe("");
		expect(p.at("send-more").onclick).toBeUndefined();
	});

	it("speaks the page's language", async () => {
		const p = pick(() => 200, "de");
		await vi.waitFor(() => expect(p.note()).toBe("Gesendet"));
	});

	it("says so when the other file is still being sent after a long wait", async () => {
		const p = pick(() => 409);
		await vi.waitFor(() =>
			expect(p.note()).toBe(
				"Another file is still being sent. Try again when it is done.",
			),
		);
		const waited = p.waits.reduce((sum, ms) => sum + ms, 0);
		// longer than the server holds an upload that sends nothing (60 seconds), and then it ends
		expect(waited).toBeGreaterThan(60_000);
		expect(waited).toBeLessThanOrEqual(120_000);
	});
});
