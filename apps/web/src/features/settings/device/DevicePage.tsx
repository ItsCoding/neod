import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { SectionHead } from "@/components/ui/page-header";
import { logOut } from "@/features/auth/logout";
import { useAppHost } from "@/features/native/app-host";
import { useFeatures } from "@/lib/features";
import { requestShortcuts } from "@/lib/shell-events";
import { SettingsHead } from "../SettingsHead";
import "../settings.css";

/** What adds neo to an iPhone's Home Screen: there is no install prompt on iOS, so the steps are here. */
const INSTALL_STEPS = [
	"In Safari, open neod and tap Share.",
	"Choose Add to Home Screen, then Add.",
	"Open neod from the Home Screen. It opens full screen, without Safari's bars.",
	"Sign in once inside it. The installed app keeps its own session.",
];

/**
 * Settings > This device (native UI spec 9.10): what belongs to this browser or phone and not to the host: how to install neo
 * on an iPhone, the keyboard shortcuts and Log out. The theme is in Appearance & Dock and the version in System > About.
 */
export function DevicePage() {
	const host = useAppHost();
	const features = useFeatures();
	const queryClient = useQueryClient();
	const [logoutOpen, setLogoutOpen] = useState(false);
	// The page forgets the session only once the server ended it; a failure keeps it and shows in the dialog. The auth gate then
	// sees the signed-out state and sends us to /login.
	const logout = useMutation({ mutationFn: () => logOut(queryClient) });
	// The desktop's shortcuts dialog answers `requestShortcuts`; the classic footer has its own button, a phone has no keys.
	const shortcuts = host?.kind === "window";

	return (
		<div className="set">
			<SettingsHead current="device" />
			<div className="set-sections">
				<section aria-label="Install on iPhone">
					<SectionHead
						title="Install on iPhone"
						desc="neod opens like an app from the Home Screen."
					/>
					<ol className="set-steps">
						{INSTALL_STEPS.map((step) => (
							<li key={step}>{step}</li>
						))}
					</ol>
				</section>

				{shortcuts ? (
					<section aria-label="Keyboard">
						<SectionHead title="Keyboard" />
						<Button onClick={requestShortcuts}>Keyboard shortcuts</Button>
					</section>
				) : null}

				<section aria-label="Session">
					<SectionHead title="Session" />
					<Button
						variant="danger"
						icon="log-out"
						loading={logout.isPending}
						onClick={() => setLogoutOpen(true)}
					>
						Log out
					</Button>
				</section>
			</div>
			<ConfirmDialog
				open={logoutOpen}
				onOpenChange={setLogoutOpen}
				title="Log out of neod?"
				message={`You will need to sign in again on this device.${
					features?.includes("terminal")
						? " Terminal sessions keep running on the host."
						: ""
				}`}
				confirmLabel="Log out"
				onConfirm={() => logout.mutateAsync()}
			/>
		</div>
	);
}
