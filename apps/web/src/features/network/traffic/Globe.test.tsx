import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { mockViewport } from "@/test/media";
import { result } from "./fixtures";
import { Globe } from "./Globe";
import { GlobeEngine } from "./globe-engine";
import { HOME, INITIAL_VIEW, project, rotation, toVec } from "./globe-math";
import { buildGlobeModel } from "./globe-model";
import { fakeContext } from "./test-utils";

const BOX = { width: 800, height: 486 };
const CX = BOX.width / 2;
const CY = BOX.height / 2;
const R = Math.min(CX, CY) - 36;

/** Where a place sits on the opening view of the globe, in the canvas box. */
function screenOf(lat: number, lon: number) {
	const p = project(
		rotation(INITIAL_VIEW.lon, INITIAL_VIEW.lat),
		toVec(lat, lon),
	);
	return { x: CX + R * p[0], y: CY - R * p[1] };
}

const model = () =>
	buildGlobeModel(result(), {
		bytesOff: false,
		liveIps: new Set(),
		allLive: false,
	});

function move(canvas: Element, x: number, y: number) {
	act(() => {
		canvas.dispatchEvent(
			new MouseEvent("pointermove", { clientX: x, clientY: y, bubbles: true }),
		);
	});
}
function press(
	canvas: Element,
	type: "pointerdown" | "pointerup",
	x: number,
	y: number,
) {
	act(() => {
		canvas.dispatchEvent(
			new MouseEvent(type, { clientX: x, clientY: y, bubbles: true }),
		);
	});
}

let rafs: FrameRequestCallback[] = [];
beforeEach(() => {
	mockViewport(true); // matchMedia answers yes to every query: reduced motion included
	rafs = [];
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
		() => fakeContext() as never,
	);
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
		...BOX,
		x: 0,
		y: 0,
		top: 0,
		left: 0,
		right: BOX.width,
		bottom: BOX.height,
		toJSON() {},
	});
	vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
		rafs.push(cb);
		return rafs.length;
	});
	vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const props = {
	phone: false,
	bytesOff: false,
	highlightId: null,
	onShowOnly: () => {},
};

describe("Globe", () => {
	it("hover on a known destination shows its card: name, source, IP and port, owner, bytes, country, AS organisation", () => {
		const { container } = render(<Globe model={model()} {...props} />);
		const canvas = container.querySelector("canvas") as HTMLCanvasElement;
		const at = screenOf(51.5, -0.1);
		move(canvas, at.x, at.y);
		const card = container.querySelector(".nf-tip") as HTMLElement;
		expect(within(card).getByText("cdn.example.net")).toBeTruthy();
		expect(within(card).getByText("DNS")).toBeTruthy();
		expect(within(card).getByText("New")).toBeTruthy();
		expect(within(card).getByText(/104\.18\.20\.10 · 443/)).toBeTruthy();
		expect(within(card).getByText("immich")).toBeTruthy();
		expect(card.textContent).toContain("120 MB");
		expect(card.textContent).toContain("Cloudflare, Inc.");
		expect(card.textContent).toMatch(/United States|US/);
	});

	it("leaving the destination hides the card, and open sky shows none", () => {
		const { container } = render(<Globe model={model()} {...props} />);
		const canvas = container.querySelector("canvas") as HTMLCanvasElement;
		const at = screenOf(51.5, -0.1);
		move(canvas, at.x, at.y);
		expect(container.querySelector(".nf-tip")).toBeTruthy();
		move(canvas, 20, 20);
		expect(container.querySelector(".nf-tip")).toBeNull();
	});

	it("hovering Home names the host", () => {
		const { container } = render(<Globe model={model()} {...props} />);
		const canvas = container.querySelector("canvas") as HTMLCanvasElement;
		const at = screenOf(HOME.lat, HOME.lon);
		move(canvas, at.x, at.y);
		expect(container.querySelector(".nf-tip")?.textContent).toContain(
			"neod (host)",
		);
	});

	it("a destination without a place sits on the ring around Home and is found there", () => {
		const { container } = render(<Globe model={model()} {...props} />);
		const canvas = container.querySelector("canvas") as HTMLCanvasElement;
		const home = screenOf(HOME.lat, HOME.lon);
		// the markers that orbit Home: 203.0.113.9 (no place), the LAN device, the tailnet peer and the tunnel host
		const m = model().markers.filter((x) => x.vec === null);
		expect(m.map((x) => x.label).sort()).toEqual(
			[
				"203.0.113.9",
				"macbook.lan",
				"photos.example.net",
				"pixel.example-tailnet.ts.net",
			].sort(),
		);
		const first = m[0];
		const ang = ((first?.orbit ?? 0) / m.length) * Math.PI * 2;
		const radius = 17 + ((first?.orbit ?? 0) % 2) * 9;
		move(
			canvas,
			home.x + Math.cos(ang) * radius,
			home.y + Math.sin(ang) * radius * 0.8,
		);
		expect(container.querySelector(".nf-tip")?.textContent).toContain(
			first?.label,
		);
	});

	it("a click pins the card and offers to show only that destination; Close unpins", async () => {
		const user = userEvent.setup();
		const onShowOnly = vi.fn();
		const { container } = render(
			<Globe model={model()} {...props} onShowOnly={onShowOnly} />,
		);
		const canvas = container.querySelector("canvas") as HTMLCanvasElement;
		const at = screenOf(52.5, 13.4);
		press(canvas, "pointerdown", at.x, at.y);
		press(canvas, "pointerup", at.x, at.y);
		const card = container.querySelector(".nf-tip.pinned") as HTMLElement;
		expect(within(card).getByText("image.tmdb.org")).toBeTruthy();
		await user.click(
			within(card).getByRole("button", { name: "Show only this destination" }),
		);
		expect(onShowOnly).toHaveBeenCalledWith(
			expect.objectContaining({ ip: "151.101.1.140", label: "image.tmdb.org" }),
		);
		expect(container.querySelector(".nf-tip")).toBeNull();

		press(canvas, "pointerdown", at.x, at.y);
		press(canvas, "pointerup", at.x, at.y);
		await user.click(screen.getByRole("button", { name: "Close" }));
		expect(container.querySelector(".nf-tip")).toBeNull();
	});

	it("says in words what the canvas shows, and has no accessibility violations", async () => {
		const { container } = render(<Globe model={model()} {...props} />);
		expect(
			screen.getByRole("img", { name: /Globe of 7 connection destinations/ }),
		).toBeTruthy();
		expect(container.querySelector(".sr-only")?.textContent).toContain(
			"7 destinations",
		);
		expect((await axe(container)).violations).toEqual([]);
	});

	it("does not draw while the page is hidden", () => {
		render(<Globe model={model()} {...props} />);
		const before = rafs.length;
		Object.defineProperty(document, "visibilityState", {
			value: "hidden",
			configurable: true,
		});
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		expect(window.cancelAnimationFrame).toHaveBeenCalled();
		const afterHidden = rafs.length;
		// a new model does not start the loop again while hidden
		expect(afterHidden).toBe(before);
		Object.defineProperty(document, "visibilityState", {
			value: "visible",
			configurable: true,
		});
	});
});

