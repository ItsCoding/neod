import { useQuery, useQueryClient } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";

export const NOTIFICATIONS_KEY = ["notifications", "get"] as const;
export const NOTIFICATION_LOG_KEY = ["notifications", "log"] as const;

export function useNotifications() {
	return useQuery({
		queryKey: NOTIFICATIONS_KEY,
		queryFn: () => trpcClient.notifications.get.query(),
	});
}

export function useNotificationLog() {
	return useQuery({
		queryKey: NOTIFICATION_LOG_KEY,
		queryFn: () => trpcClient.notifications.log.query(),
	});
}

/** Refreshes the settings view and the log after a change or a test (the log has a row for every attempt). */
export function useRefreshNotifications() {
	const queryClient = useQueryClient();
	return async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_KEY }),
			queryClient.invalidateQueries({ queryKey: NOTIFICATION_LOG_KEY }),
		]);
	};
}

/** The id of this browser's device in the list, kept here: the server never gives the endpoint back, so this is how "This device" is known. */
const DEVICE_KEY = "neo.push.device";

export const thisDeviceId = (): string | null => {
	try {
		return localStorage.getItem(DEVICE_KEY);
	} catch {
		return null;
	}
};

export const rememberThisDevice = (id: string | null): void => {
	try {
		if (id) localStorage.setItem(DEVICE_KEY, id);
		else localStorage.removeItem(DEVICE_KEY);
	} catch {
		// no storage: the device is just not marked
	}
};

/** A name for the device the owner can change: what kind of device this looks like. */
export function guessDeviceName(ua: string = navigator.userAgent): string {
	if (/iPad|Tablet/i.test(ua)) return "Tablet";
	if (/iPhone|Android.+Mobile|Mobile/i.test(ua)) return "Phone";
	return "Computer";
}
