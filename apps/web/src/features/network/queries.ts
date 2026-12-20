import type {
	GraphPositionInput,
	LanAddInput,
	LanDevice,
	LanGraphPositions,
	LanPresence,
	LanSettings,
	LanTopology,
	LanUpdateInput,
	WakeState,
} from "@neo/shared";
import {
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useAccess } from "@/features/access/useAccess";
import { useOptimisticMutation } from "@/lib/mutations";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

// The `lan.*` procedures as hooks, the only set of them (the Overview, the Devices list, the sidebar and the detail page share
// them). Lists are looked at again every 30 seconds while the page is in front. A change updates the caches it touches at once and
// reads again only those keys.

export const lanKey = ["lan"] as const;
export const devicesKey = ["lan", "devices"] as const;
export const topologyKey = ["lan", "topology"] as const;
export const settingsKey = ["lan", "settings"] as const;
export const graphKey = ["lan", "graph"] as const;
export const deviceKey = (mac: string) => ["lan", "device", mac] as const;
export const presenceKey = (mac: string) => ["lan", "presence", mac] as const;
export const wakeStateKey = (mac: string) => ["lan", "wakeState", mac] as const;

export const LIST_REFRESH_MS = 30_000;
/** How long a list or the map counts as fresh: switching between the network's tabs does not ask again. */
export const LIST_STALE_MS = 30_000;
/** The map and the positions stay in memory this long without a screen that shows them (reopening the app paints at once). */
export const MAP_KEEP_MS = 10 * 60_000;
/** How often a wake that is waiting for the device is asked about. */
export const WAKE_POLL_MS = 1000;

export function useLanDevices() {
	return useQuery<LanDevice[]>({
		queryKey: devicesKey,
		queryFn: () => trpcClient.lan.devices.query(),
		staleTime: LIST_STALE_MS,
		refetchInterval: useInFrontInterval(LIST_REFRESH_MS, devicesKey),
	});
}

const topologyQuery = {
	queryKey: topologyKey,
	queryFn: () => trpcClient.lan.topology.query(),
	staleTime: LIST_STALE_MS,
	gcTime: MAP_KEEP_MS,
	meta: { persist: true },
};
const graphQuery = {
	queryKey: graphKey,
	queryFn: () => trpcClient.lan.graph.query(),
	staleTime: LIST_STALE_MS,
	gcTime: MAP_KEEP_MS,
	meta: { persist: true },
};

/** The devices, what lives inside neo and the tailnet, and what the sweep says about this LAN. One poll for every screen. */
export function useLanTopology() {
	return useQuery<LanTopology>({
		...topologyQuery,
		refetchInterval: useInFrontInterval(LIST_REFRESH_MS, topologyKey),
	});
}

/** Saved positions of the nodes that are not devices (a device's own position is part of the topology). */
export function useLanGraph() {
	return useQuery<LanGraphPositions>(graphQuery);
}

/** Reads the map and its positions in the background, so that the Overview paints at once when it is opened. */
export function prefetchNetworkMap(queryClient: QueryClient) {
	void queryClient.prefetchQuery(topologyQuery);
	void queryClient.prefetchQuery(graphQuery);
}

/** What the list or the map already know of a device: the detail page opens with it instead of a skeleton. */
function knownDevice(queryClient: QueryClient, mac: string) {
	return (
		queryClient
			.getQueryData<LanDevice[]>(devicesKey)
			?.find((d) => d.mac === mac) ??
		queryClient
			.getQueryData<LanTopology>(topologyKey)
			?.devices.find((d) => d.mac === mac)
	);
}

export function useLanDevice(mac: string) {
	const queryClient = useQueryClient();
	return useQuery<LanDevice>({
		queryKey: deviceKey(mac),
		queryFn: () => trpcClient.lan.device.query({ mac }),
		refetchInterval: useInFrontInterval(LIST_REFRESH_MS, deviceKey(mac)),
		retry: false,
		placeholderData: () => knownDevice(queryClient, mac),
	});
}

export function useLanSettings() {
	return useQuery<LanSettings>({
		queryKey: settingsKey,
		queryFn: () => trpcClient.lan.settings.query(),
	});
}

export function usePresence(mac: string) {
	return useQuery<LanPresence>({
		queryKey: presenceKey(mac),
		queryFn: () => trpcClient.lan.presence.query({ mac }),
		staleTime: 60_000,
	});
}

/** The progress of a wake; asked every second while it is `waiting`. */
export function useWakeState(mac: string) {
	return useQuery<WakeState>({
		queryKey: wakeStateKey(mac),
		queryFn: () => trpcClient.lan.wakeState.query({ mac }),
		refetchInterval: (query) =>
			query.state.data?.state === "waiting" ? WAKE_POLL_MS : false,
	});
}

/** Runs a change and then asks every `lan` list again. */
function useLanMutation<I, O>(run: (input: I) => Promise<O>) {
	const queryClient = useQueryClient();
	return useMutation<O, Error, I>({
		mutationFn: run,
		onSuccess: () => queryClient.invalidateQueries({ queryKey: lanKey }),
	});
}

export const useAddDevice = () =>
	useLanMutation((input: LanAddInput) => trpcClient.lan.add.mutate(input));

export const useRemoveDevice = () =>
	useLanMutation((mac: string) => trpcClient.lan.remove.mutate({ mac }));

/**
 * The discovery settings: the new value shows at once, a refusal puts the old one back with a toast. The map is read again too
 * (what the sweep says about this LAN is part of it).
 */
