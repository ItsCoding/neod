import {
	act,
	cleanup,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { draw, impact, RUN_ID, run, second } from "./fixtures";
import { resetFollowed } from "./following";
import { PowerDialog } from "./PowerDialog";

const access = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => access.value,
}));
const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	features: { list: { query: vi.fn() } },
	ops: {
		power: {
			impact: { query: vi.fn() },
			status: { query: vi.fn() },
			start: { mutate: vi.fn() },
			cancel: { mutate: vi.fn() },
			force: { mutate: vi.fn() },
			startAgain: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const { power } = api.ops;
const user = userEvent.setup();

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	resetFollowed();
	access.value = null;
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response("{}", { status: 200 })),
	);
	api.auth.confirm.mutate.mockResolvedValue({ ok: true });
	api.totp.status.query.mockResolvedValue({ enabled: false });
	api.features.list.query.mockResolvedValue([]);
	power.impact.query.mockResolvedValue(impact());
	power.status.query.mockResolvedValue({ run: null, expected: [] });
});

async function open(
	action: "reboot" | "poweroff" = "reboot",
	box: { id: string; name: string } = { id: "local", name: "neo-host" },
) {
	const onClose = vi.fn();
	draw("/", () => (
		<PowerDialog
			box={box.id}
			name={box.name}
			action={action}
			onClose={onClose}
		/>
	));
	const dialog = await screen.findByRole("dialog", {
		name: `${action === "reboot" ? "Restart" : "Shut down"} ${box.name}?`,
	});
	await waitFor(() =>
		expect(power.impact.query).toHaveBeenCalledWith({ box: box.id, action }),
	);
	return { dialog, onClose };
}
/** A page that can go away while its dialog is open. */
function Leaving({ action }: { action: "reboot" | "poweroff" }) {
	const [there, setThere] = useState(true);
	return (
		<>
			<button type="button" onClick={() => setThere(false)}>
				Leave
			</button>
			{there ? (
				<PowerDialog
					box={second.id}
					name="box-2"
					action={action}
					onClose={() => {}}
				/>
			) : null}
		</>
	);
}
const goOf = (dialog: HTMLElement, name = "Restart") =>
	within(dialog).getByRole("button", { name });
const off = (button: HTMLElement) =>
	button.getAttribute("aria-disabled") === "true";

describe("what the dialog says", () => {
	it("names the machines, containers, jobs and terminals that stop, and what comes back", async () => {
		power.impact.query.mockResolvedValue(
			impact({
				machines: { count: 2, names: ["demo", "web"] },
				containers: 14,
				terminals: 3,
				stopFirst: [{ text: "Backup of a machine: demo", percent: 42.3 }],
				cut: [
					{ text: "Looking for known holes", percent: null },
					{ text: "Downloading an ISO", percent: 5 },
				],
			}),
		);
		const { dialog } = await open();
		await within(dialog).findByText(
			/2 machines are shut down first: demo, web/,
		);
		for (const line of [
			"14 containers stop.",
			"Ended cleanly first: Backup of a machine: demo (42 %). What is scheduled, such as a backup, runs again at its next time; start anything else again yourself.",
			"Also ends: Looking for known holes, Downloading an ISO (5 %).",
			"3 open terminals end.",
			/come back by themselves/,
		])
			expect(within(dialog).getByText(line)).toBeTruthy();
		expect((await axe(dialog)).violations).toEqual([]);
	});

	it("gives only numbers where this network does not see the machines, and says what it does not know", async () => {
		power.impact.query.mockResolvedValue(
			impact({ machines: { count: 1, names: null }, containers: null }),
		);
		const { dialog } = await open();
		expect(
			await within(dialog).findByText(/^1 machine is shut down first\. After/),
		).toBeTruthy();
		expect(
			within(dialog).getByText("It is not known how many containers run."),
		).toBeTruthy();
	});

	it("shows a kernel that would not start before everything else, in red and with its title", async () => {
		const title = "Do not reboot: kernel 6.12.2 has no initramfs";
		power.impact.query.mockResolvedValue(
			impact({
				assumed: "neod takes you to be at home.",
				notes: [
					{ tone: "danger", title, text: "It would not start." },
					{ tone: "info", text: "neod is back in about 2 minutes." },
				],
			}),
		);
		const { dialog } = await open();
		const alert = await within(dialog).findByRole("alert");
		expect(within(alert).getByText(title)).toBeTruthy();
		const all = dialog.textContent ?? "";
		expect(all.indexOf(title)).toBeLessThan(all.indexOf("takes you to be"));
		expect(all.indexOf("takes you to be")).toBeLessThan(
			all.indexOf("neod is back"),
		);
	});

	it("says first where the owner is, then that an encrypted server waits for its password and how it is unlocked", async () => {
		const notes = [
			{ tone: "warn" as const, text: "You are connected through Tailscale." },
			{
				tone: "warn" as const,
				text: "After the restart this server stops and waits for the password of its system disk. From here only through the Tailscale device neo-host-unlock.",
			},
		];
		power.impact.query.mockResolvedValue(impact({ remote: true, notes }));
		const { dialog } = await open();
		await within(dialog).findByText(notes[1]?.text as string);
		const all = dialog.textContent ?? "";
		expect(all.indexOf("connected through")).toBeLessThan(
			all.indexOf("waits for the password"),
		);
		expect(all.indexOf("waits for the password")).toBeLessThan(
			all.indexOf("What stops"),
		);
	});
});

