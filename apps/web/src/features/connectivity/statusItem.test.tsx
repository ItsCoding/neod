import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { OpenHrefProvider } from "@/features/desktop/context";
import { MenuBar } from "@/features/desktop/MenuBar";
import { PLACEHOLDER_APPS } from "@/features/desktop/test-apps";
import { renderDesktop, testController } from "@/features/desktop/test-utils";
import { status, target } from "./fixtures";
import { CONNECTIVITY_HREF, connectivityStatusItem } from "./statusItem";

describe("connectivityStatusItem", () => {
	it("is green while the internet is up and nothing else is down", () => {
		const item = connectivityStatusItem(status());
		expect(item).toMatchObject({
			id: "connectivity",
			label: "Internet online",
			tone: "ok",
			dot: true,
		});
	});

	it("is red when the internet is down, whatever else is", () => {
		const item = connectivityStatusItem(
			status({
				internet: {
					state: "down",
					since: 1,
					quorum: 2,
					up: 0,
					total: 3,
					uptime: { h24: 0.9, d7: null, d30: null },
				},
			}),
		);
		expect(item).toMatchObject({ label: "Internet offline", tone: "bad" });
	});

	it("is amber when the internet is up but a service is down, and neutral while it is still checking", () => {
		const base = status();
		const tunnelDown = {
			...base,
			targets: base.targets.map((t) =>
				t.builtin === "tunnel" ? { ...t, state: "down" as const } : t,
			),
		};
		expect(connectivityStatusItem(tunnelDown).tone).toBe("warn");
		// the amber is said in words too: the label is what a screen reader hears
		expect(connectivityStatusItem(tunnelDown).label).toBe(
			"Internet online, Cloudflare tunnel down",
		);
		const twoDown = {
			...base,
			targets: base.targets.map((t) =>
				t.builtin === "tunnel" || t.builtin === "tailscale"
					? { ...t, state: "down" as const }
					: t,
			),
		};
		expect(connectivityStatusItem(twoDown).label).toBe(
			"Internet online, Cloudflare tunnel down, Tailscale down",
		);
		const checking = connectivityStatusItem(
			status({
				internet: {
					...base.internet,
					state: "unknown",
					since: null,
					up: 0,
				},
			}),
		);
		expect(checking.tone).toBeUndefined();
		expect(checking.label).toBe("Internet checking");
	});

	it("the popover lists the internet, the tunnel, Tailscale and the NAS, and ends in a row that opens the tab", () => {
		const item = connectivityStatusItem(status());
		const rows = (item.menu ?? []).filter((e) => "node" in e);
		// the internet, the tunnel, Tailscale and the NAS (switched on but without a share)
		expect(rows).toHaveLength(4);
		const last = item.menu?.at(-1);
		expect(last).toMatchObject({ href: CONNECTIVITY_HREF });
	});

	it("a service that is switched off or deleted has no row", () => {
		const base = status();
		const item = connectivityStatusItem({
			...base,
			targets: [
				...base.targets.filter((t) => t.builtin !== "nas"),
				target({
					id: "default-nas",
					builtin: "nas",
					kind: "builtin",
					group: "service",
					enabled: false,
					state: "off",
				}),
			],
		});
		expect((item.menu ?? []).filter((e) => "node" in e)).toHaveLength(3);
	});
});

describe("the menu bar with the connectivity item", () => {
	it("shows a button with the dot, opens a popover with the four rows, and its last row opens the page in a window", async () => {
		const user = userEvent.setup();
		const open = vi.fn();
		const base = status();
		renderDesktop(
			<OpenHrefProvider value={open}>
				<MenuBar
					apps={PLACEHOLDER_APPS}
					onLauncher={() => {}}
					onShortcuts={() => {}}
					status={[
						connectivityStatusItem({
							...base,
							targets: base.targets.map((t) =>
								t.builtin === "tunnel"
									? { ...t, state: "down" as const, detail: "stopped" }
									: t,
							),
						}),
					]}
				/>
			</OpenHrefProvider>,
			testController(),
		);
		const button = screen.getByRole("button", {
			name: "Internet online, Cloudflare tunnel down",
		});
		expect(button.className).toContain("is-warn");
		expect(button.querySelector(".mb-dot")).not.toBeNull();
		await user.click(button);
		const menu = await screen.findByRole("menu", {
			name: "Internet online, Cloudflare tunnel down",
		});
		expect(within(menu).getByText("Internet")).toBeTruthy();
		expect(within(menu).getByText("Cloudflare tunnel")).toBeTruthy();
		expect(within(menu).getByText("Down")).toBeTruthy();
		expect(within(menu).getByText("Tailscale")).toBeTruthy();
		expect(within(menu).getByText("NAS")).toBeTruthy();
		await user.click(
			within(menu).getByRole("menuitem", { name: /Uptime today/ }),
		);
		expect(open).toHaveBeenCalledWith(CONNECTIVITY_HREF);
	});
});
