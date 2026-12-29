import type {
	BoxId,
	HostPowerAction,
	OpsServiceList,
	PowerImpact,
	PowerRun,
	PowerStatus,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";
import { useRefetchOnFront } from "@/lib/visible-interval";

export const powerStatusKey = ["ops", "power", "status"] as const;
export const impactKey = (box: BoxId, action: HostPowerAction) =>
	["ops", "power", "impact", box, action] as const;
export const servicesKey = (box: BoxId) => ["ops", "services", box] as const;

/** While something goes on the page looks every second, else now and then: a run may be started from another browser. */
const RUNNING_MS = 1000;
const AWAITED_MS = 5000;
const IDLE_MS = 20_000;

export const isRunning = (run: PowerRun | null | undefined): boolean =>
	run?.state === "running";

/** The run that is going, or the last one, and the boxes that are away because the owner wanted it. */
export function usePowerStatus({
	enabled = true,
	always = false,
}: {
	enabled?: boolean;
	/** Also while the page is not in front: this server is on its way down. */
	always?: boolean;
} = {}) {
	const front = useRefetchOnFront(powerStatusKey);
	return useQuery({
		queryKey: powerStatusKey,
		queryFn: (): Promise<PowerStatus> => trpcClient.ops.power.status.query(),
		enabled,
		retry: false,
		refetchIntervalInBackground: always,
		refetchInterval: (query) => {
			if (!front && !always) return false;
			const data = query.state.data;
			if (isRunning(data?.run)) return RUNNING_MS;
			return data?.expected.length ? AWAITED_MS : IDLE_MS;
		},
	});
}

/** What a restart or a switch-off would do now. An open dialog asks again, so that a job that ended is no longer in the way. */
export function useImpact(
	box: BoxId,
	action: HostPowerAction,
	{ enabled = true, live = false }: { enabled?: boolean; live?: boolean } = {},
) {
	const key = impactKey(box, action);
	const front = useRefetchOnFront(key);
	return useQuery({
		queryKey: key,
		queryFn: (): Promise<PowerImpact> =>
			trpcClient.ops.power.impact.query({ box, action }),
		enabled,
		staleTime: live ? 0 : 60_000,
		refetchInterval: live && front ? 5000 : false,
	});
}

/** The services of a computer; the server itself reads them at most every few seconds. */
export function useServices(box: BoxId) {
	const key = servicesKey(box);
	const front = useRefetchOnFront(key);
	return useQuery({
		queryKey: key,
		queryFn: (): Promise<OpsServiceList> =>
			trpcClient.ops.services.list.query({ box }),
		refetchInterval: (query) => {
			if (!front) return false;
			const busy = query.state.data?.services.some(
				(service) => service.state === "restarting",
			);
			return busy ? 1500 : 5000;
		},
	});
}