describe("an address of the home network", () => {
	it("says that neod only takes the owner to be at home, before anything else", async () => {
		const assumed =
			"Your address (192.168.1.7) is one of the home network, so neod takes you to be at home.";
		power.impact.query.mockResolvedValue(impact({ assumed }));
		for (const action of ["reboot", "poweroff"] as const) {
			const { dialog } = await open(action);
			await within(dialog).findByText(assumed);
			const all = dialog.textContent ?? "";
			expect(all.indexOf(assumed)).toBeLessThan(all.indexOf("neod is back"));
			cleanup();
		}
	});
});

describe("what has to be done before it goes", () => {
	it("wants the name typed; capitals and spaces do not matter", async () => {
		power.start.mutate.mockResolvedValue(run());
		const { dialog } = await open();
		const field = await within(dialog).findByLabelText(
			"Type neo-host to confirm",
		);
		expect(off(goOf(dialog))).toBe(true);
		await user.type(field, "box-2");
		await user.click(goOf(dialog));
		expect(power.start.mutate).not.toHaveBeenCalled();
		await user.clear(field);
		await user.type(field, " NEO-host ");
		await user.click(goOf(dialog));
		expect(power.start.mutate).toHaveBeenCalledWith({
			box: "local",
			action: "reboot",
			confirmName: " NEO-host ",
			acks: [],
		});
	});

	it("from outside the home: red warning, tick, name and password, all four", async () => {
		const danger =
			"You are connected through Tailscale (100.64.0.7). After it is switched off nothing on this server answers.";
		power.impact.query.mockResolvedValue(
			impact({
				action: "poweroff",
				network: "tailscale",
				remote: true,
				notes: [{ tone: "danger", text: danger }],
				needs: [
					{
						ack: "at-host",
						text: "Someone can press the power button at this server.",
					},
				],
			}),
		);
		power.start.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue(run({ action: "poweroff" }));
		const { dialog } = await open("poweroff");
		const warning = await within(dialog).findByRole("alert");
		expect(warning.textContent).toContain(danger);
		await user.type(
			within(dialog).getByLabelText("Type neo-host to confirm"),
			"neo-host",
		);
		expect(off(goOf(dialog, "Shut down"))).toBe(true);
		const tick = within(dialog).getByRole("checkbox", {
			name: "Someone can press the power button at this server.",
		}) as HTMLInputElement;
		// never set when it opens
		expect(tick.checked).toBe(false);
		await user.click(tick);
		await user.click(goOf(dialog, "Shut down"));
		// the password is the fourth
		await user.type(await screen.findByLabelText(/password/i), "correct horse");
		await user.keyboard("{Enter}");
		await waitFor(() =>
			expect(power.start.mutate).toHaveBeenLastCalledWith({
				box: "local",
				action: "poweroff",
				confirmName: "neo-host",
				acks: ["at-host"],
			}),
		);
	});

	it("the password prompt names the action and the computer, and goes with the dialog: nothing is sent", async () => {
		for (const [action, line] of [
			["reboot", "Restart box-2"],
			["poweroff", "Shut down box-2"],
		] as const) {
			power.impact.query.mockResolvedValue(impact({ action, name: "box-2" }));
			power.start.mutate.mockReset();
			power.start.mutate.mockRejectedValue(confirmRequiredError());
			draw("/", () => <Leaving action={action} />);
			await user.type(
				await screen.findByLabelText("Type box-2 to confirm"),
				"box-2{Enter}",
			);
			const prompt = await screen.findByRole("dialog", {
				name: "Confirm it's you",
			});
			expect(within(prompt).getByText(line)).toBeTruthy();
			// the page goes elsewhere, by a gesture say
			fireEvent.click(screen.getByText("Leave"));
			await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
			expect(power.start.mutate).toHaveBeenCalledTimes(1);
			expect(api.auth.confirm.mutate).not.toHaveBeenCalled();
			cleanup();
		}
	});

	it("names what forbids it, with a way there, and has no use for the button", async () => {
		power.impact.query.mockResolvedValue(
			impact({
				blockers: [
					{
						text: "Restoring a machine: demo. Wait until it is over.",
						href: null,
					},
					{ text: "box-2 is being updated.", href: "/settings/boxes" },
				],
			}),
		);
		const { dialog } = await open();
		await within(dialog).findByText("It cannot be restarted now");
		expect(within(dialog).getByText(/Restoring a machine: demo/)).toBeTruthy();
		expect(
			within(dialog).getByRole("link", { name: "Open" }).getAttribute("href"),
		).toBe("/settings/boxes");
		await user.type(
			within(dialog).getByLabelText("Type neo-host to confirm"),
			"neo-host{Enter}",
		);
		expect(off(goOf(dialog))).toBe(true);
		expect(power.start.mutate).not.toHaveBeenCalled();
	});

	it("says what the server refused and looks again", async () => {
		power.start.mutate.mockRejectedValue(
			trpcError("An update run is in progress.", "CONFLICT"),
		);
		const { dialog } = await open();
		await user.type(
			await within(dialog).findByLabelText("Type neo-host to confirm"),
			"neo-host{Enter}",
		);
		expect(
			await within(dialog).findByText("An update run is in progress."),
		).toBeTruthy();
		await waitFor(() =>
			expect(power.impact.query.mock.calls.length).toBeGreaterThan(1),
		);
	});

	it("is no use on a network that may only look", async () => {
		access.value = { network: "tailscale", levels: { settings: "view" } };
		const { dialog } = await open();
		await within(dialog).findByText("What stops");
		expect(off(goOf(dialog))).toBe(true);
		expect(
			within(dialog).getAllByText("Needs full access to Settings.").length,
		).toBeGreaterThan(0);
	});

	it("says so when it cannot be looked at what would stop", async () => {
		power.impact.query.mockRejectedValue(new Error("No answer"));
		const { dialog } = await open();
		expect(await within(dialog).findByText("No answer")).toBeTruthy();
		expect(off(goOf(dialog))).toBe(true);
	});
});

