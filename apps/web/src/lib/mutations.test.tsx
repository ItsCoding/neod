import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { useOptimisticMutation, useToggleMutation } from "./mutations";

const key = ["things"];

function setup(initial: unknown = { on: false, name: "a" }) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	client.setQueryData(key, initial);
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>
			<ToastProvider>{children}</ToastProvider>
		</QueryClientProvider>
	);
	return { client, wrapper };
}

const deferred = <T,>() => {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
};

describe("useOptimisticMutation", () => {
	it("shows the change at once and keeps it when the call works, then reads the listed keys again", async () => {
		const { client, wrapper } = setup();
		const call = deferred<void>();
		let invalidated = 0;
		client.getQueryCache().subscribe((event) => {
			if (event.type === "updated" && event.action.type === "invalidate")
				invalidated += 1;
		});
		const { result } = renderHook(
			() =>
				useOptimisticMutation<void, string>({
					mutationFn: () => call.promise,
					updates: [
						{ queryKey: key, updater: (old, name) => ({ ...old, name }) },
					],
					invalidate: [key],
					errorTitle: "Could not rename",
				}),
			{ wrapper },
		);
		act(() => result.current.mutate("b"));
		await waitFor(() =>
			expect(client.getQueryData(key)).toEqual({ on: false, name: "b" }),
		);
		expect(result.current.isPending).toBe(true);
		await act(async () => call.resolve());
		await waitFor(() => expect(result.current.isSuccess).toBe(true));
		expect(client.getQueryData(key)).toEqual({ on: false, name: "b" });
		expect(invalidated).toBeGreaterThan(0);
	});

	it("reads the updated keys again when no invalidate list is given", async () => {
		const { client, wrapper } = setup();
		let invalidated = 0;
		client.getQueryCache().subscribe((event) => {
			if (event.type === "updated" && event.action.type === "invalidate")
				invalidated += 1;
		});
		const { result } = renderHook(
			() =>
				useOptimisticMutation<void, string>({
					mutationFn: async () => {},
					updates: [
						{ queryKey: key, updater: (old, name) => ({ ...old, name }) },
					],
					errorTitle: "Could not rename",
				}),
			{ wrapper },
		);
		await act(async () => result.current.mutate("b"));
		await waitFor(() => expect(result.current.isSuccess).toBe(true));
		await waitFor(() => expect(invalidated).toBeGreaterThan(0));
	});

	it("puts the old value back and toasts the server's reason when the call fails", async () => {
		const { client, wrapper } = setup();
		const call = deferred<void>();
		const { result } = renderHook(
			() =>
				useOptimisticMutation<void, string>({
					mutationFn: () => call.promise,
					updates: [
						{ queryKey: key, updater: (old, name) => ({ ...old, name }) },
					],
					errorTitle: (name) => `Could not rename to ${name}`,
				}),
			{ wrapper },
		);
		act(() => result.current.mutate("b"));
		await waitFor(() =>
			expect(client.getQueryData(key)).toEqual({ on: false, name: "b" }),
		);
		await act(async () => call.reject(new Error("The name is taken.")));
		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(client.getQueryData(key)).toEqual({ on: false, name: "a" });
		expect(screen.getByRole("alert").textContent).toContain(
			"Could not rename to b",
		);
		expect(screen.getByRole("alert").textContent).toContain(
			"The name is taken.",
		);
	});

	it("does not invent a cache entry that was never loaded", async () => {
		const { client, wrapper } = setup();
		const { result } = renderHook(
			() =>
				useOptimisticMutation<void, void>({
					mutationFn: async () => {},
					updates: [{ queryKey: ["other"], updater: () => "x" }],
					errorTitle: "Could not",
				}),
			{ wrapper },
		);
		await act(async () => result.current.mutate());
		expect(client.getQueryData(["other"])).toBeUndefined();
	});
});

describe("useToggleMutation", () => {
	it("shows the pending value, ignores a second change while it runs and rolls back with a toast", async () => {
		const { client, wrapper } = setup({ on: false });
		const call = deferred<void>();
		let calls = 0;
		const { result } = renderHook(
			() =>
				useToggleMutation({
					mutationFn: () => {
						calls += 1;
						return call.promise;
					},
					queryKey: key,
					apply: (old, on) => ({ ...old, on }),
					errorTitle: "Could not switch it on",
				}),
			{ wrapper },
		);
		expect(result.current.pending).toBe(false);
		expect(result.current.pendingValue).toBeUndefined();
		act(() => result.current.toggle(true));
		await waitFor(() => expect(result.current.pending).toBe(true));
		expect(result.current.pendingValue).toBe(true);
		expect(client.getQueryData(key)).toEqual({ on: true });
		act(() => result.current.toggle(false));
		expect(calls).toBe(1);
		await act(async () => call.reject(new Error("Not allowed here.")));
		await waitFor(() => expect(result.current.pending).toBe(false));
		expect(client.getQueryData(key)).toEqual({ on: false });
	});

	it("an error toast carries the title and the server's reason", async () => {
		const { wrapper } = setup({ on: false });
		const { result } = renderHook(
			() =>
				useToggleMutation({
					mutationFn: async () => {
						throw new Error("Not allowed here.");
					},
					queryKey: key,
					apply: (old, on) => ({ ...old, on }),
					errorTitle: "Could not switch it on",
				}),
			{ wrapper },
		);
		act(() => result.current.toggle(true));
		await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
		expect(screen.getByRole("alert").textContent).toContain(
			"Could not switch it on",
		);
		expect(screen.getByRole("alert").textContent).toContain(
			"Not allowed here.",
		);
	});
});
