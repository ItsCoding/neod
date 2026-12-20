import type { AssistantSettings } from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { configKey, settingsKey } from "../queries";

// The panes' own calls to the server's routers: memory (A7's `memory`), the key (`apiKey`, owner only) and the
// settings write (`settings.set`). Reads of the settings and the chats go through the Assistant api (`useAssistantSettings`,
// `useAssistantApi`), like the rest of the page.

export const memoryKey = ["assistant", "memory"] as const;
export const apiKeyKey = ["assistant", "apiKey"] as const;

export function useMemoryList() {
	return useQuery({
		queryKey: memoryKey,
		queryFn: () => trpcClient.assistant.memory.list.query(),
	});
}

export function useMemoryMutations() {
	const client = useQueryClient();
	const refresh = () => client.invalidateQueries({ queryKey: memoryKey });
	return {
		add: useMutation({
			mutationFn: (text: string) =>
				trpcClient.assistant.memory.add.mutate({ text }),
			onSuccess: refresh,
		}),
		update: useMutation({
			mutationFn: (input: { id: string; text: string }) =>
				trpcClient.assistant.memory.update.mutate(input),
			onSuccess: refresh,
		}),
		remove: useMutation({
			mutationFn: (id: string) =>
				trpcClient.assistant.memory.remove.mutate({ id }),
			onSuccess: refresh,
		}),
	};
}

export function useSettingsSave() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (change: Partial<AssistantSettings>) =>
			trpcClient.assistant.settings.set.mutate(change),
		// The step limit is part of `assistant.config` too.
		onSuccess: () =>
			Promise.all([
				client.invalidateQueries({ queryKey: settingsKey }),
				client.invalidateQueries({ queryKey: configKey }),
			]),
	});
}

export function useKeyStatus() {
	return useQuery({
		queryKey: apiKeyKey,
		queryFn: () => trpcClient.assistant.apiKey.status.query(),
	});
}

/** Store or remove the key. Both need a confirmation: when the server asks for one, the confirm dialog opens and the call runs again. */
export function useKeyMutations() {
	const client = useQueryClient();
	const retry = useRetryAfterConfirm();
	// Whether a key is set is part of `assistant.config` too: the page's "no key yet" message goes when one is saved.
	const refresh = () =>
		Promise.all([
			client.invalidateQueries({ queryKey: apiKeyKey }),
			client.invalidateQueries({ queryKey: configKey }),
		]);
	return {
		save: useMutation({
			mutationFn: (key: string) =>
				retry(() => trpcClient.assistant.apiKey.set.mutate({ key })),
			onSuccess: refresh,
		}),
		remove: useMutation({
			mutationFn: () =>
				retry(() => trpcClient.assistant.apiKey.remove.mutate()),
			onSuccess: refresh,
		}),
	};
}
