import type { AppRef, DesktopApp, DesktopPrefs, UrlContext } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { useWidening } from "@/features/app-access/widening";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { servicesKey } from "@/features/services/queries";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { AppDialog } from "./AppDialog";
import type { RegistryEntry } from "./app-registry";
import { withoutRefs } from "./app-registry";
import { customAppsKey } from "./apps-api";
import { CustomizeDialog } from "./CustomizeDialog";
import { setOverride } from "./placement";

/** The dialogs the App Drawer and the desktop icons open; mounted only while one is open. */
export type AppDialogState =
	| { kind: "add" }
	| { kind: "edit"; app: DesktopApp }
	| { kind: "customize"; entry: RegistryEntry }
	| { kind: "delete"; entry: RegistryEntry }
	| { kind: "recheck"; entry: RegistryEntry };

const messageOf = (error: unknown) =>
	errorText(error, "That did not work. Try again.");

/** Runs "Re-check address" once, says what it found, and closes. */
function Recheck({ app, onClose }: { app: DesktopApp; onClose: () => void }) {
	const retry = useRetryAfterConfirm();
	const client = useQueryClient();
	const toast = useToast();
	const started = useRef(false);
	useEffect(() => {
		if (started.current) return;
		started.current = true;
		void (async () => {
			try {
				const found = await retry(() =>
					trpcClient.desktop.apps.recheck.mutate({ id: app.id }),
				);
				toast(
					`${found.title} points at ${found.route?.ip}:${found.route?.port}`,
					{
						kind: "success",
					},
				);
				await Promise.all([
					client.invalidateQueries({ queryKey: customAppsKey }),
					client.invalidateQueries({ queryKey: servicesKey }),
				]);
			} catch (cause) {
				// the owner's own cancel is no error
				if (!(cause instanceof ConfirmCancelledError))
					toast("The address was not changed", {
						kind: "error",
						sub: messageOf(cause),
					});
			} finally {
				onClose();
			}
		})();
	}, [app.id, retry, client, toast, onClose]);
	return null;
}

/** Mounts nothing (and needs no providers) until a dialog is asked for. */
export function AppDialogs(props: Props) {
	return props.state ? <OpenDialog {...props} state={props.state} /> : null;
}

type Props = {
	state: AppDialogState | null;
	onClose: () => void;
	prefs: DesktopPrefs;
	onPrefs: (next: DesktopPrefs) => void;
	url: UrlContext;
	/** Pins the new app to the Dock. */
	pin: (ref: string) => void;
};

function OpenDialog({
	state,
	onClose,
	prefs,
	onPrefs,
	url,
	pin,
}: Props & { state: AppDialogState }) {
	const client = useQueryClient();
	const toast = useToast();
	const widening = useWidening();
	switch (state.kind) {
		case "add":
		case "edit":
			return (
				<AppDialog
					app={state.kind === "edit" ? state.app : null}
					url={url}
					onClose={onClose}
					openIn={
						state.kind === "edit"
							? (prefs.overrides[`app:${state.app.id}` as AppRef]?.openIn ??
								"window")
							: "window"
					}
					onSaved={(saved, pinIt, openIn) => {
						// Where the app starts is a preference of its ref, like a rename: the app itself is unchanged.
						const ref = `app:${saved.id}` as AppRef;
						const next = setOverride(prefs, ref, {
							openIn: openIn === "tab" ? "tab" : undefined,
						});
						if (next !== prefs) onPrefs(next);
						if (pinIt) pin(ref);
					}}
				/>
			);
		case "customize":
			return (
				<CustomizeDialog
					entry={state.entry}
					prefs={prefs}
					onPrefs={onPrefs}
					onClose={onClose}
				/>
			);
		case "recheck":
			return state.entry.custom ? (
				<Recheck app={state.entry.custom} onClose={onClose} />
			) : null;
		case "delete": {
			const { entry } = state;
			const routed = entry.custom?.route;
			return (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && onClose()}
					title={`Delete ${entry.title}?`}
					message={
						routed
							? `This also removes its address ${routed.label} from the gateway. The device itself is not touched.`
							: "The shortcut is removed. The website or device is not touched."
					}
					confirmLabel="Delete shortcut"
					danger
					onConfirm={async () => {
						try {
							const id = entry.custom?.id;
							// an app with sign-in takes the password: the server says why
							if (id !== undefined)
								await widening((extra) =>
									trpcClient.desktop.apps.delete.mutate({ id, ...extra }),
								);
							onPrefs(withoutRefs(prefs, new Set([entry.ref])));
							await Promise.all([
								client.invalidateQueries({ queryKey: customAppsKey }),
								client.invalidateQueries({ queryKey: servicesKey }),
							]);
							toast(`${entry.title} deleted`, { kind: "success" });
						} catch (cause) {
							if (cause instanceof ConfirmCancelledError) return;
							toast("The app was not deleted", {
								kind: "error",
								sub: messageOf(cause),
							});
						}
					}}
				/>
			);
		}
	}
}
