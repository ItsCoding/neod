import type { PriceSetting } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";

export const PRICE_KEY = ["settings", "activity", "price"] as const;

/** The price per kWh the owner set under Hardware settings (Activity > Hardware), or null (no price: no cost line). */
export function usePrice(enabled = true) {
	return useQuery({
		queryKey: PRICE_KEY,
		queryFn: (): Promise<PriceSetting> =>
			trpcClient.settings.activity.price.get.query(),
		enabled,
		retry: (failures, error) =>
			neoCode(error) !== "UNAUTHENTICATED" &&
			neoCode(error) !== "UNAVAILABLE" &&
			failures < 2,
	});
}
