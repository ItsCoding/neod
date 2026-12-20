import type { JobView } from "@neo/shared";

type Handlers = {
	onData: (view: JobView) => void;
	onError: (error: unknown) => void;
};

export function jobView(over: Partial<JobView> = {}): JobView {
	return {
		id: "j1",
		kind: "disk.scan",
		state: "running",
		progress: null,
		message: "",
		steps: [],
		target: null,
		createdAt: 1,
		updatedAt: 2,
		result: null,
		...over,
	};
}

/**
 * A fake `jobs.watch`: install `subscribe` as the mock's implementation (after `vi.resetAllMocks()`), then push views to the
 * job's subscribers with `emit`. `ids()` lists the jobs that are subscribed to now.
 */
export function createJobWatch() {
	const open: Array<{ id: string; handlers: Handlers; closed: boolean }> = [];
	return {
		subscribe: (input: { id: string }, handlers: Handlers) => {
			const entry = { id: input.id, handlers, closed: false };
			open.push(entry);
			return {
				unsubscribe: () => {
					entry.closed = true;
				},
			};
		},
		emit(id: string, view: Partial<JobView>) {
			for (const e of open)
				if (e.id === id && !e.closed)
					e.handlers.onData(jobView({ ...view, id }));
		},
		fail(id: string, error: unknown) {
			for (const e of open)
				if (e.id === id && !e.closed) e.handlers.onError(error);
		},
		/** The jobs that are subscribed to now. */
		ids: () => open.filter((e) => !e.closed).map((e) => e.id),
		/** Every job that was ever subscribed to. */
		everSubscribed: () => open.map((e) => e.id),
		reset() {
			open.length = 0;
		},
	};
}
