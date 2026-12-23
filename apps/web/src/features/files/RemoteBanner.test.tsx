import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { GoOverrideContext } from "@/components/shell/nav";
import { RemoteBanner } from "./RemoteBanner";
import { registerTerminalCd } from "./terminal-bridge";

function mount(props: Partial<React.ComponentProps<typeof RemoteBanner>> = {}) {
	const go = vi.fn();
	const view = render(
		<GoOverrideContext.Provider value={go}>
			<RemoteBanner target="vm-web" path="/home/dev" {...props} />
		</GoOverrideContext.Provider>,
	);
	return { go, ...view };
}

describe("RemoteBanner", () => {
	it("names the machine, with who reads its files and where it is", () => {
		mount({ address: "192.168.1.21", user: "dev" });
		const banner = screen.getByRole("region", { name: "Remote files" });
		expect(banner.textContent).toContain("vm-web");
		expect(banner.textContent).toContain("dev@192.168.1.21 · machine");
		expect(screen.queryByRole("status")).toBeNull();
	});

	it.each([
		[{ address: "192.168.1.21" }, "192.168.1.21 · machine"],
		[{ user: "dev" }, "dev · machine"],
		[{}, "machine"],
	])("shows no more of the address line than is known (%o)", (props, line) => {
		mount(props);
		expect(document.querySelector(".fb-remote-addr")?.textContent).toBe(line);
	});

	it("says when this device only watches the session", () => {
		mount({ viewOnly: true });
		expect(screen.getByRole("status").textContent).toBe(
			"View only: take the session over to change files",
		);
	});

	it("'Back to your files' leaves the remote view for the host's files", async () => {
		const { go } = mount({ session: "k3j2h1a9b0" });
		await userEvent.click(
			screen.getByRole("button", { name: "Back to your files" }),
		);
		expect(go).toHaveBeenCalledWith("/files");
	});

	it("'Back to your files' runs what the page says instead (it may ask about unsaved text first)", async () => {
		const onBack = vi.fn();
		const { go } = mount({ onBack });
		await userEvent.click(
			screen.getByRole("button", { name: "Back to your files" }),
		);
		expect(onBack).toHaveBeenCalled();
		expect(go).not.toHaveBeenCalled();
	});

	it("'Open this folder in the terminal' types the cd into the session and brings the Terminal forward", async () => {
		const cd = vi.fn();
		const off = registerTerminalCd("k3j2h1a9b0", cd);
		const { go } = mount({ session: "k3j2h1a9b0", path: "/srv/it's" });
		await userEvent.click(
			screen.getByRole("button", { name: "Open this folder in the terminal" }),
		);
		expect(cd).toHaveBeenCalledWith("/srv/it's");
		expect(go).toHaveBeenCalledWith("/terminal/k3j2h1a9b0");
		off();
	});

	it("offers no 'Open this folder in the terminal' without a session, or when this device does not control it", () => {
		const off = registerTerminalCd("k3j2h1a9b0", vi.fn());
		const { unmount } = mount();
		expect(
			screen.queryByRole("button", {
				name: "Open this folder in the terminal",
			}),
		).toBeNull();
		unmount();
		// a session whose terminal is not here (or only watches) has no cd to send
		off();
		mount({ session: "k3j2h1a9b0" });
		expect(
			screen.queryByRole("button", {
				name: "Open this folder in the terminal",
			}),
		).toBeNull();
	});
});
