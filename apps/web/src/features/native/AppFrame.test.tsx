import { act, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResponsiveTable } from "@/components/ui/table";
import { useWindowVisible } from "@/lib/window";
import { mockViewport } from "@/test/media";
import { mockResizeObserver } from "@/test/resize";
import { AppFrame } from "./AppFrame";
import { type AppHost, useAppHost, useWideLayout } from "./app-host";

type Observer = ReturnType<typeof mockResizeObserver>;
let observer: Observer;
beforeEach(() => {
	mockViewport(true);
	observer = mockResizeObserver(900);
});
afterEach(() => observer.restore());

const base: Omit<AppHost, "wide"> = {
	kind: "window",
	app: "docker",
	visible: true,
	setImmersive: vi.fn(),
	setBadge: vi.fn(),
	back: vi.fn(),
};

const seen: AppHost[] = [];
function Spy() {
	const h = useAppHost();
	if (h) seen.push(h);
	return null;
}

function Seen() {
	return <p data-testid="v">{String(useWindowVisible())}</p>;
}

function Probe() {
	return <p data-testid="wide">{String(useWideLayout())}</p>;
}

const frame = (
	props: { children?: React.ReactNode; sidebar?: React.ReactNode } = {},
) => (
	<AppFrame app="docker" host={base} sidebar={props.sidebar}>
		{props.children ?? <Probe />}
	</AppFrame>
);

describe("AppFrame", () => {
	it("names its app and is wide at 640 px and more", () => {
		observer = mockResizeObserver(640);
		const { container } = render(frame());
		const el = container.querySelector("[data-app-frame]");
		expect(el?.getAttribute("data-app-frame")).toBe("docker");
		expect(el?.getAttribute("data-layout")).toBe("wide");
		expect(el?.classList.contains("nx-frame")).toBe(true);
		expect(screen.getByTestId("wide").textContent).toBe("true");
	});

	it("is compact below 640 px, whatever the viewport", () => {
		observer = mockResizeObserver(639);
		const { container } = render(frame());
		expect(
			container.querySelector("[data-app-frame]")?.getAttribute("data-layout"),
		).toBe("compact");
		expect(screen.getByTestId("wide").textContent).toBe("false");
	});

	it("follows its width when it is resized", () => {
		const { container } = render(frame());
		expect(screen.getByTestId("wide").textContent).toBe("true");
		observer.resize(500);
		expect(screen.getByTestId("wide").textContent).toBe("false");
		expect(
			container.querySelector("[data-app-frame]")?.getAttribute("data-layout"),
		).toBe("compact");
		observer.resize(700);
		expect(screen.getByTestId("wide").textContent).toBe("true");
	});

	it("keeps the last width when the frame is hidden (width 0)", () => {
		render(frame());
		observer.resize(500);
		observer.resize(0);
		expect(screen.getByTestId("wide").textContent).toBe("false");
	});

	it("falls back to the viewport until it has a width", () => {
		observer.restore();
		mockViewport(false);
		render(frame());
		expect(screen.getByTestId("wide").textContent).toBe("false");
		mockViewport(true);
		render(frame());
		expect(screen.getAllByTestId("wide")[1]?.textContent).toBe("true");
	});

	it("provides the host with the measured width and the given fields", () => {
		seen.length = 0;
		render(frame({ children: <Spy /> }));
		const last = seen.at(-1);
		expect(last).toMatchObject({ kind: "window", app: "docker", wide: true });
		expect(last?.back).toBe(base.back);
	});

	describe("measured (G2 A2 M-1)", () => {
		it("is false until the frame has reported its width, then true", () => {
			observer.restore();
			let report: (width: number) => void = () => {};
			globalThis.ResizeObserver = class {
				constructor(callback: (entries: unknown[]) => void) {
					report = (width) =>
						act(() => callback([{ contentRect: { width, height: 0 } }]));
				}
				observe() {}
				unobserve() {}
				disconnect() {}
			} as unknown as typeof ResizeObserver;
			seen.length = 0;
			render(frame({ children: <Spy /> }));
			expect(seen.at(-1)?.measured).toBe(false);
			report(500);
			expect(seen.at(-1)?.measured).toBe(true);
			expect(seen.at(-1)?.wide).toBe(false);
		});

		it("is true where nothing can measure (no ResizeObserver), so a page never waits for ever", () => {
			observer.restore();
			seen.length = 0;
			render(frame({ children: <Spy /> }));
			expect(seen.at(-1)?.measured).toBe(true);
		});
	});

	it("shows the sidebar column only while the frame is wide", () => {
		render(frame({ sidebar: <nav aria-label="Docker sections">side</nav> }));
		expect(
			screen.getByRole("navigation", { name: "Docker sections" }),
		).toBeTruthy();
		observer.resize(600);
		expect(
			screen.queryByRole("navigation", { name: "Docker sections" }),
		).toBeNull();
	});
});

describe("useWindowVisible inside an app host", () => {
	it("is false in a hidden host without a window", () => {
		render(
			<AppFrame app="docker" host={{ ...base, visible: false }}>
				<Seen />
			</AppFrame>,
		);
		expect(screen.getByTestId("v").textContent).toBe("false");
	});

	it("is true outside any host", () => {
		expect(renderHook(() => useWindowVisible()).result.current).toBe(true);
	});
});

describe("ResponsiveTable in a frame", () => {
	const columns = [{ key: "name", label: "Name" }];
	const rows = [{ id: "a", name: "alpha" }];
	const table = (
		<ResponsiveTable
			columns={columns}
			rows={rows}
			rowKey={(r) => r.id}
			title={(r) => r.name}
		/>
	);

	it("renders cards in a 600 px frame on a wide viewport", () => {
		observer = mockResizeObserver(600);
		render(
			<AppFrame app="docker" host={base}>
				{table}
			</AppFrame>,
		);
		expect(screen.queryByRole("table")).toBeNull();
		expect(document.querySelectorAll(".lrow")).toHaveLength(1);
	});

	it("renders a table in a 900 px frame on a narrow viewport", () => {
		mockViewport(false);
		render(
			<AppFrame app="docker" host={base}>
				{table}
			</AppFrame>,
		);
		expect(screen.getByRole("table")).toBeTruthy();
	});
});
