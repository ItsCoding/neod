import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { renderNet, tailscaleStatus } from "./fixtures";
import { useTailscaleStatus } from "./queries";
import { TailscaleCard } from "./TailscaleCard";

const api = vi.hoisted(() => ({
	network: {
		tailscale: {
			setRoutes: { mutate: vi.fn() },
			status: { query: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

/** Confirms the dialog that asks before a route is removed. */
async function confirmRemoval(user: ReturnType<typeof userEvent.setup>) {
	const dialog = await screen.findByRole("dialog");
	await user.click(
		within(dialog).getByRole("button", { name: "Remove route" }),
	);
}

beforeEach(() => {
	api.network.tailscale.setRoutes.mutate.mockReset();
	api.network.tailscale.status.query.mockReset();
});

const advertised = {
	advertisedByPeers: [
		{
			peer: "reverse-proxy",
			routes: [{ cidr: "10.10.0.0/24", overlaps: [] }],
		},
	],
};

describe("TailscaleCard routes", () => {
	it("warns with the command when a peer advertises routes that are not accepted", async () => {
		const { container } = renderNet(
			<TailscaleCard
				status={tailscaleStatus({ ...advertised, acceptRoutes: false })}
			/>,
		);
		expect(
			screen.getByText("Subnet routes are advertised but not accepted"),
		).toBeTruthy();
		expect(
			screen.getByText("reverse-proxy advertises 10.10.0.0/24"),
		).toBeTruthy();
		expect(
			screen.getByRole("region", { name: "On the host" }).textContent,
		).toBe("sudo tailscale set --accept-routes");
		expect(
			screen.getByText(/Stacks reach these routes only with LAN access/),
		).toBeTruthy();
		expect(screen.queryByText(/Reachable through the tailnet/)).toBeNull();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("names the local network a route overlaps and says not to accept it blindly", () => {
		renderNet(
			<TailscaleCard
				status={tailscaleStatus({
					acceptRoutes: false,
					advertisedByPeers: [
						{
							peer: "reverse-proxy",
							routes: [
								{ cidr: "192.168.0.0/16", overlaps: ["LAN 192.168.1.0/24"] },
							],
						},
					],
				})}
			/>,
		);
		expect(
			screen.getByText(
				"reverse-proxy advertises 192.168.0.0/16 - overlaps with LAN 192.168.1.0/24, so accepting it would break local access",
			),
		).toBeTruthy();
		expect(screen.getByText(/must not be accepted blindly/)).toBeTruthy();
	});

	it("shows the accepted routes as reachable through the tailnet", async () => {
		const { container } = renderNet(
			<TailscaleCard
				status={tailscaleStatus({ ...advertised, acceptRoutes: true })}
			/>,
		);
		expect(screen.getByText("Reachable through the tailnet")).toBeTruthy();
		expect(screen.getByText("10.10.0.0/24 via reverse-proxy")).toBeTruthy();
		expect(screen.queryByRole("region", { name: "On the host" })).toBeNull();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("shows no route notice while the route setting is not known", () => {
		renderNet(
			<TailscaleCard
				status={tailscaleStatus({ ...advertised, acceptRoutes: null })}
			/>,
		);
		expect(screen.queryByText(/advertised but not accepted/)).toBeNull();
		expect(screen.queryByText(/Reachable through the tailnet/)).toBeNull();
	});
});

const route = (
	cidr: string,
	approved: boolean,
	problem: string | null = null,
) => ({
	cidr,
	approved,
	problem,
});
const withRoutes = (...routes: ReturnType<typeof route>[]) =>
	tailscaleStatus({ advertised: routes, lanCidr: "192.168.1.0/24" });

/** The card as the page runs it: fed by the status query, so what the cache holds is what the card shows. */
const Page = () => {
	const { data } = useTailscaleStatus();
	return data ? <TailscaleCard status={data} /> : null;
};

describe("TailscaleCard routes this host offers", () => {
	it("says so when there are none, and shows the help text with the LAN", async () => {
		const { container } = renderNet(<TailscaleCard status={withRoutes()} />);
		expect(
			screen.getByRole("heading", {
				name: "Routes this host offers to the tailnet",
			}),
		).toBeTruthy();
		expect(screen.getByText("This host offers no routes.")).toBeTruthy();
		expect(
			screen.getByText(
				/Only addresses inside the LAN 192\.168\.1\.0\/24\. Who in the tailnet may use them is set by the tailnet's access rules \(ACLs\)\. A new route needs approval in the Tailscale admin console unless autoApprovers cover it\./,
			),
		).toBeTruthy();
		expect(
			screen.getByPlaceholderText("192.168.1.35 or 192.168.1.32/29"),
		).toBeTruthy();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("shows an approved route and a route that waits, with the admin link", async () => {
		const { container } = renderNet(
			<TailscaleCard
				status={withRoutes(
					route("192.168.1.20/32", true),
					route("192.168.1.32/29", false),
				)}
			/>,
		);
		const rows = screen.getAllByRole("listitem");
		const approved = rows.find((r) =>
			r.textContent?.includes("192.168.1.20/32"),
		);
		const waiting = rows.find((r) =>
			r.textContent?.includes("192.168.1.32/29"),
		);
		expect(within(approved as HTMLElement).getByText("Approved")).toBeTruthy();
		expect(within(approved as HTMLElement).queryByRole("link")).toBeNull();
		expect(
			within(waiting as HTMLElement).getByText("Waiting for approval"),
		).toBeTruthy();
		const link = within(waiting as HTMLElement).getByRole("link", {
			name: "Tailscale admin",
		});
		expect(link.getAttribute("href")).toBe(
			"https://login.tailscale.com/admin/machines",
		);
		expect(link.getAttribute("target")).toBe("_blank");
		expect(link.getAttribute("rel")).toBe("noreferrer");
		expect((await axe(container)).violations).toEqual([]);
		expect(screen.queryByText("This host offers no routes.")).toBeNull();
	});

	it("shows the problem of a route that breaks the rules", () => {
		renderNet(
			<TailscaleCard
				status={withRoutes(
					route("10.10.0.5/32", true, "not inside the LAN 192.168.1.0/24"),
				)}
			/>,
		);
		expect(screen.getByText("not inside the LAN 192.168.1.0/24")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Remove 10.10.0.5/32" }),
		).toBeTruthy();
	});

	it("shows no routes section while the daemon is not running", () => {
		renderNet(
			<TailscaleCard
				status={tailscaleStatus({ backend: "needs-login", ipv4: null })}
			/>,
		);
		expect(
			screen.queryByText("Routes this host offers to the tailnet"),
		).toBeNull();
	});

	it("refuses a bad input under the field and sends nothing", async () => {
		const user = userEvent.setup();
		const { container } = renderNet(
			<TailscaleCard status={withRoutes(route("192.168.1.20/32", true))} />,
		);
		await user.type(screen.getByLabelText("Route to offer"), "192.168.1.1/24");
		await user.click(screen.getByRole("button", { name: "Add" }));
		expect(
			screen.getByText("host bits are set; did you mean 192.168.1.0/24?"),
		).toBeTruthy();
		expect(api.network.tailscale.setRoutes.mutate).not.toHaveBeenCalled();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("adds a route by sending the whole list plus the new one", async () => {
		api.network.tailscale.setRoutes.mutate.mockResolvedValue(
			withRoutes(
				route("192.168.1.20/32", true),
				route("192.168.1.35/32", false),
			),
		);
		const user = userEvent.setup();
		renderNet(
			<TailscaleCard status={withRoutes(route("192.168.1.20/32", true))} />,
		);
		await user.type(screen.getByLabelText("Route to offer"), "192.168.1.35");
		await user.click(screen.getByRole("button", { name: "Add" }));
		await waitFor(() =>
			expect(api.network.tailscale.setRoutes.mutate).toHaveBeenCalledWith({
				routes: ["192.168.1.20/32", "192.168.1.35/32"],
				previous: ["192.168.1.20/32"],
			}),
		);
		await waitFor(() =>
			expect(
				(screen.getByLabelText("Route to offer") as HTMLInputElement).value,
			).toBe(""),
		);
	});

	it("does not send a route that is already in the list", async () => {
		const user = userEvent.setup();
		renderNet(
			<TailscaleCard status={withRoutes(route("192.168.1.20/32", true))} />,
		);
		await user.type(screen.getByLabelText("Route to offer"), "192.168.1.20");
		await user.click(screen.getByRole("button", { name: "Add" }));
		expect(
			screen.getByText("192.168.1.20/32 is already in the list"),
		).toBeTruthy();
		expect(api.network.tailscale.setRoutes.mutate).not.toHaveBeenCalled();
	});

	it("asks before a route is removed and sends nothing on Cancel", async () => {
		const user = userEvent.setup();
		renderNet(
			<TailscaleCard
				status={withRoutes(
					route("192.168.1.20/32", true),
					route("192.168.1.32/29", false),
				)}
			/>,
		);
		await user.click(
			screen.getByRole("button", { name: "Remove 192.168.1.20/32" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("stops offering 192.168.1.20/32");
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(api.network.tailscale.setRoutes.mutate).not.toHaveBeenCalled();
	});

	it("removes a route by sending the list without it", async () => {
		api.network.tailscale.setRoutes.mutate.mockResolvedValue(withRoutes());
		const user = userEvent.setup();
		renderNet(
			<TailscaleCard
				status={withRoutes(
					route("192.168.1.20/32", true),
					route("192.168.1.32/29", false),
				)}
			/>,
		);
		await user.click(
			screen.getByRole("button", { name: "Remove 192.168.1.20/32" }),
		);
		await confirmRemoval(user);
		await waitFor(() =>
			expect(api.network.tailscale.setRoutes.mutate).toHaveBeenCalledWith({
				routes: ["192.168.1.32/29"],
				previous: ["192.168.1.20/32", "192.168.1.32/29"],
			}),
		);
	});

	it("keeps the removal dialog open with the reason when the save is refused", async () => {
		api.network.tailscale.setRoutes.mutate.mockRejectedValue(
			new Error("The list changed on the host. Read it again."),
		);
		const user = userEvent.setup();
		renderNet(
			<TailscaleCard status={withRoutes(route("192.168.1.20/32", true))} />,
		);
		await user.click(
			screen.getByRole("button", { name: "Remove 192.168.1.20/32" }),
		);
		await confirmRemoval(user);
		const dialog = await screen.findByRole("dialog");
		expect(
			await within(dialog).findByText(/The list changed on the host/),
		).toBeTruthy();
		expect(
			within(dialog).getByRole("button", { name: "Remove route" }),
		).toBeTruthy();
	});

	it("shows a server error in a banner", async () => {
		api.network.tailscale.setRoutes.mutate.mockImplementation(async () => {
			throw new Error("10.10.0.5/32: not inside the LAN 192.168.1.0/24");
		});
		const user = userEvent.setup();
		const { container } = renderNet(
			<TailscaleCard status={withRoutes(route("192.168.1.20/32", true))} />,
		);
		await user.type(screen.getByLabelText("Route to offer"), "192.168.1.35");
		await user.click(screen.getByRole("button", { name: "Add" }));
		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("not inside the LAN 192.168.1.0/24");
		expect((await axe(container)).violations).toEqual([]);
	});

	it("says the routes could not be read, and offers no controls, while the list is unknown", async () => {
		const { container } = renderNet(
			<TailscaleCard
				status={tailscaleStatus({ advertisedKnown: false, advertised: [] })}
			/>,
		);
		expect(
			screen.getByRole("heading", {
				name: "Routes this host offers to the tailnet",
			}),
		).toBeTruthy();
		expect(
			screen.getByText(/could not read the routes Tailscale advertises/),
		).toBeTruthy();
		expect(screen.queryByText("This host offers no routes.")).toBeNull();
		expect(screen.queryByLabelText("Route to offer")).toBeNull();
		expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("shows what is set outside neod read-only and offers no controls", async () => {
		const { container } = renderNet(
			<TailscaleCard
				status={tailscaleStatus({
					advertised: [route("192.168.1.20/32", true)],
					advertisedOther: ["fd00::/64", "fd7a:115c:a1e0:b1a::/64"],
				})}
			/>,
		);
		expect(screen.getByText(/set outside neod; neod leaves them/)).toBeTruthy();
		expect(screen.getByText("fd00::/64")).toBeTruthy();
		expect(screen.getByText("fd7a:115c:a1e0:b1a::/64")).toBeTruthy();
		expect(screen.getByText("192.168.1.20/32")).toBeTruthy();
		expect(screen.queryByLabelText("Route to offer")).toBeNull();
		expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
		expect(screen.getByText("neod does not change the routes")).toBeTruthy();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("says so when this host is an exit node, and changes nothing", async () => {
		const { container } = renderNet(
			<TailscaleCard
				status={tailscaleStatus({
					advertised: [route("192.168.1.20/32", true)],
					advertisedExitNode: true,
				})}
			/>,
		);
		expect(screen.getByText(/also set up as an exit node/)).toBeTruthy();
		expect(screen.queryByLabelText("Route to offer")).toBeNull();
		expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
		expect((await axe(container)).violations).toEqual([]);
	});

	describe("a change made right after a save", () => {
		const never = () => new Promise<never>(() => {});

		it("is built from the status the save answered with, which is in the cache before the controls unlock", async () => {
			// The first read shows A and B; every later read (the refetch after the save) is slow and never answers.
			api.network.tailscale.status.query
				.mockResolvedValueOnce(
					withRoutes(
						route("192.168.1.20/32", true),
						route("192.168.1.32/29", true),
					),
				)
				.mockImplementation(never);
			api.network.tailscale.setRoutes.mutate.mockResolvedValueOnce(
				withRoutes(route("192.168.1.32/29", true)),
			);
			const user = userEvent.setup();
			renderNet(<Page />);
			await user.click(
				await screen.findByRole("button", { name: "Remove 192.168.1.20/32" }),
			);
			await confirmRemoval(user);
			// The controls unlock only together with the new list: B is the only row when its button is usable.
			await waitFor(() => {
				const rmB = screen.getByRole("button", {
					name: "Remove 192.168.1.32/29",
				}) as HTMLButtonElement;
				expect(rmB.disabled).toBe(false);
				expect(screen.queryByText("192.168.1.20/32")).toBeNull();
			});
			api.network.tailscale.setRoutes.mutate.mockResolvedValueOnce(
				withRoutes(),
			);
			await user.click(
				screen.getByRole("button", { name: "Remove 192.168.1.32/29" }),
			);
			await confirmRemoval(user);
			await waitFor(() =>
				expect(api.network.tailscale.setRoutes.mutate).toHaveBeenCalledTimes(2),
			);
			expect(api.network.tailscale.setRoutes.mutate).toHaveBeenNthCalledWith(
				1,
				{
					routes: ["192.168.1.32/29"],
					previous: ["192.168.1.20/32", "192.168.1.32/29"],
				},
			);
			// Not [A] (the list as it was before the first save): A was withdrawn and stays withdrawn.
			expect(api.network.tailscale.setRoutes.mutate).toHaveBeenNthCalledWith(
				2,
				{
					routes: [],
					previous: ["192.168.1.32/29"],
				},
			);
		});

		it("reads the status again after a refusal, shows the reason, and unlocks with the new list", async () => {
			api.network.tailscale.status.query
				.mockResolvedValueOnce(withRoutes(route("192.168.1.20/32", true)))
				.mockResolvedValue(
					withRoutes(
						route("192.168.1.20/32", true),
						route("192.168.1.50/32", true),
					),
				);
			api.network.tailscale.setRoutes.mutate.mockRejectedValueOnce(
				new Error("The routes changed meanwhile; look again"),
			);
			const user = userEvent.setup();
			renderNet(<Page />);
			await user.type(
				await screen.findByLabelText("Route to offer"),
				"192.168.1.35",
			);
			await user.click(screen.getByRole("button", { name: "Add" }));
			expect((await screen.findByRole("alert")).textContent).toContain(
				"The routes changed meanwhile; look again",
			);
			expect(await screen.findByText("192.168.1.50/32")).toBeTruthy();
			expect(api.network.tailscale.status.query).toHaveBeenCalledTimes(2);
		});
	});
});
