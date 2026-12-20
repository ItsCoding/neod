import { defaultDesktopPrefs, type ServiceApp } from "@neo/shared";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { buildRegistry, type RegistryEntry } from "./app-registry";
import { CustomizeDialog } from "./CustomizeDialog";

const URL1 = "/api/desktop/icon/aaaaaaaaaaaa?v=0123456789ab";
const service = (iconUrl: string | null): ServiceApp => ({
	routeId: "aaaaaaaaaaaa",
	label: "wiki",
	title: "Wiki",
	origin: "https://wiki.lab.example.test",
	owner: { kind: "stack", name: "wiki" },
	auth: "neo",
	frame: "ok",
	checkedAt: null,
	iconUrl,
});

const entryFor = (
	iconUrl: string | null,
	prefs = defaultDesktopPrefs(),
): RegistryEntry => {
	const found = buildRegistry({
		apps: [],
		services: [service(iconUrl)],
		prefs,
		url: { zone: "lab.example.test", panelOrigins: [], routes: [] },
	}).find((e) => e.ref === "svc:aaaaaaaaaaaa");
	if (!found) throw new Error("no entry");
	return found;
};

describe("CustomizeDialog: use the app's own icon", () => {
	it("offers the box, on by default, only for an app that has an icon of its own", () => {
		const prefs = defaultDesktopPrefs();
		const { unmount } = render(
			<CustomizeDialog
				entry={entryFor(URL1)}
				prefs={prefs}
				onPrefs={() => {}}
				onClose={() => {}}
			/>,
		);
		const box = screen.getByRole("checkbox", { name: /own icon/i });
		expect((box as HTMLInputElement).checked).toBe(true);
		// the picker is not needed while the app's own icon is used
		expect(screen.queryByRole("group", { name: "Icon" })).toBeNull();
		unmount();

		render(
			<CustomizeDialog
				entry={entryFor(null)}
				prefs={prefs}
				onPrefs={() => {}}
				onClose={() => {}}
			/>,
		);
		expect(screen.queryByRole("checkbox", { name: /own icon/i })).toBeNull();
		expect(screen.getByRole("group", { name: "Icon" })).toBeTruthy();
	});

	it("saving with the box on stores no icon (the default is the app's own)", async () => {
		const onPrefs = vi.fn();
		render(
			<CustomizeDialog
				entry={entryFor(URL1)}
				prefs={defaultDesktopPrefs()}
				onPrefs={onPrefs}
				onClose={() => {}}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		// nothing changed: the preferences are the same object
		expect(onPrefs).toHaveBeenCalledWith(
			expect.objectContaining({ overrides: {} }),
		);
	});

	it("switching the box off and picking a glyph stores that built-in icon, which then wins", async () => {
		const onPrefs = vi.fn();
		render(
			<CustomizeDialog
				entry={entryFor(URL1)}
				prefs={defaultDesktopPrefs()}
				onPrefs={onPrefs}
				onClose={() => {}}
			/>,
		);
		await userEvent.click(screen.getByRole("checkbox", { name: /own icon/i }));
		await userEvent.click(screen.getByRole("button", { name: "database" }));
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		const saved = onPrefs.mock.calls[0]?.[0];
		expect(saved.overrides["svc:aaaaaaaaaaaa"]).toEqual({
			icon: { kind: "builtin", name: "database" },
		});
		// and the registry shows it instead of the picture
		const again = entryFor(URL1, saved);
		expect(again.icon).toBe("database");
		expect(again.iconUrl).toBeUndefined();
	});

	it("switching the box off and keeping the usual glyph is an explicit choice of that glyph", async () => {
		const onPrefs = vi.fn();
		render(
			<CustomizeDialog
				entry={entryFor(URL1)}
				prefs={defaultDesktopPrefs()}
				onPrefs={onPrefs}
				onClose={() => {}}
			/>,
		);
		await userEvent.click(screen.getByRole("checkbox", { name: /own icon/i }));
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		const saved = onPrefs.mock.calls[0]?.[0];
		expect(saved.overrides["svc:aaaaaaaaaaaa"]).toEqual({
			icon: { kind: "builtin", name: "globe" },
		});
	});

	it("an owner who chose a glyph earlier sees the box off", () => {
		const prefs = {
			...defaultDesktopPrefs(),
			overrides: {
				"svc:aaaaaaaaaaaa": { icon: { kind: "builtin", name: "server" } },
			},
		} as ReturnType<typeof defaultDesktopPrefs>;
		render(
			<CustomizeDialog
				entry={entryFor(URL1, prefs)}
				prefs={prefs}
				onPrefs={() => {}}
				onClose={() => {}}
			/>,
		);
		expect(
			(screen.getByRole("checkbox", { name: /own icon/i }) as HTMLInputElement)
				.checked,
		).toBe(false);
	});

	it("has no accessibility violations", async () => {
		render(
			<CustomizeDialog
				entry={entryFor(URL1)}
				prefs={defaultDesktopPrefs()}
				onPrefs={() => {}}
				onClose={() => {}}
			/>,
		);
		expect((await axe(screen.getByRole("dialog"))).violations).toEqual([]);
	});
});

describe("CustomizeDialog: Open in (milestone AI)", () => {
	const open = () => screen.getByLabelText("Open in") as HTMLSelectElement;

	it("a service offers Desktop window (the default) and Browser tab", () => {
		render(
			<CustomizeDialog
				entry={entryFor(URL1)}
				prefs={defaultDesktopPrefs()}
				onPrefs={() => {}}
				onClose={() => {}}
			/>,
		);
		expect(open().value).toBe("window");
		expect([...open().options].map((o) => o.textContent)).toEqual([
			"Desktop window",
			"Browser tab",
		]);
	});

	it("choosing Browser tab stores it with the app's ref; the registry then starts it in a tab", async () => {
		const onPrefs = vi.fn();
		render(
			<CustomizeDialog
				entry={entryFor(URL1)}
				prefs={defaultDesktopPrefs()}
				onPrefs={onPrefs}
				onClose={() => {}}
			/>,
		);
		await userEvent.selectOptions(open(), "tab");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		const saved = onPrefs.mock.calls[0]?.[0];
		expect(saved.overrides["svc:aaaaaaaaaaaa"]).toEqual({ openIn: "tab" });
		expect(entryFor(URL1, saved).open.how).toBe("tab-service");
	});

	it("going back to Desktop window removes the setting again", async () => {
		const onPrefs = vi.fn();
		const prefs = {
			...defaultDesktopPrefs(),
			overrides: { "svc:aaaaaaaaaaaa": { openIn: "tab" } },
		} as ReturnType<typeof defaultDesktopPrefs>;
		render(
			<CustomizeDialog
				entry={entryFor(URL1, prefs)}
				prefs={prefs}
				onPrefs={onPrefs}
				onClose={() => {}}
			/>,
		);
		expect(open().value).toBe("tab");
		await userEvent.selectOptions(open(), "window");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(onPrefs.mock.calls[0]?.[0].overrides).toEqual({});
	});

	it("a link (which always opens in a tab) does not offer it", () => {
		const base = entryFor(URL1);
		render(
			<CustomizeDialog
				entry={{ ...base, kind: "public" }}
				prefs={defaultDesktopPrefs()}
				onPrefs={() => {}}
				onClose={() => {}}
			/>,
		);
		expect(screen.queryByLabelText("Open in")).toBeNull();
	});

	it("has no accessibility violations with the control", async () => {
		render(
			<CustomizeDialog
				entry={entryFor(URL1)}
				prefs={defaultDesktopPrefs()}
				onPrefs={() => {}}
				onClose={() => {}}
			/>,
		);
		expect((await axe(screen.getByRole("dialog"))).violations).toEqual([]);
	});
});
