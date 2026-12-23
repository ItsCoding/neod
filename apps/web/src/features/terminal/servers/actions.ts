// What a saved server's own menu does: the Servers page and the Terminal's sidebar offer the same.
import type { SshServerView } from "@neo/shared";
import type { MenuItem } from "@/components/ui/menu";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useRefreshServers } from "./queries";

/** "Test": signs in once and says in a toast what answered. */
export function useTestServer() {
	const toast = useToast();
	const refresh = useRefreshServers();
	return async (server: SshServerView) => {
		const busy = toast(`Testing ${server.name}…`, { kind: "busy" });
		try {
			const result = await trpcClient.sshServers.test.mutate({ id: server.id });
			busy.update(
				result.ok
					? `neod signed in to ${server.name}`
					: `${server.name}: the test did not pass`,
				result.ok
					? {
							kind: "success",
							sub: [
								result.system,
								`tmux ${result.tmux ? "yes" : "no"}`,
								`SFTP ${result.sftp ? "yes" : "no"}`,
							]
								.filter(Boolean)
								.join(" · "),
						}
					: { kind: "error", sub: result.error ?? undefined },
			);
		} catch (error) {
			busy.update("The test did not run", {
				kind: "error",
				sub: errorText(error),
			});
		}
		void refresh();
	};
}

export function serverEntries({
	test,
	details,
	remove,
}: {
	test(): void;
	/** The server's details, where it is edited and its sign-in and host key are. */
	details(): void;
	remove(): void;
}): MenuItem[] {
	return [
		{ label: "Test", icon: "activity", onSelect: test },
		{ label: "Edit", icon: "edit", onSelect: details },
		{ label: "Sign-in", icon: "key", onSelect: details },
		{ label: "Host key", icon: "shield", onSelect: details },
		{ label: "Remove", icon: "trash", danger: true, onSelect: remove },
	];
}
