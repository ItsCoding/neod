import type { ReactNode } from "react";
import { trpcClient } from "@/lib/trpc";
import { AssistantApiContext } from "./api";
import { createTrpcAssistantApi } from "./trpc-api";

// The one real data layer of the Assistant: the server's `assistant` tRPC router for everything but the stream, the uploads and
// the shots (`createTrpcAssistantApi`). Every surface that shows the Assistant (the Desktop window, the classic page, the Dock
// badge) reads it through this provider. Tests and the demo give the fake instead (`AssistantPage`'s `api` prop).

const liveApi = createTrpcAssistantApi(trpcClient.assistant);

export function LiveAssistant({ children }: { children: ReactNode }) {
	return (
		<AssistantApiContext.Provider value={liveApi}>
			{children}
		</AssistantApiContext.Provider>
	);
}
