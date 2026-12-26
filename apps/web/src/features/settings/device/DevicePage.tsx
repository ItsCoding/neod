import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { isPlainClick, useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { SectionHead } from "@/components/ui/page-header";
import { logOut } from "@/features/auth/logout";
import { isIOS } from "@/features/files/preview";
import { useAppHost } from "@/features/native/app-host";
import { useFeatures } from "@/lib/features";
import { useInstallPrompt } from "@/lib/install-prompt";
import { requestShortcuts } from "@/lib/shell-events";
import { SettingsHead } from "../SettingsHead";
import "../settings.css";

type Platform = "iphone" | "android" | "computer";

/** How neod is added to each kind of device: there is no install button on iOS, so every card has its steps. */
const INSTALL: readonly {
	platform: Platform;
	title: string;
	desc: string;
	/** True where the steps follow one another; else each line is its own way. */
	ordered: boolean;
	/** Chrome and Edge install a web app only from an https address (or from the computer itself). */
	needsHttps: boolean;
	steps: readonly string[];
}[] = [
	{
		platform: "iphone",
		title: "Install on iPhone",
		desc: "neod opens like an app from the Home Screen.",
		ordered: true,
		needsHttps: false,
		steps: [
			"In Safari, open neod and tap Share.",
			"Choose Add to Home Screen, then Add.",
			"Open neod from the Home Screen. It opens full screen, without Safari's bars.",
			"Sign in once inside it. The installed app keeps its own session.",
		],
	},
	{
		platform: "android",
		title: "Install on Android",
		desc: "neod opens like an app from the home screen.",
		ordered: true,
		needsHttps: true,
		steps: [
			"In Chrome, open neod and open the menu.",
			"Choose Install app, or Add to Home screen.",
			"Open neod from the home screen and sign in once.",
		],
	},
	{
		platform: "computer",
		title: "Install on a computer",
		desc: "neod gets a window and an icon of its own.",
		ordered: false,
		needsHttps: true,
		steps: [
			"Chrome or Edge: the install icon in the address bar, or Install in the menu.",
			"Safari 17 or later: File, then Add to Dock.",
			"Firefox: use the web apps button in the address bar where it has one (on Windows). Without it, pin the tab.",
		],
	},
];

function platformOf(userAgent: string, maxTouchPoints: number): Platform {
	// (an iPad says it is a Mac; only the touch points tell)
	if (isIOS(userAgent, maxTouchPoints)) return "iphone";
	return /Android/.test(userAgent) ? "android" : "computer";
}

/** The three cards, this device's first and open. */
function InstallCards() {
	const features = useFeatures();
	const install = useInstallPrompt();
	const go = useGo();
	const here = platformOf(navigator.userAgent, navigator.maxTouchPoints);
	const secure = window.isSecureContext !== false;
	const cards = [
		...INSTALL.filter((card) => card.platform === here),
		...INSTALL.filter((card) => card.platform !== here),
	];
	return cards.map((card) => {
		const mine = card.platform === here;
		const List = card.ordered ? "ol" : "ul";
		return (
			<section
				key={card.platform}
				aria-label={card.title}
				className="set-install"
			>
				<details open={mine}>
					<summary>
						<span className="set-install-h">
							<b>{card.title}</b>
							<small>{card.desc}</small>
						</span>
						<Icon name="chevron-down" />
					</summary>
					{card.needsHttps && !secure ? (
						<p className="set-install-note">
							This address is plain http. Chrome and Edge install a web app only
							over https: set up a name with a certificate first.
							{features?.includes("settings.network") ? (
								<>
									{" "}
									<a
										href="/settings/names"
										onClick={(event) => {
											if (event.defaultPrevented || !isPlainClick(event))
												return;
											event.preventDefault();
											go("/settings/names");
										}}
									>
										Names & DNS
									</a>
								</>
							) : null}
						</p>
					) : null}
					{mine && card.needsHttps && install ? (
						<Button variant="primary" icon="download" onClick={install}>
							Install neod
						</Button>
					) : null}
					<List className="set-steps">
						{card.steps.map((step) => (
							<li key={step}>{step}</li>
						))}
					</List>
				</details>
			</section>
		);
	});
}

/**
 * Settings > This device (native UI spec 9.10): what belongs to this browser or phone and not to the host: how to install
 * neod on it, the keyboard shortcuts and Log out. The theme is in Appearance & Dock and the version in System > About.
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
				<InstallCards />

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
