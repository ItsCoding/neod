import { type ServiceApp, VSCODE } from "@neo/shared";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { getCsrfToken } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { useWindow } from "@/lib/window";

// A Desktop window that shows the VS Code app holds a lease on the editor server (renewed every minute while the window
// exists, even minimized), and closing it asks what to do with the server: stop it (unless another window uses it), or
// leave it running. The server stops itself a while after the last window if the editor is not in use. A window that
// never loaded the editor holds nothing and closes without a question. Docs: vscode-as-built.md, "Windows and the server".

/** How long a close waits for the server's answer before the window closes anyway. */
const CLOSE_WAIT_MS = 4000;

type Choice = "stop" | "keep" | "cancel";

/** The machine in the app's title ("VS Code (This host)"), for the sentence. */
const machineOf = (service: ServiceApp): string =>
	/^VS Code \((.*)\)$/.exec(service.owner.name)?.[1] ?? "this machine";

const newWindowId = (): string => crypto.randomUUID();

/**
 * The lease ends when the page goes away (reload, tab closed), so that the server does not count a window that no longer
 * exists for up to the lease time. A keepalive request outlives the page; it carries the CSRF header like every other call
 * (a beacon could not), and the server treats it as "Just close": the server keeps running.
 */
function releaseOnPageHide(routeId: string, windowId: string) {
	const token = getCsrfToken();
	void fetch("/trpc/vscode.windowClosed", {
		method: "POST",
		keepalive: true,
		headers: {
			"content-type": "application/json",
			...(token ? { "x-neo-csrf": token } : {}),
		},
		body: JSON.stringify({ routeId, windowId, stop: false }),
	}).catch(() => undefined);
}

/**
 * Lease and close question of a window with the VS Code app. `loads`: how many times the editor has loaded in the frame
 * (0: never, no lease and no question). Returns the dialog to render inside the window; null for any other app.
 */
export function useVsCodeWindow(
	service: ServiceApp | undefined,
	loads: number,
): ReactNode {
	const win = useWindow();
	const toast = useToast();
	const [windowId] = useState(newWindowId);
	const [ask, setAsk] = useState<{ resolve: (close: boolean) => void } | null>(
		null,
	);
	/** The server has been told this window is closing; the unmount then has nothing left to say. */
	const released = useRef(false);
	/** The load count at which the server answered "not running": no more beats and no question until the next load. */
	const [goneAt, setGoneAt] = useState(-1);
	const loadsNow = useRef(loads);
	loadsNow.current = loads;
	const active =
		service?.owner.kind === "vscode" && loads > 0 && goneAt !== loads;
	const routeId = service?.routeId;
	const registerCloseGuard = win?.registerCloseGuard;

	// The lease: now, then every minute while the window exists. A failed beat is not an error to show; the lease lapses
	// on the server and the server's own idle rules apply. An answer "not running" ends the beating (the server is gone;
	// the window has nothing to lease and nothing to ask) until the editor loads again.
	useEffect(() => {
		if (!active || !routeId) return;
		released.current = false;
		const beat = () =>
			void trpcClient.vscode.windowLease
				.mutate({ routeId, windowId })
				.then((lease) => {
					if (lease.running) return;
					released.current = true;
					setGoneAt(loadsNow.current);
				})
				.catch(() => undefined);
		beat();
		const timer = setInterval(beat, VSCODE.WINDOW_HEARTBEAT_SEC * 1000);
		const onHide = () => releaseOnPageHide(routeId, windowId);
		// A page restored from the back/forward cache has no lease any more: take it again at once.
		const onShow = (event: PageTransitionEvent) => {
			if (event.persisted) beat();
		};
		window.addEventListener("pagehide", onHide);
		window.addEventListener("pageshow", onShow);
		return () => {
			clearInterval(timer);
			window.removeEventListener("pagehide", onHide);
			window.removeEventListener("pageshow", onShow);
			// The window went away without the question (a reset of the desktop, a page change): the lease ends, the
			// server is left running.
			if (!released.current)
				void trpcClient.vscode.windowClosed
					.mutate({ routeId, windowId, stop: false })
					.catch(() => undefined);
		};
	}, [active, routeId, windowId]);

	// The question before the window closes.
	useEffect(() => {
		if (!active || !registerCloseGuard) return;
		return registerCloseGuard(
			() =>
				new Promise<boolean>((resolve) => {
					setAsk((pending) => {
						// A second request while the question is open keeps the window.
						if (pending) {
							resolve(false);
							return pending;
						}
						return { resolve };
					});
				}),
		);
	}, [active, registerCloseGuard]);

	if (!service || !ask) return null;
	const machine = machineOf(service);
	const answer = async (choice: Choice) => {
		const pending = ask;
		setAsk(null);
		if (choice === "cancel") return pending.resolve(false);
		released.current = true;
		try {
			const result = await Promise.race([
				trpcClient.vscode.windowClosed.mutate({
					routeId: service.routeId,
					windowId,
					stop: choice === "stop",
				}),
				new Promise<null>((resolve) =>
					setTimeout(resolve, CLOSE_WAIT_MS, null),
				),
			]);
			if (choice === "stop" && result && !result.stopped)
				toast(`VS Code is still running on ${machine}`, {
					kind: "info",
					sub: "Another window uses it. It stops when the last one closes.",
				});
			if (choice === "stop" && result === null)
				toast("neod did not answer in time", {
					kind: "warn",
					sub: `The VS Code server on ${machine} stops by itself a few minutes after the last window.`,
				});
		} catch {
			if (choice === "stop")
				toast("The VS Code server could not be stopped", {
					kind: "warn",
					sub: `It stops by itself on ${machine} a few minutes after the last window; Settings > VS Code stops it at once.`,
				});
		}
		pending.resolve(true);
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) void answer("cancel");
			}}
			title="Close VS Code?"
			icon="alert-triangle"
			tone="bad"
			size="sm"
			footer={
				<>
					<Button onClick={() => void answer("cancel")}>Cancel</Button>
					<Button onClick={() => void answer("keep")}>
						Just close the window
					</Button>
					<Button variant="danger" solid onClick={() => void answer("stop")}>
						Stop and close
					</Button>
				</>
			}
		>
			<p>
				"Stop and close" stops the VS Code server on {machine} unless another
				neod window is using it. Browser tabs are not counted: a tab open on
				this server loses the editor too. VS Code keeps unsaved editor state in
				this browser, but terminals and tasks running inside it end.
			</p>
			<p className="muted">
				"Just close the window" leaves the server running; it stops by itself a
				few minutes after the last window if nobody uses the editor.
			</p>
		</Dialog>
	);
}
