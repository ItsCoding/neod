import { isRedirect } from "@tanstack/react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loginGuard, setupGuard } from "@/lib/first-run";
import { markLoggedOut, setCsrfToken } from "@/lib/session";

const status = vi.hoisted(() => vi.fn());
const me = vi.hoisted(() => vi.fn());

vi.mock("@/lib/trpc", () => ({
	trpcClient: { auth: { status: { query: status }, me: { query: me } } },
}));

/** The redirect a guard threw, or undefined when it let the page render. */
async function thrown(guard: () => Promise<void>) {
	try {
		await guard();
		return undefined;
	} catch (error) {
		return isRedirect(error) ? error : undefined;
	}
}

describe("login guard", () => {
	beforeEach(() => status.mockReset());

	it("sends a fresh install (no owner yet) to /setup", async () => {
		status.mockResolvedValue({ needsSetup: true });

		const redirect = await thrown(loginGuard);

		expect(redirect).toMatchObject({ options: { to: "/setup" } });
	});

	it("lets the login page render once an owner exists", async () => {
		status.mockResolvedValue({ needsSetup: false });

		expect(await thrown(loginGuard)).toBeUndefined();
	});

	it("lets the login page render when the status cannot be read", async () => {
		// An unreadable answer takes the same path as a failed call: the guard treats it as unknown.
		status.mockResolvedValue(undefined);

		expect(await thrown(loginGuard)).toBeUndefined();
	});
});

describe("setup guard", () => {
	beforeEach(() => status.mockReset());

	it("sends /setup to /login once an owner exists, so no second owner can be made", async () => {
		status.mockResolvedValue({ needsSetup: false });

		const redirect = await thrown(setupGuard);

		expect(redirect).toMatchObject({ options: { to: "/login" } });
	});

	it("renders the setup page while no owner exists", async () => {
		status.mockResolvedValue({ needsSetup: true });

		expect(await thrown(setupGuard)).toBeUndefined();
	});

	it("keeps the setup page when the status cannot be read", async () => {
		status.mockResolvedValue(undefined);

		expect(await thrown(setupGuard)).toBeUndefined();
	});
});

describe("login guard: a signed-in visitor", () => {
	beforeEach(() => {
		status.mockReset().mockResolvedValue({ needsSetup: false });
		me.mockReset();
		setCsrfToken(null);
	});

	it("goes to / instead of seeing the form", async () => {
		me.mockResolvedValue({ csrfToken: "tok" });

		const redirect = await thrown(loginGuard);

		expect(redirect).toMatchObject({ options: { to: "/" } });
	});

	it("sees the form when the session is gone", async () => {
		me.mockResolvedValue(null);

		expect(await thrown(loginGuard)).toBeUndefined();
	});

	it("sees the form when the session cannot be read", async () => {
		me.mockRejectedValue(new Error("down"));

		expect(await thrown(loginGuard)).toBeUndefined();
	});

	it("sees the form after a log out the owner chose, however slow the server was to end the session", async () => {
		me.mockResolvedValue({ csrfToken: "tok" });
		markLoggedOut();

		expect(await thrown(loginGuard)).toBeUndefined();
		expect(me).not.toHaveBeenCalled();
		setCsrfToken("again");
	});

	it("a fresh install still goes to /setup first", async () => {
		status.mockResolvedValue({ needsSetup: true });
		me.mockResolvedValue({ csrfToken: "tok" });

		expect(await thrown(loginGuard)).toMatchObject({
			options: { to: "/setup" },
		});
	});
});

describe("a call that hangs", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		setCsrfToken("tok");
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([
		["the status", loginGuard],
		["the session", loginGuard],
		["the status", setupGuard],
	] as const)("%s does not hold the page", async (which, guard) => {
		const hangs = new Promise(() => {});
		status
			.mockReset()
			.mockReturnValue(
				which === "the status" ? hangs : Promise.resolve({ needsSetup: false }),
			);
		me.mockReset().mockReturnValue(hangs);
		if (which === "the status") me.mockResolvedValue(null);

		const done = vi.fn();
		void thrown(guard).then(done);
		await vi.advanceTimersByTimeAsync(3000);

		expect(done).toHaveBeenCalledWith(undefined);
	});
});
