import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { item } from "../test-fixtures";
import { initialDraft } from "./model";
import { Result } from "./RestoreSheet";

// Where a copy of a server's app ended up: what neod could not place on the server again is on this host, and the screen says so.

vi.mock("@/components/shell/nav", () => ({
	NavLink: ({ href, ...props }: { href: string }) => (
		<a href={href} {...props} />
	),
}));

const project = item({
	id: "srv-1",
	kind: "server-project",
	name: "box › notes",
	group: "server:srv-1",
});

const HERE = "/var/lib/neo/restored/srv-1-volumes-20261224";

const show = (result: Record<string, unknown>) =>
	render(
		<Result
			item={project}
			draft={{ ...initialDraft(project, { pointId: "p" }), mode: "copy" }}
			result={result}
			config={undefined}
			dumps={[]}
			on={() => ""}
		/>,
	);

describe("a copy of a server's app", () => {
	it("on the server says so", () => {
		show({ restoredToAll: ["/srv/a.neo-restored-1"], restoredHere: [] });
		expect(screen.getByText("The copy is on the server")).toBeTruthy();
		expect(screen.queryByRole("link")).toBeNull();
	});

	it("on this host is not said to be on the server, and leads to its folder", () => {
		show({
			restoredToAll: [],
			restoredHere: [`${HERE}/volume-abc`],
			restoredHereDir: HERE,
		});
		expect(screen.getByText("The copy is on this host")).toBeTruthy();
		expect(document.body.textContent).toContain(
			`On this host, not on the server: ${HERE}/volume-abc.`,
		);
		expect(document.body.textContent).not.toContain("is on the server");
		expect(
			screen
				.getByRole("link", { name: /Open the folder in Files/ })
				.getAttribute("href"),
		).toBe(`/files?path=${encodeURIComponent(HERE)}`);
	});

	it("in both places names each", () => {
		show({
			restoredToAll: ["/srv/a.neo-restored-1"],
			restoredHere: [`${HERE}/volume-abc`],
			restoredHereDir: HERE,
		});
		expect(
			screen.getByText("The copy is on the server and on this host"),
		).toBeTruthy();
		expect(document.body.textContent).toContain(
			"On the server: /srv/a.neo-restored-1.",
		);
	});
});
