import { act, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ThemeProvider, useTheme } from "@/lib/theme";
import { mockViewport } from "@/test/media";

const wrapper = ({ children }: { children: ReactNode }) => (
	<ThemeProvider>{children}</ThemeProvider>
);

const applied = () => document.documentElement.dataset.theme;

function Reader({ id }: { id: string }) {
	const { theme, toggle } = useTheme();
	return (
		<button type="button" onClick={toggle}>
			{id}:{theme}
		</button>
	);
}

describe("ThemeProvider", () => {
	it("defaults to dark, toggles to light, and keeps the choice after a reload", () => {
		const first = renderHook(() => useTheme(), { wrapper });
		expect(applied()).toBe("dark");

		act(() => first.result.current.toggle());
		expect(applied()).toBe("light");
		first.unmount();

		// A fresh mount stands in for a page reload: it must read the persisted choice.
		renderHook(() => useTheme(), { wrapper });
		expect(applied()).toBe("light");
	});

	it("shares one state between every consumer", () => {
		render(
			<ThemeProvider>
				<Reader id="a" />
				<Reader id="b" />
			</ThemeProvider>,
		);

		act(() => screen.getByText("a:dark").click());

		expect(screen.getByText("a:light")).toBeTruthy();
		expect(screen.getByText("b:light")).toBeTruthy();
	});

	it("fails loudly outside a provider", () => {
		expect(() => renderHook(() => useTheme())).toThrow(/ThemeProvider/);
	});
});

describe("Auto: the theme follows the system (native UI spec 11)", () => {
	it("nothing stored is Auto, and the applied theme follows the system", () => {
		mockViewport(true, { scheme: "light" });
		const { result } = renderHook(() => useTheme(), { wrapper });
		expect(result.current.choice).toBe("auto");
		expect(result.current.theme).toBe("light");
		expect(applied()).toBe("light");
	});

	it("an Auto theme flips live when the system switches", () => {
		const system = mockViewport(true, { scheme: "dark" });
		const { result } = renderHook(() => useTheme(), { wrapper });
		expect(applied()).toBe("dark");
		system.setScheme("light");
		expect(applied()).toBe("light");
		expect(result.current.theme).toBe("light");
		expect(result.current.choice).toBe("auto");
		system.setScheme("dark");
		expect(applied()).toBe("dark");
	});

	it("a stored dark or light stays as the owner chose it, whatever the system says", () => {
		const system = mockViewport(true, { scheme: "light" });
		// A choice made with the Auto / Light / Dark switch carries the migration marker (see the migration tests below).
		localStorage.setItem("neo-theme:v2", "1");
		localStorage.setItem("neo-theme", "dark");
		const dark = renderHook(() => useTheme(), { wrapper });
		expect(dark.result.current.choice).toBe("dark");
		expect(applied()).toBe("dark");
		system.setScheme("dark");
		system.setScheme("light");
		expect(applied()).toBe("dark");
		dark.unmount();

		localStorage.setItem("neo-theme", "light");
		system.setScheme("dark");
		const light = renderHook(() => useTheme(), { wrapper });
		expect(light.result.current.choice).toBe("light");
		expect(applied()).toBe("light");
	});

	// The old provider wrote the applied theme on every mount, so every browser that ever opened neo holds a "dark" nobody
	// chose. That one becomes Auto once; a "light" could only come from a click and stays.
	describe("the one-time migration of what the old provider stored", () => {
		it("a legacy dark becomes Auto, which follows a light system", () => {
			mockViewport(true, { scheme: "light" });
			localStorage.setItem("neo-theme", "dark");
			const { result } = renderHook(() => useTheme(), { wrapper });
			expect(result.current.choice).toBe("auto");
			expect(applied()).toBe("light");
			expect(localStorage.getItem("neo-theme")).toBe("auto");
		});

		it("a legacy light stays Light", () => {
			mockViewport(true, { scheme: "dark" });
			localStorage.setItem("neo-theme", "light");
			const { result } = renderHook(() => useTheme(), { wrapper });
			expect(result.current.choice).toBe("light");
			expect(applied()).toBe("light");
		});

		it("a dark chosen afterwards sticks across reloads, whatever the system says", () => {
			const system = mockViewport(true, { scheme: "light" });
			localStorage.setItem("neo-theme", "dark");
			const first = renderHook(() => useTheme(), { wrapper });
			expect(first.result.current.choice).toBe("auto");
			act(() => first.result.current.setChoice("dark"));
			first.unmount();

			const second = renderHook(() => useTheme(), { wrapper });
			expect(second.result.current.choice).toBe("dark");
			expect(applied()).toBe("dark");
			system.setScheme("dark");
			system.setScheme("light");
			expect(applied()).toBe("dark");
			second.unmount();

			// and a third load, after the marker has been written by both
			const third = renderHook(() => useTheme(), { wrapper });
			expect(third.result.current.choice).toBe("dark");
		});

		it("nothing stored needs no migration and stays Auto", () => {
			mockViewport(true, { scheme: "light" });
			const { result } = renderHook(() => useTheme(), { wrapper });
			expect(result.current.choice).toBe("auto");
		});
	});

	it("a stored 'auto' is Auto", () => {
		mockViewport(true, { scheme: "light" });
		localStorage.setItem("neo-theme", "auto");
		const { result } = renderHook(() => useTheme(), { wrapper });
		expect(result.current.choice).toBe("auto");
		expect(applied()).toBe("light");
	});

	it("an unknown stored value is Auto", () => {
		mockViewport(true, { scheme: "dark" });
		localStorage.setItem("neo-theme", "sepia");
		expect(
			renderHook(() => useTheme(), { wrapper }).result.current.choice,
		).toBe("auto");
	});

	it("setChoice stores the choice and applies it; Auto goes back to following the system", () => {
		const system = mockViewport(true, { scheme: "dark" });
		const { result } = renderHook(() => useTheme(), { wrapper });
		act(() => result.current.setChoice("light"));
		expect(localStorage.getItem("neo-theme")).toBe("light");
		expect(applied()).toBe("light");
		expect(result.current.choice).toBe("light");

		act(() => result.current.setChoice("auto"));
		expect(result.current.choice).toBe("auto");
		expect(applied()).toBe("dark");
		system.setScheme("light");
		expect(applied()).toBe("light");
		expect(localStorage.getItem("neo-theme")).toBe("auto");
	});

	it("setTheme sets an explicit choice (existing callers keep working)", () => {
		mockViewport(true, { scheme: "dark" });
		const { result } = renderHook(() => useTheme(), { wrapper });
		act(() => result.current.setTheme("light"));
		expect(result.current.choice).toBe("light");
		expect(localStorage.getItem("neo-theme")).toBe("light");
	});

	it("toggle from Auto stores the opposite of the applied theme", () => {
		mockViewport(true, { scheme: "dark" });
		const dark = renderHook(() => useTheme(), { wrapper });
		act(() => dark.result.current.toggle());
		expect(localStorage.getItem("neo-theme")).toBe("light");
		expect(dark.result.current.choice).toBe("light");
		dark.unmount();

		localStorage.clear();
		mockViewport(true, { scheme: "light" });
		const light = renderHook(() => useTheme(), { wrapper });
		act(() => light.result.current.toggle());
		expect(localStorage.getItem("neo-theme")).toBe("dark");
	});

	it("toggle from an explicit choice flips it", () => {
		mockViewport(true, { scheme: "dark" });
		localStorage.setItem("neo-theme", "dark");
		const { result } = renderHook(() => useTheme(), { wrapper });
		act(() => result.current.toggle());
		expect(result.current.choice).toBe("light");
		act(() => result.current.toggle());
		expect(result.current.choice).toBe("dark");
	});

	it("without matchMedia (no system answer) Auto is dark, as before", () => {
		(window as { matchMedia?: unknown }).matchMedia = undefined;
		const { result } = renderHook(() => useTheme(), { wrapper });
		expect(result.current.theme).toBe("dark");
		expect(result.current.choice).toBe("auto");
	});

	it("an unreadable storage is Auto and does not throw", () => {
		mockViewport(true, { scheme: "light" });
		const get = Storage.prototype.getItem;
		Storage.prototype.getItem = () => {
			throw new Error("blocked");
		};
		try {
			const { result } = renderHook(() => useTheme(), { wrapper });
			expect(result.current.choice).toBe("auto");
			expect(applied()).toBe("light");
		} finally {
			Storage.prototype.getItem = get;
		}
	});
});

