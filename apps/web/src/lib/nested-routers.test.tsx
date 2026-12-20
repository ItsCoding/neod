/**
 * Risk 2 of the desktop spec: a window runs its own TanStack router (memory history) inside the page router of the
 * app. This test keeps the proof permanent: the two routers stay independent, hooks resolve to the nearest provider,
 * and a navigation blocker on the inner history sees PUSH and REPLACE, can refuse them, and never touches the outer
 * router. The window manager (M3) builds on exactly these facts.
 */
import {
	type AnyRouter,
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Link,
	Outlet,
	RouterProvider,
	redirect,
	useNavigate,
	useRouter,
	useRouterState,
} from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

type Blocked = { from: string; to: string; action: string };

/** The page of every inner route; the label is the path, so one component serves all routes. */
function Page() {
	const router = useRouter();
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const navigate = useNavigate();
	return (
		<div>
			<p data-testid="inner-page">{pathname.slice(1).toUpperCase()}</p>
			<p data-testid="inner-path">{pathname}</p>
			<Link to="/b">link to b</Link>
			<Link to="/c">link to c</Link>
			<button type="button" onClick={() => void navigate({ to: "/c" })}>
				navigate c
			</button>
			<button
				type="button"
				onClick={() => router.history.push("/c?via=history")}
			>
				history push c
			</button>
			<button
				type="button"
				onClick={() => void navigate({ to: "/b", replace: true })}
			>
				replace b
			</button>
			<button
				type="button"
				onClick={() => void navigate({ to: "/old", replace: true })}
			>
				to old
			</button>
		</div>
	);
}

/** The blocker contract of `port.decide`: `true` from `blockerFn` refuses the navigation. */
function makeInner(
	initial: string,
	decide: (from: string, to: string, action: string) => boolean,
) {
	const root = createRootRoute({ component: Outlet });
	const page = (
		path: string,
		validateSearch?: (s: Record<string, unknown>) => object,
	) =>
		createRoute({
			getParentRoute: () => root,
			path,
			validateSearch,
			component: Page,
		});
	const a = page("/a");
	const b = page("/b");
	const c = page("/c", (s) => ({
		via: typeof s.via === "string" ? s.via : undefined,
	}));
	// A redirect in `beforeLoad` is how `/terminal` becomes `/terminal/<id>`.
	const old = createRoute({
		getParentRoute: () => root,
		path: "/old",
		beforeLoad: () => {
			throw redirect({ to: "/b" });
		},
	});
	const history = createMemoryHistory({ initialEntries: [initial] });
	const router = createRouter({
		routeTree: root.addChildren([a, b, c, old]),
		history,
	});
	const blocked: Blocked[] = [];
	const unblock = history.block({
		blockerFn: ({ currentLocation, nextLocation, action }) => {
			const refuse = decide(
				currentLocation.pathname,
				nextLocation.pathname,
				action,
			);
			if (refuse)
				blocked.push({
					from: currentLocation.pathname,
					to: nextLocation.pathname,
					action,
				});
			return refuse;
		},
		enableBeforeUnload: false,
	});
	return { router, history, blocked, unblock };
}

/** The outer page, standing in for the desktop route: it shows its own location and embeds the inner router. */
function OuterWindow({ inner }: { inner: AnyRouter }) {
	const outer = useRouter();
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	return (
		<section>
			<p data-testid="outer-path">{pathname}</p>
			<p data-testid="outer-is-inner">{String(outer === inner)}</p>
			<RouterProvider router={inner} />
		</section>
	);
}

function makeOuter(inner: AnyRouter) {
	const root = createRootRoute({ component: Outlet });
	const desktop = createRoute({
		getParentRoute: () => root,
		path: "/desktop",
		component: () => <OuterWindow inner={inner} />,
	});
	const history = createMemoryHistory({ initialEntries: ["/desktop"] });
	return createRouter({ routeTree: root.addChildren([desktop]), history });
}

