// @vitest-environment jsdom
// The finished drawing is shown as a picture. It is cleaned first, so that even opened on its own it names nothing outside
// and holds nothing that acts. The limit of time ends a drawing that never does.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanSvg, createDrawer, DRAW_LIMIT_MS } from "./diagram-draw";
import { NOT_LOADED } from "./formula";

const svg = (inside: string) =>
	`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10">${inside}</svg>`;

describe("cleanSvg", () => {
	it.each([
		'<image href="https://example.com/i.png" width="5" height="5"/>',
		'<image xlink:href="//example.com/i.png"/>',
		'<a href="https://example.com"><text>x</text></a>',
		'<a xlink:href="javascript:alert(1)"><text>x</text></a>',
		"<script>alert(1)</script>",
		'<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>',
		'<rect onload="alert(1)" width="1" height="1"/>',
		'<use href="https://example.com/s.svg#a"/>',
		'<rect style="fill:url(https://example.com/p.svg#a)" width="1" height="1"/>',
		"<style>@import url(https://example.com/f.css); rect{fill:url('https://example.com/a')}</style>",
		"<style>rect{fill:u\\72l(https://example.com/a)}</style>",
		'<rect fill="url(https://example.com/p.svg#a)" width="1" height="1"/>',
		'<img xmlns="http://www.w3.org/1999/xhtml" src="https://example.com/a.png"/>',
		'<link xmlns="http://www.w3.org/1999/xhtml" rel="stylesheet" href="#x" data-at="https://example.com"/>',
		'<video xmlns="http://www.w3.org/1999/xhtml" poster="https://example.com/a.png"/>',
		'<rect style="fill:image-set(\'https://example.com/a.png\' 1x)" width="1" height="1"/>',
		'<style>rect{background:-webkit-image-set("https://example.com/a.png" 1x)}</style>',
	])("takes out %s", (inside) => {
		const out = cleanSvg(svg(inside));
		expect(out).not.toMatch(
			/example\.com|javascript:|<script|onload|foreignObject|@import/,
		);
		expect(out.startsWith("<svg")).toBe(true);
	});

	it("keeps what a drawing needs", () => {
		const inside =
			'<defs><marker id="m"/></defs><style>#a .node{fill:#fff}</style><path marker-end="url(#m)" d="M0 0"/><use href="#m"/><text>neo-host</text>';
		const out = cleanSvg(svg(inside));
		expect(out).toContain('marker-end="url(#m)"');
		expect(out).toContain('href="#m"');
		expect(out).toContain("fill:#fff");
		expect(out).toContain("neo-host");
	});

	it("gives nothing for a text that is no drawing", () => {
		expect(cleanSvg("<html><body>no</body></html>")).toBe("");
		expect(cleanSvg("<svg")).toBe("");
	});
});

class FakeWorker {
	static made: FakeWorker[] = [];
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	asked: { id: number; text: string; theme: string }[] = [];
	ended = false;
	constructor() {
		FakeWorker.made.push(this);
	}
	postMessage(message: { id: number; text: string; theme: string }) {
		this.asked.push(message);
	}
	terminate() {
		this.ended = true;
	}
	answer(data: object) {
		this.onmessage?.({ data: { id: this.asked.at(-1)?.id, ...data } });
	}
}
const drawer = () => createDrawer(() => new FakeWorker() as never);

afterEach(() => {
	FakeWorker.made = [];
	vi.useRealTimers();
});

describe("the drawer", () => {
	it("draws one at a time and remembers what it drew", async () => {
		const draw = drawer();
		const one = draw("flowchart TD\n A-->B", "light");
		const two = draw("pie", "light");
		await vi.waitFor(() => expect(FakeWorker.made[0]?.asked).toHaveLength(1));
		FakeWorker.made[0]?.answer({ svg: svg("<text>1</text>"), width: 10 });
		await expect(one).resolves.toMatchObject({ ok: true, width: 10 });
		await vi.waitFor(() => expect(FakeWorker.made[0]?.asked).toHaveLength(2));
		FakeWorker.made[0]?.answer({ error: "bad", line: 3 });
		await expect(two).resolves.toEqual({ ok: false, reason: "bad", line: 3 });
		await expect(draw("flowchart TD\n A-->B", "light")).resolves.toMatchObject({
			ok: true,
		});
		expect(FakeWorker.made[0]?.asked).toHaveLength(2);
	});

	it("ends a drawing that takes too long and goes on with the next", async () => {
		vi.useFakeTimers();
		const draw = drawer();
		const slow = draw("slow", "dark");
		const next = draw("next", "dark");
		await vi.advanceTimersByTimeAsync(0);
		FakeWorker.made[0]?.answer({ ready: true });
		await vi.advanceTimersByTimeAsync(DRAW_LIMIT_MS + 1);
		await expect(slow).resolves.toEqual({
			ok: false,
			reason: "Drawing it takes too long.",
		});
		expect(FakeWorker.made[0]?.ended).toBe(true);
		await vi.advanceTimersByTimeAsync(0);
		FakeWorker.made[1]?.answer({ svg: svg(""), width: 1 });
		await expect(next).resolves.toMatchObject({ ok: true });
	});

	it("says so when the worker cannot run", async () => {
		const draw = drawer();
		const one = draw("x", "dark");
		await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(1));
		FakeWorker.made[0]?.answer({ ready: true });
		FakeWorker.made[0]?.onerror?.({});
		await expect(one).resolves.toEqual({
			ok: false,
			reason: "The drawing could not be made.",
		});
	});
});

describe("cleanSvg and the colours", () => {
	it("keeps what colours the drawing is made with, which the root carries", () => {
		const made = cleanSvg(
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 20" width="100%" style="--_mb:#eee;--_nt:#222;max-width: 10px; width:100%;background:url(https://example.com/a.png)"><rect fill="var(--_mb)"/></svg>',
		);
		expect(made).toContain("--_mb:#eee");
		expect(made).toContain("--_nt:#222");
		expect(made).not.toContain("max-width");
		expect(made).not.toContain("example.com");
		expect(made).toContain('width="10"');
		expect(made).toContain('height="20"');
	});
});

it("a part of a kind of diagram that could not be fetched is said as such, and a new worker asks again", async () => {
	FakeWorker.made = [];
	const draw = createDrawer(() => new FakeWorker() as never);
	const first = draw("mindmap", "light");
	await vi.waitFor(() => expect(FakeWorker.made[0]?.asked.length).toBe(1));
	const [worker] = FakeWorker.made as [FakeWorker];
	worker.onmessage?.({ data: { id: worker.asked[0]?.id, notLoaded: true } });
	expect(await first).toEqual({ ok: false, reason: NOT_LOADED });
	expect(worker.ended).toBe(true);
	void draw("mindmap", "light");
	await vi.waitFor(() => expect(FakeWorker.made[1]?.asked.length).toBe(1));
});