describe("the browser's theme colour (PWA status bar, native UI spec 8)", () => {
	const metas = () => [
		...document.head.querySelectorAll<HTMLMetaElement>(
			'meta[name="theme-color"]',
		),
	];

	function addMetas() {
		for (const [media, content] of [
			["(prefers-color-scheme: dark)", "#000000"],
			["(prefers-color-scheme: light)", "#fafafa"],
		] as const) {
			const meta = document.createElement("meta");
			meta.name = "theme-color";
			meta.media = media;
			meta.content = content;
			document.head.append(meta);
		}
	}
	const contents = () => metas().map((m) => m.content);

	beforeEach(() => {
		for (const meta of metas()) meta.remove();
		addMetas();
	});
	afterEach(() => {
		for (const meta of metas()) meta.remove();
	});

	it("Auto leaves the two media-specific colours as they are", () => {
		mockViewport(true, { scheme: "light" });
		renderHook(() => useTheme(), { wrapper });
		expect(contents()).toEqual(["#000000", "#fafafa"]);
	});

	it("choosing Light sets both colours to the light page background", () => {
		mockViewport(true, { scheme: "dark" });
		const { result } = renderHook(() => useTheme(), { wrapper });
		act(() => result.current.setChoice("light"));
		expect(contents()).toEqual(["#fafafa", "#fafafa"]);
	});

	it("choosing Dark sets both colours to black", () => {
		mockViewport(true, { scheme: "light" });
		const { result } = renderHook(() => useTheme(), { wrapper });
		act(() => result.current.setChoice("dark"));
		expect(contents()).toEqual(["#000000", "#000000"]);
	});

	it("going back to Auto restores the two media-specific values", () => {
		mockViewport(true, { scheme: "dark" });
		const { result } = renderHook(() => useTheme(), { wrapper });
		act(() => result.current.setChoice("light"));
		act(() => result.current.setChoice("auto"));
		expect(contents()).toEqual(["#000000", "#fafafa"]);
	});

	it("a stored explicit choice applies from the first render", () => {
		mockViewport(true, { scheme: "dark" });
		localStorage.setItem("neo-theme", "light");
		renderHook(() => useTheme(), { wrapper });
		expect(contents()).toEqual(["#fafafa", "#fafafa"]);
	});

	it("a page without theme-color tags is fine", () => {
		for (const meta of metas()) meta.remove();
		mockViewport(true);
		const { result } = renderHook(() => useTheme(), { wrapper });
		expect(() => act(() => result.current.setChoice("light"))).not.toThrow();
	});
});
