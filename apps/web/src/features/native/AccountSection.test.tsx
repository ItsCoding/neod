import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/lib/theme";
import { mockViewport } from "@/test/media";
import { AccountSection } from "./AccountSection";

beforeEach(() => {
	localStorage.clear();
	mockViewport(true);
});

function setup(props: Partial<Parameters<typeof AccountSection>[0]> = {}) {
	const onAbout = vi.fn();
	const onLogout = vi.fn();
	render(
		<ThemeProvider>
			<AccountSection onAbout={onAbout} onLogout={onLogout} {...props} />
		</ThemeProvider>,
	);
	return { onAbout, onLogout };
}

describe("AccountSection (P-97)", () => {
	it("has the theme, About neod and Log out", () => {
		setup();
		const section = screen.getByRole("region", { name: "Account" });
		expect(within(section).getByRole("group", { name: "Theme" })).toBeTruthy();
		expect(
			within(section).getByRole("button", { name: /About neo/ }),
		).toBeTruthy();
		expect(
			within(section).getByRole("button", { name: /Log out/ }),
		).toBeTruthy();
	});

	it("chooses the theme at once, and marks the one in use", async () => {
		const user = userEvent.setup();
		setup();
		const group = screen.getByRole("group", { name: "Theme" });
		await user.click(within(group).getByRole("button", { name: "Dark" }));
		expect(
			within(group)
				.getByRole("button", { name: "Dark" })
				.getAttribute("aria-pressed"),
		).toBe("true");
		expect(
			within(group)
				.getByRole("button", { name: "Light" })
				.getAttribute("aria-pressed"),
		).toBe("false");
	});

	it("Log out has its icon and the destructive style, About opens the dialog", async () => {
		const user = userEvent.setup();
		const { onAbout, onLogout } = setup();
		const logout = screen.getByRole("button", { name: /Log out/ });
		expect(logout.classList.contains("is-danger")).toBe(true);
		expect(logout.querySelector("svg")).not.toBeNull();
		await user.click(screen.getByRole("button", { name: /About neo/ }));
		expect(onAbout).toHaveBeenCalledOnce();
		await user.click(logout);
		expect(onLogout).toHaveBeenCalledOnce();
	});

	it("leaves out Log out when there is nothing to leave", () => {
		setup({ onLogout: undefined });
		expect(screen.queryByRole("button", { name: /Log out/ })).toBeNull();
	});
});
