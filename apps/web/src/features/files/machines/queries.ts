import type {
	Color,
	FilesMachineView,
	Machine,
	MachineDetail,
} from "@neo/shared";
import {
	keepPreviousData,
	type QueryClient,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { useAccess } from "@/features/access/useAccess";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import {
	detailKey,
	terminalAccessKey,
} from "@/features/machines/detail/queries";
import { fetchMachines, machinesKey } from "@/features/machines/queries";
import { useWatchMachines } from "@/features/machines/useMachines";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { heardOf, noteAnswered, noteSilent } from "../server-heard";
import { type MachineFacts, stampFacts } from "./stamp";

/**
 * Whether the group "Machines" is offered: the Machines app and the terminals of machines are on, and this network may at
 * least see the machines. Undefined while the server has not said.
 */
export function useMachinesOn(): boolean | undefined {
	const features = useFeatures();
	const level = useAccess()?.levels?.machines;
	if (level === "hidden") return false;
	if (!features) return undefined;
	return features.includes("machines") && features.includes("terminal.vms");
}

/** What a row of a machine is drawn from: nothing that changes with every measurement. */
export type MachineRow = MachineFacts & {
	name: string;
	box: string;
	color: Color | null;
	/** Set while it is moved or restored: its files are not there for that time. */
	moving: "move" | "restore" | undefined;
};

const toRows = (list: Machine[]): MachineRow[] =>
	list.map((m) => ({
		id: m.id,
		name: m.name,
		box: m.box,
		color: m.color ?? null,
		state: m.state,
		ip: m.ip,
		offline: m.offline,
		moving:
			m.busy?.op === "move" || m.busy?.op === "restore" ? m.busy.op : undefined,
	}));

/**
 * The machines as neod lists them, read and watched while `wanted`. Nothing of this asks a machine anything: it is neod's
 * own list. `rows` is undefined until it was read.
 */
export function useMachineRows(wanted: boolean) {
	useWatchMachines(wanted);
	const query = useQuery({
		queryKey: machinesKey,
		queryFn: fetchMachines,
		enabled: wanted,
		select: toRows,
		meta: { persist: true },
	});
	return {
		rows: wanted ? query.data : undefined,
		failed: query.isError,
	};
}

const WORDS: Record<Exclude<Machine["state"], "running">, string> = {
	stopped: "is off",
	paused: "is paused",
	stopping: "is shutting down",
	crashed: "has crashed",
	suspended: "is suspended",
};

/**
 * Why the files of a machine cannot be reached, from the list alone, in the server's words (`files.machine`); undefined for
 * a machine that runs. `box` is the second server's name.
 */
export function troubleOf(row: MachineRow, box: string): string | undefined {
	if (row.offline && (row.state !== "running" || !row.ip))
		return `${box} is away`;
	if (row.moving)
		return `${row.name} is being ${row.moving === "move" ? "moved" : "restored"}`;
	return row.state === "running"
		? undefined
		: `${row.name} ${WORDS[row.state]}`;
}

/** What the sidebar writes behind a machine that does not run. */
export const offWord = (row: MachineRow): "Off" | "Paused" | undefined =>
	row.state === "running"
		? undefined
		: row.state === "paused" || row.state === "suspended"
			? "Paused"
			: "Off";

/** neod looked at this machine, or called it, and got no answer, and it has not changed since. */
export const isSilent = (client: QueryClient, row: MachineRow) => {
	const heard = heardOf(client, row.id);
	return heard.down && heard.at === stampFacts(row);
};

/**
 * Whether the files of a machine can be opened (`files.machine`). Each question past neod's own facts is one ssh sign-in,
 * so it is asked only where a person opened that machine: never for a row, never on focus or reconnect, and nothing is
 * kept for a later visit. A machine that changes state or gets another address is asked again while the page of its state
 * is on screen (`enabled`).
 */
export function useMachineState(
	name: string,
	row: MachineRow | undefined,
	enabled: boolean,
) {
	const confirm = useRetryAfterConfirm();
	const queryClient = useQueryClient();
	return useQuery({
		// not under "files": nothing that reads the files again must ask a machine on the way
		queryKey: [
			"machine-files",
			name,
			row ? [row.id, stampFacts(row), row.moving ?? null] : null,
		],
		queryFn: async (): Promise<FilesMachineView> => {
			const view = await confirm(() =>
				// alone: it can take as long as the machine does not answer
				trpcClient.files.machine.query(
					{ name },
					{ context: { skipBatch: true } },
				),
			);
			const heard = heardOf(queryClient, view.id);
			if (view.state === "unreachable")
				noteSilent(heard, row ? stampFacts(row) : "");
			else noteAnswered(heard);
			return view;
		},
		enabled,
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 0,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		// the page of the state stays while the machine is asked again
		placeholderData: keepPreviousData,
	});
}

/** The disks of a machine (`machines.get`, shared with the Machines app), read only where they are shown. */
export function useMachineDisks(name: string, enabled: boolean) {
	return useQuery({
		queryKey: detailKey(name),
		queryFn: (): Promise<MachineDetail> =>
			trpcClient.machines.get.query({ name }),
		enabled,
		staleTime: 60_000,
		retry: false,
	});
}

/** neod's own record of the terminal access of a machine: a read of its database, nothing is asked of the machine. */
const accessQuery = (name: string, enabled: boolean) => ({
	queryKey: terminalAccessKey(name),
	queryFn: () => trpcClient.machines.terminal.status.query({ name }),
	enabled,
	retry: false,
});

/**
 * That record, where this network has terminals and `wanted`. Stale at once: the access set up on another device is seen
 * whenever the tab is looked at again (it is neod's database, so asking costs the machine nothing).
 */
export function useMachineAccess(name: string, wanted: boolean) {
	const hidden = useAccess()?.levels?.shells === "hidden";
	return useQuery({
		...accessQuery(name, wanted && !hidden),
		staleTime: 0,
	}).data;
}

/**
 * The account neod signs in with, by machine name, for the second line of the phone's list. None where this network has
 * no terminals.
 */
export function useMachineUsers(
	names: readonly string[],
): ReadonlyMap<string, string> {
	const hidden = useAccess()?.levels?.shells === "hidden";
	const answers = useQueries({
		queries: names.map((name) => ({
			...accessQuery(name, !hidden),
			staleTime: 60_000,
		})),
	});
	const users = new Map<string, string>();
	names.forEach((name, at) => {
		const user = answers[at]?.data?.user;
		if (user) users.set(name, user);
	});
	return users;
}

// Which machines have their disks unfolded, for each query client (a page has one). Kept in the page, so it stays while
// the window goes from a machine to one of its disks.
const unfolded = new WeakMap<QueryClient, ReadonlySet<string>>();
const NONE: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

export function useUnfoldedDisks() {
	const client = useQueryClient();
	const open = useSyncExternalStore(
		subscribe,
		() => unfolded.get(client) ?? NONE,
	);
	const set = useCallback(
		(id: string, on: boolean) => {
			const next = new Set(unfolded.get(client));
			if (on) next.add(id);
			else next.delete(id);
			unfolded.set(client, next);
			for (const listener of listeners) listener();
		},
		[client],
	);
	return { open, set };
}

// The row that gets the focus when it is next drawn: after "Back to your files" from a machine, where it was opened from.
// One for each window ("" where there are none), and only for the next drawing of its list: a list that does not show the
// row then (the group is folded) does not take the focus later, out of whatever the person does by then.
const wanted = new Map<string, string>();
export const focusRowNext = (windowId: string, id: string) => {
	wanted.set(windowId, id);
};
export const takeRowFocus = (windowId: string, id: string) =>
	wanted.get(windowId) === id && wanted.delete(windowId);
/** The list was drawn: what no row of it took is given up. */
export const dropRowFocus = (windowId: string) => {
	wanted.delete(windowId);
};
