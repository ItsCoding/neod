import type {
	VsCodeOpenResult,
	VsCodeSessionStatus,
	VsCodeSettings,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { serviceUrl } from "@/features/desktop/service-tab";
import { servicesKey } from "@/features/services/queries";
import { errorText } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { useShellOpenService } from "@/lib/open-service";
import { trpcClient } from "@/lib/trpc";
import { currentDevice } from "./device";
import { progressText } from "./vscode-model";

export const vscodeStatusKey = (sessionId: string) =>
	["vscode", "status", sessionId] as const;
export const vscodeSettingsKey = ["vscode", "settings"] as const;

/** The `vscode` feature is on (the server builds the procedures only then). */
export function useVsCodeFeature(): boolean {
	return useFeatures()?.includes("vscode") ?? false;
}

/**
 * The VS Code server of a session's machine. Polled while it is on its way (progress) and now and then while it runs (the
 * server stops itself when idle); a stopped one is looked at once.
 */
export function useVsCodeStatus(sessionId: string, enabled: boolean) {
	return useQuery({
		queryKey: vscodeStatusKey(sessionId),
		queryFn: () => trpcClient.vscode.status.query({ sessionId }),
		enabled,
		staleTime: 5000,
		refetchInterval: (query) => {
			const state = query.state.data?.instance.state;
			if (
				state === "installing" ||
				state === "starting" ||
				state === "stopping"
			)
				return 1500;
			return state === "running" ? 30_000 : false;
		},
	});
}

export function useVsCodeSettings(enabled: boolean) {
	return useQuery({
		queryKey: vscodeSettingsKey,
		queryFn: () => trpcClient.vscode.settings.get.query(),
		enabled,
	});
}

export type SettingsPatch = Partial<VsCodeSettings>;

/** The sentence the server sent, or a general one. */
export const messageOf = (error: unknown): string =>
	error instanceof ConfirmCancelledError
		? "Confirm your password to use VS Code."
		: errorText(error, "Something went wrong. Try again.");

const POLL_MS = 1500;
/** Longest wait for an install: the download is a few hundred MB on a possibly slow line. */
const FOLLOW_LIMIT_MS = 25 * 60_000;

const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Opens a new tab now (inside the click), so it is not taken for a pop-up; the address follows when it is known. */
function reserveTab(): Window | null {
	try {
		const tab = window.open("about:blank", "_blank");
		// The app that loads in it must have no handle on neo's page.
		if (tab) tab.opener = null;
		return tab;
	} catch {
		return null;
	}
}

/**
 * "In neo (web)" and "Stop": start (or find) the server, follow its progress in a toast, then open it in a window of the
 * Desktop view when there is one, else in a tab with a one-time ticket. Errors are shown as the machine said them.
 */
export function useVsCodeActions(sessionId: string) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retry = useRetryAfterConfirm();
	const shellOpen = useShellOpenService();
	const gone = useRef(false);
	useEffect(() => {
		gone.current = false;
		return () => {
			// The page was left: the server goes on starting, but nothing opens by itself any more.
			gone.current = true;
		};
	}, []);

	const remember = useCallback(
		(status: VsCodeSessionStatus) =>
			queryClient.setQueryData(vscodeStatusKey(sessionId), status),
		[queryClient, sessionId],
	);

	const openInNeo = useCallback(async () => {
		const device = currentDevice().id;
		// Without the Desktop view the app opens in a tab: reserved here, inside the click.
		const tab = shellOpen ? null : reserveTab();
		const busy = toast("Starting VS Code…", { kind: "busy" });
		const fail = (message: string, sub?: string) => {
			tab?.close();
			busy.update(message, { kind: "error", sub, duration: 12_000 });
		};
		try {
			let status = await retry(() =>
				trpcClient.vscode.start.mutate({ sessionId, device }),
			);
			remember(status);
			const until = Date.now() + FOLLOW_LIMIT_MS;
			while (
				(status.instance.state === "installing" ||
					status.instance.state === "starting") &&
				Date.now() < until
			) {
				busy.update(progressText(status.instance), {
					kind: "busy",
					sub: status.machineLabel,
				});
				await sleep(POLL_MS);
				if (gone.current) {
					tab?.close();
					busy.dismiss();
					return;
				}
				status = await trpcClient.vscode.status.query({ sessionId });
				remember(status);
			}
			if (status.instance.state === "failed") {
				fail(
					"VS Code could not be started",
					status.instance.message ?? undefined,
				);
				return;
			}
			if (status.instance.state !== "running") {
				fail("VS Code did not start", status.instance.message ?? undefined);
				return;
			}
			const opened: VsCodeOpenResult = await retry(() =>
				trpcClient.vscode.open.mutate({ sessionId, device }),
			);
			// The desktop lists the route once it exists: ask for a fresh list, not the cached one.
			const services = await queryClient.fetchQuery({
				queryKey: servicesKey,
				queryFn: () => trpcClient.desktop.services.list.query(),
				staleTime: 0,
			});
			const service = services.find((s) => s.routeId === opened.routeId);
			if (!service) {
				fail(
					"VS Code is running but the desktop does not list it",
					"Open the Desktop view and look for VS Code there.",
				);
				return;
			}
			if (shellOpen) {
				shellOpen(opened.routeId, opened.path);
				busy.update("VS Code opened", {
					kind: "success",
					sub: status.machineLabel,
					duration: 2500,
				});
				return;
			}
			const url = await serviceUrl(
				{ ...service, ownerKind: service.owner.kind },
				opened.path,
			);
			if (tab && !tab.closed) {
				tab.location.href = url;
				busy.update("VS Code opened in a new tab", {
					kind: "success",
					sub: status.machineLabel,
					duration: 2500,
				});
				return;
			}
			// The browser did not give a tab (a pop-up blocker): one more click opens it.
			busy.update("VS Code is ready", {
				kind: "success",
				sub: "Your browser blocked the new tab.",
				duration: 15_000,
				action: {
					label: "Open",
					onClick: () => {
						window.open(url, "_blank", "noopener,noreferrer");
					},
				},
			});
		} catch (error) {
			fail("VS Code could not be opened", messageOf(error));
		}
	}, [queryClient, remember, retry, sessionId, shellOpen, toast]);

	const stop = useCallback(async () => {
		const device = currentDevice().id;
		const busy = toast("Stopping VS Code server…", { kind: "busy" });
		try {
			const status = await retry(() =>
				trpcClient.vscode.stop.mutate({ sessionId, device }),
			);
			remember(status);
			void queryClient.invalidateQueries({ queryKey: servicesKey });
			busy.update("VS Code server stopped", {
				kind: "success",
				sub: status.instance.message ?? undefined,
				duration: status.instance.message ? 10_000 : 2500,
			});
		} catch (error) {
			busy.update("VS Code server could not be stopped", {
				kind: "error",
				sub: messageOf(error),
				duration: 10_000,
			});
		}
	}, [queryClient, remember, retry, sessionId, toast]);

	return { openInNeo, stop };
}