describe("while it runs", () => {
	const begin = async (first = run()) => {
		power.start.mutate.mockResolvedValue(first);
		power.status.query.mockResolvedValue({ run: first, expected: [] });
		const box =
			first.box === "local" ? undefined : { id: second.id, name: second.name };
		power.impact.query.mockResolvedValue(
			impact({ box: first.box, name: first.name }),
		);
		const opened = await open("reboot", box);
		await user.type(
			await screen.findByLabelText(`Type ${first.name} to confirm`),
			`${first.name}{Enter}`,
		);
		return {
			...opened,
			dialog: await screen.findByRole("dialog", {
				name: `Restart of ${first.name}`,
			}),
		};
	};

	it("shows how far it is and can be cancelled", async () => {
		const { dialog } = await begin();
		expect(
			within(dialog).getByText(/Shutting down the machines: 1 of 2/),
		).toBeTruthy();
		power.cancel.mutate.mockResolvedValue({
			run: run({
				state: "cancelled",
				canCancel: false,
				canForce: false,
				canStartAgain: true,
				text: "Cancelled. neo-host stays on; the machines that were stopped are off.",
			}),
			expected: [],
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Cancel the restart" }),
		);
		expect(power.cancel.mutate).toHaveBeenCalledWith({ id: RUN_ID });
		expect(
			await within(dialog).findByText("The restart was cancelled"),
		).toBeTruthy();
		expect(within(dialog).getByText(/Off: demo, web/)).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", {
				name: "Start the machines again",
			}),
		);
		expect(power.startAgain.mutate).toHaveBeenCalledWith({ id: RUN_ID });
	});

	it("asks before it takes the power from the machines", async () => {
		power.force.mutate.mockResolvedValue({ run: run(), expected: [] });
		const { dialog } = await begin();
		await user.click(
			within(dialog).getByRole("button", { name: "Do not wait…" }),
		);
		expect(power.force.mutate).not.toHaveBeenCalled();
		await user.click(
			await screen.findByRole("button", { name: "Switch them off now" }),
		);
		expect(power.force.mutate).toHaveBeenCalledWith({ id: RUN_ID });
	});

	it("makes way for the cover when this server is told, and not when it is a box", async () => {
		await begin();
		await act(async () => {
			power.status.query.mockResolvedValue({
				run: run({ phase: "host" }),
				expected: [],
			});
		});
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), {
			timeout: 3000,
		});
	});

	it("shows a box coming back", async () => {
		const { dialog } = await begin(
			run({
				box: second.id,
				name: "box-2",
				phase: "back",
				canCancel: false,
				canForce: false,
				text: "box-2 is restarting.",
			}),
		);
		expect(within(dialog).getByText("box-2 is restarting.")).toBeTruthy();
		expect(
			within(dialog).queryByRole("button", { name: "Cancel the restart" }),
		).toBeNull();
	});
});
