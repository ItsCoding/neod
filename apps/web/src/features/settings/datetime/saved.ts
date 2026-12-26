import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/components/ui/toast";
import { HOST_TIME_KEY } from "./types";

/** What to say when a change is made on the server and neod could not restart to take it. */
export function useSavedWithoutRestart(): (why: string) => Promise<void> {
	const toast = useToast();
	const queryClient = useQueryClient();
	return async (why) => {
		toast("Saved, but neod could not restart", {
			kind: "error",
			sub: `${why.replace(/\.?$/, ".")} To restart it yourself, on the server: sudo systemctl restart neo`,
		});
		await queryClient.invalidateQueries({ queryKey: HOST_TIME_KEY });
	};
}
