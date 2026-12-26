import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { loadPrefs } from "@/features/desktop/prefs";
import { captureShareKey } from "@/features/drop/share-intake";
import { watchForApprovalLinks } from "@/lib/approve-link";
import { setRegional } from "@/lib/format";
import { startIdleWatch } from "@/lib/idle";
import { captureInstallPrompt } from "@/lib/install-prompt";
import { queryClient } from "@/lib/trpc";
import { installRandomUUID } from "@/lib/uuid-polyfill";
import { registerServiceWorker } from "@/pwa-register";
import { createAppRouter } from "@/router";
import "@/styles/index.css";

installRandomUUID();
// The dates of the first paint are written as this browser last heard the owner wants them.
setRegional(loadPrefs(localStorage).regional);
// A share from the OS menu arrives as `?share=<key>`; take the key before the router rewrites the address.
captureShareKey();
// A tapped push message about a waiting browser, likewise.
watchForApprovalLinks();
registerServiceWorker();
// The browser offers to install neod once, early; Settings > This device asks it later.
captureInstallPrompt();
// `data-idle` on the root while the window is in the background or unfocused: nothing animates then.
startIdleWatch();
const router = createAppRouter();

createRoot(document.getElementById("root") as HTMLElement).render(
	<StrictMode>
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>
	</StrictMode>,
);