export const useSaveDiscovery = (onSuccess?: () => void) =>
	useOptimisticMutation<LanSettings, LanSettings>({
		mutationFn: (input) => trpcClient.lan.setSettings.mutate(input),
		updates: [{ queryKey: settingsKey, updater: (_current, next) => next }],
		invalidate: [settingsKey, topologyKey],
		errorTitle: "Could not save the discovery settings",
		onSuccess,
	});

export const useWake = () =>
	useLanMutation((mac: string) => trpcClient.lan.wake.mutate({ mac }));

/** `device` with `patch` applied wherever the caches hold it: the device itself, the list and the map. */
const patchIn = (mac: string, patch: Partial<LanDevice>) => ({
	device: (d: LanDevice) => ({ ...d, ...patch }),
	list: (list: LanDevice[]) =>
		list.map((d) => (d.mac === mac ? { ...d, ...patch } : d)),
	topology: (t: LanTopology) => ({
		...t,
		devices: t.devices.map((d) => (d.mac === mac ? { ...d, ...patch } : d)),
	}),
});

/** One flag of a device (pinned, known) flips at once in the device, the list and the map; a failure puts it back with a toast. */
function useDeviceFlag(
	mac: string,
	flag: "pinned" | "known",
	errorTitle: string,
) {
	return useOptimisticMutation<LanDevice, boolean>({
		mutationFn: (value) =>
			trpcClient.lan.update.mutate({ mac, [flag]: value } as LanUpdateInput),
		updates: [
			{
				queryKey: deviceKey(mac),
				updater: (d, value) => patchIn(mac, { [flag]: value }).device(d),
			},
			{
				queryKey: devicesKey,
				updater: (list, value) => patchIn(mac, { [flag]: value }).list(list),
			},
			{
				queryKey: topologyKey,
				updater: (t, value) => patchIn(mac, { [flag]: value }).topology(t),
			},
		],
		invalidate: [deviceKey(mac), devicesKey, topologyKey],
		errorTitle,
	});
}

export const usePinDevice = (mac: string, name: string) =>
	useDeviceFlag(mac, "pinned", `Could not change the pin of ${name}`);

export const useMarkKnown = (mac: string, name: string) =>
	useDeviceFlag(mac, "known", `Could not mark ${name} as known`);

/**
 * Name, kind and note of a device. It is a form with a Save button, so the screen waits for the answer; the device the server
 * returns then replaces the old one in the device, the list and the map (no other list is read again).
 */
export function useSaveBasics(mac: string) {
	const queryClient = useQueryClient();
	return useMutation<LanDevice, Error, Omit<LanUpdateInput, "mac">>({
		mutationFn: (patch) => trpcClient.lan.update.mutate({ mac, ...patch }),
		onSuccess: (next) => {
			queryClient.setQueryData(deviceKey(mac), next);
			queryClient.setQueryData<LanDevice[]>(devicesKey, (list) =>
				list?.map((d) => (d.mac === mac ? next : d)),
			);
			queryClient.setQueryData<LanTopology>(topologyKey, (t) =>
				t
					? { ...t, devices: t.devices.map((d) => (d.mac === mac ? next : d)) }
					: t,
			);
		},
		onSettled: () =>
			Promise.all(
				[deviceKey(mac), devicesKey, topologyKey].map((queryKey) =>
					queryClient.invalidateQueries({ queryKey }),
				),
			),
	});
}

/**
 * Saves where a node was dropped. The caches take the new place at once (no map or list is read again): the node's place in the
 * saved positions and, for a device, on the device itself.
 */
export function useSetPosition() {
	const queryClient = useQueryClient();
	return useMutation<unknown, Error, GraphPositionInput>({
		mutationFn: (input) => trpcClient.lan.setPosition.mutate(input),
		onSuccess: (_data, { id, x, y }) => {
			queryClient.setQueryData<LanGraphPositions>(graphKey, (g) => ({
				...g,
				[id]: { x, y },
			}));
			if (!id.startsWith("device:")) return;
			const mac = id.slice("device:".length);
			const place = { graphX: x, graphY: y };
			queryClient.setQueryData<LanTopology>(topologyKey, (t) =>
				t ? patchIn(mac, place).topology(t) : t,
			);
			queryClient.setQueryData<LanDevice[]>(devicesKey, (list) =>
				list ? patchIn(mac, place).list(list) : list,
			);
		},
	});
}

/** Puts every node back to the automatic layout; the caches forget the places at once. */
export function useResetLayout() {
	const queryClient = useQueryClient();
	return useMutation<unknown, Error, void>({
		mutationFn: () => trpcClient.lan.resetLayout.mutate(),
		onSuccess: () => {
			const none = { graphX: null, graphY: null };
			queryClient.setQueryData<LanGraphPositions>(graphKey, {});
			const clear = (d: LanDevice) => ({ ...d, ...none });
			queryClient.setQueryData<LanTopology>(topologyKey, (t) =>
				t ? { ...t, devices: t.devices.map(clear) } : t,
			);
			queryClient.setQueryData<LanDevice[]>(devicesKey, (list) =>
				list?.map(clear),
			);
		},
	});
}

/**
 * Whether this network may change what the Network app shows. `view` (and a hidden app) may only look; a level that takes a
 * code stays enabled: the click opens the unlock dialog. Outside the access provider nothing is restricted.
 */
export function useCanChange(): boolean {
	const level = useAccess()?.levels?.network;
	return level === undefined || (level !== "view" && level !== "hidden");
}
