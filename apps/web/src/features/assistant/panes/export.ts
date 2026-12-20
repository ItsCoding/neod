import type { AssistantChat } from "@neo/shared";
import type { AssistantApi, ChatDetail } from "../api";

/**
 * Every chat as `assistant.chats.export` answers it. Exporting is not seeing: the read does not clear a chat's "needs you", so the
 * Dock badge and the Home items stay as they were (opening a chat with `chats.get` is what clears it).
 */
export function exportChats(
	api: Pick<AssistantApi, "chats">,
	chats: readonly Pick<AssistantChat, "id">[],
): Promise<ChatDetail[]> {
	return Promise.all(chats.map((chat) => api.chats.export(chat.id)));
}

/** How long a download's address stays valid after the click: Safari and Firefox read it after the click returns, so it is not revoked at once. */
export const REVOKE_AFTER_MS = 30_000;