describe("nested memory routers (desktop windows)", () => {
	it("runs an inner router inside the outer one; hooks resolve to the nearest provider", async () => {
		const inner = makeInner("/a", () => false);
		const outer = makeOuter(inner.router);
		render(<RouterProvider router={outer} />);

		expect((await screen.findByTestId("inner-page")).textContent).toBe("A");
		expect(screen.getByTestId("inner-path").textContent).toBe("/a");
		expect(screen.getByTestId("outer-path").textContent).toBe("/desktop");
		expect(screen.getByTestId("outer-is-inner").textContent).toBe("false");

		await userEvent.click(screen.getByRole("link", { name: "link to b" }));
		await waitFor(() =>
			expect(screen.getByTestId("inner-page").textContent).toBe("B"),
		);
		// The outer router never moved and the browser location is untouched.
		expect(outer.state.location.pathname).toBe("/desktop");
		expect(inner.history.location.pathname).toBe("/b");
		expect(window.location.pathname).toBe("/");
	});

	it("a blocker on the inner history sees PUSH from Link, navigate and history.push, and can refuse them", async () => {
		const decide = vi.fn(
			(_from: string, to: string, _action: string) => to === "/c",
		);
		const inner = makeInner("/a", decide);
		const outer = makeOuter(inner.router);
		render(<RouterProvider router={outer} />);
		await screen.findByTestId("inner-page");

		await userEvent.click(screen.getByRole("link", { name: "link to c" }));
		await userEvent.click(screen.getByRole("button", { name: "navigate c" }));
		await userEvent.click(
			screen.getByRole("button", { name: "history push c" }),
		);
		await waitFor(() => expect(inner.blocked).toHaveLength(3));
		expect(inner.blocked).toEqual([
			{ from: "/a", to: "/c", action: "PUSH" },
			{ from: "/a", to: "/c", action: "PUSH" },
			{ from: "/a", to: "/c", action: "PUSH" },
		]);
		// Refused: the window stays on A, the outer router is untouched.
		expect(screen.getByTestId("inner-page").textContent).toBe("A");
		expect(inner.history.location.pathname).toBe("/a");
		expect(outer.state.location.pathname).toBe("/desktop");

		// An allowed destination goes through the same blocker.
		await userEvent.click(screen.getByRole("link", { name: "link to b" }));
		await waitFor(() =>
			expect(screen.getByTestId("inner-page").textContent).toBe("B"),
		);
		expect(decide).toHaveBeenLastCalledWith("/a", "/b", "PUSH");
	});

	it("reports a REPLACE navigation to the blocker", async () => {
		const seen: Array<[string, string, string]> = [];
		const inner = makeInner("/a", (from, to, action) => {
			seen.push([from, to, action]);
			return false;
		});
		const outer = makeOuter(inner.router);
		render(<RouterProvider router={outer} />);
		await screen.findByTestId("inner-page");

		await userEvent.click(screen.getByRole("button", { name: "replace b" }));
		await waitFor(() =>
			expect(screen.getByTestId("inner-page").textContent).toBe("B"),
		);
		expect(seen).toContainEqual(["/a", "/b", "REPLACE"]);
	});

	it("a redirect from beforeLoad: the blocker sees the requested href once (REPLACE), the final location arrives through subscribe", async () => {
		const seen: Array<[string, string, string]> = [];
		const inner = makeInner("/a", (from, to, action) => {
			seen.push([from, to, action]);
			return false;
		});
		const located: string[] = [];
		inner.history.subscribe(({ location }) => located.push(location.pathname));
		const outer = makeOuter(inner.router);
		render(<RouterProvider router={outer} />);
		await screen.findByTestId("inner-page");

		await userEvent.click(screen.getByRole("button", { name: "to old" }));
		await waitFor(() =>
			expect(screen.getByTestId("inner-page").textContent).toBe("B"),
		);
		// What `port.decide` sees is the href that was asked for, not where the redirect lands: the redirect itself does
		// not pass the blocker again. The window manager re-keys from the settled location (M3), not from decide().
		expect(seen).toEqual([["/a", "/old", "REPLACE"]]);
		expect(inner.history.location.pathname).toBe("/b");
		expect(located).toContain("/b");
		expect(outer.state.location.pathname).toBe("/desktop");
	});

	it("a refused REPLACE keeps the window where it was, and unblock lifts the blocker", async () => {
		let refuse = true;
		const inner = makeInner("/a", (_f, to, action) => {
			return refuse && action === "REPLACE" && to === "/b";
		});
		const outer = makeOuter(inner.router);
		render(<RouterProvider router={outer} />);
		await screen.findByTestId("inner-page");

		await userEvent.click(screen.getByRole("button", { name: "replace b" }));
		await waitFor(() => expect(inner.blocked).toHaveLength(1));
		expect(screen.getByTestId("inner-page").textContent).toBe("A");

		refuse = false;
		await userEvent.click(screen.getByRole("button", { name: "replace b" }));
		await waitFor(() =>
			expect(screen.getByTestId("inner-page").textContent).toBe("B"),
		);

		act(() => inner.unblock());
		expect(inner.history._getBlockers()).toHaveLength(0);
	});

	it("two windows are independent: each router has its own location and its own blocker", async () => {
		const one = makeInner("/a", () => true);
		const two = makeInner("/b", () => false);
		const root = createRootRoute({ component: Outlet });
		const desk = createRoute({
			getParentRoute: () => root,
			path: "/desktop",
			component: () => (
				<>
					<div data-testid="win-one">
						<RouterProvider router={one.router} />
					</div>
					<div data-testid="win-two">
						<RouterProvider router={two.router} />
					</div>
				</>
			),
		});
		const outer = createRouter({
			routeTree: root.addChildren([desk]),
			history: createMemoryHistory({ initialEntries: ["/desktop"] }),
		});
		render(<RouterProvider router={outer} />);
		await waitFor(() =>
			expect(screen.getAllByTestId("inner-page")).toHaveLength(2),
		);
		const pages = () =>
			screen.getAllByTestId("inner-page").map((el) => el.textContent);
		expect(pages()).toEqual(["A", "B"]);

		// Window one refuses everything, window two allows: only the second moves.
		const links = screen.getAllByRole("link", { name: "link to c" });
		await userEvent.click(links[0] as HTMLElement);
		await userEvent.click(links[1] as HTMLElement);
		await waitFor(() => expect(pages()).toEqual(["A", "C"]));
		expect(one.blocked).toHaveLength(1);
		expect(two.blocked).toHaveLength(0);
	});
});