describe("GlobeEngine: motion", () => {
	function engine(reducedMotion: boolean) {
		const canvas = document.createElement("canvas");
		const e = new GlobeEngine(
			canvas,
			{ onHover() {}, onPin() {} },
			{ reducedMotion },
		);
		e.resize(800, 486, 1);
		e.setModel(model());
		return e;
	}

	it("keeps drawing frames while it auto-rotates", () => {
		engine(false);
		const frame = rafs.shift() as FrameRequestCallback;
		frame(1000);
		expect(rafs.length).toBe(1);
	});

	it("with reduced motion it draws a frame and then stops: no rotation, no pulses", () => {
		const e = engine(true);
		const frame = rafs.shift() as FrameRequestCallback;
		const before = (e as unknown as { lon0: number }).lon0;
		frame(1000);
		frame(2000);
		expect(rafs.length).toBe(0);
		expect((e as unknown as { lon0: number }).lon0).toBeCloseTo(before, 6);
	});

	it("a paused engine asks for no frames, and asks again when resumed", () => {
		const e = engine(false);
		e.setPaused(true);
		rafs.length = 0;
		e.setModel(model());
		e.highlight("x");
		expect(rafs.length).toBe(0);
		e.setPaused(false);
		expect(rafs.length).toBe(1);
	});

	it("an idle engine does not turn, but draws one still frame for a resize, new data, a theme change and a highlight", () => {
		const e = engine(false);
		(rafs.shift() as FrameRequestCallback)(1000);
		e.setIdle(true);
		while (rafs.length) (rafs.shift() as FrameRequestCallback)(1500);
		const lon = (e as unknown as { lon0: number }).lon0;
		for (const change of [
			() => e.resize(600, 400, 1),
			() => e.setModel(model()),
			() => e.theme(),
			() => e.highlight("x"),
		]) {
			change();
			expect(rafs.length).toBe(1);
			(rafs.shift() as FrameRequestCallback)(2000);
			expect(rafs.length).toBe(0);
		}
		expect((e as unknown as { lon0: number }).lon0).toBe(lon);
		e.setIdle(false);
		expect(rafs.length).toBe(1);
		(rafs.shift() as FrameRequestCallback)(3000);
		expect(rafs.length).toBe(1);
	});
});
