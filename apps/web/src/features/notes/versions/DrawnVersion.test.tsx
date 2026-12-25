// A kept version of a page with drawn things, and its comparison: nothing is hidden behind a tab or a fold, and a changed
// formula or name shows both forms instead of the two run together.
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import {
	box,
	diagram,
	formula,
	line,
	type Node,
	p,
	t,
	tab,
	tabs,
} from "../editor/drawn-fixture";
import { installEditorDom } from "../editor/test-dom";
import { VersionPage, type VersionPageProps } from "./VersionPage";

const show = (props: VersionPageProps) =>
	render(
		<ToastProvider>
			<VersionPage {...props} />
		</ToastProvider>,
	);

const drawn: string[] = [];
vi.mock("../editor/diagram-draw", () => ({
	drawDiagram: async (text: string) => {
		drawn.push(text);
		return { ok: true, svg: "<svg/>", width: 10 };
	},
}));

beforeEach(() => {
	installEditorDom();
	vi.stubGlobal("IntersectionObserver", undefined);
	URL.createObjectURL = () => "blob:neo-host/1";
	URL.revokeObjectURL = () => {};
	drawn.length = 0;
});

const page = (tex: string, name: string, node: string): Node[] => [
	box("tip", "folded words", { folded: true }),
	formula(tex),
	diagram("flowchart TD", `  A --> ${node}`),
	tabs(tab(name, p(t("first words"))), tab("two", line("second"))),
	p(t("end")),
];

it("shows a version with every tab, and the drawn things", async () => {
	const { container } = show({
		changes: false,
		content: page("a^2", "build-vm", "nas"),
		pageNow: null,
	});
	await waitFor(() =>
		expect(container.querySelectorAll(".katex").length).toBeGreaterThan(1),
	);
	// every tab can be chosen, one is shown
	expect(screen.getAllByRole("tab")).toHaveLength(2);
});

it("shows old and new of a changed formula, name and diagram in a comparison", async () => {
	const { container } = show({
		changes: true,
		content: page("a^2", "build-vm", "nas"),
		pageNow: page("a^3", "mail-vm", "host"),
	});
	await waitFor(() =>
		expect(container.querySelectorAll(".nt-math .katex")).toHaveLength(3),
	);
	const sources = [...container.querySelectorAll(".nt-math annotation")].map(
		(e) => e.textContent,
	);
	expect(sources).toEqual(["a^2", "a^3", "x_{second}"]);
	expect(container.querySelector(".nt-math del annotation")?.textContent).toBe(
		"a^2",
	);
	const names = [...container.querySelectorAll(".nt-tab-heading")].map(
		(e) => e.textContent,
	);
	expect(names).toEqual(["build-vmmail-vm", "two"]);
	expect(container.querySelector(".nt-tab-heading del")?.textContent).toBe(
		"build-vm",
	);
	// all tabs and every box are open
	expect(screen.queryByRole("tab")).toBeNull();
	expect(container.textContent).toContain("first words");
	expect(container.querySelector(".nt-box .nt-folded")).toBeNull();
	// the drawing is of the page as it is now, not of the two texts mixed
	await waitFor(() => expect(drawn).toContain("flowchart TD\n  A --> host"));
	expect(drawn.join()).not.toContain("nashost");
});
