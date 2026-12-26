import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { mockViewport } from "@/test/media";
import { FakeNotesApi } from "./fake-api";
import { NotesApiContext } from "./queries";
import { SettingsDialog } from "./SettingsDialog";

let api: FakeNotesApi;
function show(shown = true) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const tree = (open: boolean) => (
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<NotesApiContext.Provider value={api}>
						{open ? (
							<SettingsDialog onClose={() => {}} onLabel={() => {}} />
						) : null}
					</NotesApiContext.Provider>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>
	);
	const view = render(tree(shown));
	return { close: () => view.rerender(tree(false)), client };
}

/** Another device saves a time, and the page reads it. */
async function savedElsewhere(client: QueryClient, time: string) {
	await api.db.setReminderTime({ time });
	await act(() => client.invalidateQueries());
}

const load = () => screen.findByRole("button", { name: "Load the new values" });
const field = () =>
	screen.findByLabelText<HTMLInputElement>("A date without a time reminds at");
const sent = () => api.db.called("setReminderTime");

beforeEach(() => {
	mockViewport(true);
	api = new FakeNotesApi([]);
});

describe("the time for dates without a time", () => {
	it("is saved once when the field is left, and not while unchanged", async () => {
		show();
		const input = await field();
		expect(input.value).toBe("09:00");
		fireEvent.blur(input);
		fireEvent.change(input, { target: { value: "07:30" } });
		fireEvent.blur(input);
		await waitFor(() => expect(sent()).toEqual([{ time: "07:30" }]));
		expect(input.value).toBe("07:30");
	});

	it("is saved when the dialog closes, and said when it cannot be", async () => {
		const view = show();
		const input = await field();
		fireEvent.change(input, { target: { value: "08:15" } });
		api.db.failNext.set("setReminderTime", new Error("No answer"));
		view.close();
		await screen.findByText(
			/^Not saved: the time for dates without a time\. .*No answer/,
		);
	});

	it.each([
		["clicked", async (user: UserEvent) => user.click(await load())],
		[
			"reached and pressed with the keyboard",
			async (user: UserEvent) => {
				const button = await load();
				await user.tab();
				expect(document.activeElement).toBe(button);
				await user.keyboard("{Enter}");
			},
		],
	])(
		"sends nothing typed when the new time is loaded: %s",
		async (_, press) => {
			const user = userEvent.setup();
			const { client } = show();
			const input = await field();
			act(() => input.focus());
			fireEvent.change(input, { target: { value: "07:30" } });
			await savedElsewhere(client, "10:00");
			await press(user);
			await waitFor(() => expect(input.value).toBe("10:00"));
			expect(sent()).toEqual([{ time: "10:00" }]);
		},
	);

	it("says nothing about its own save while more is typed", async () => {
		const real = api.db.setReminderTime.bind(api.db);
		let finish: () => void = () => {};
		api.db.setReminderTime = (input) =>
			new Promise((resolve) => {
				finish = () => resolve(real(input));
			});
		show();
		const input = await field();
		fireEvent.change(input, { target: { value: "07:30" } });
		fireEvent.blur(input);
		fireEvent.change(input, { target: { value: "07:45" } });
		await act(async () => finish());
		expect(input.value).toBe("07:45");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
	});

	it("keeps what is not a time, with why", async () => {
		show();
		const input = await field();
		fireEvent.change(input, { target: { value: "" } });
		fireEvent.blur(input);
		await screen.findByText("Type a time, such as 09:00.");
		expect(input.value).toBe("");
		expect(sent()).toEqual([]);
	});
});
