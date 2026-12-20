import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { installRandomUUID } from "@/lib/uuid-polyfill";
import "@/styles/index.css";
import { AssistantPage } from "./AssistantPage";
import { ConsolePane, type ScreenProps } from "./ConsolePane";
import { FakeAssistantServer, FakeAssistantTransport } from "./fake-api";

// A design-review harness: the Assistant page against the fake server, with a small bar of switches for the states that are
// hard to reach (busy, warnings, step limit). Open `/assistant-demo.html` from `pnpm --filter @neo/web dev`. Query: `?theme=light`,
// `?phone=1`, `?chat=c3`. It is not part of the app build (only index.html is).

installRandomUUID();
const query = new URLSearchParams(location.search);
document.documentElement.dataset.theme =
	query.get("theme") === "light" ? "light" : "dark";

/**
 * The demo has no virtual machine: a drawn 1280x720 guest screen in a canvas, letterboxed in the stage the way noVNC does it, in the
 * place of the real console. Colours here are the demo's own (a guest screen has none of the app's tokens).
 */
function DemoScreen({ machine, viewOnly, onState }: ScreenProps) {
	const canvas = useRef<HTMLCanvasElement>(null);
	useEffect(() => onState("live"), [onState]);
	useEffect(() => {
		const ctx = canvas.current?.getContext("2d");
		if (!ctx) return;
		ctx.fillStyle = "#ebeae8";
		ctx.fillRect(0, 0, 1280, 720);
		ctx.fillStyle = "#1b2145";
		ctx.fillRect(0, 0, 1280, 92);
		ctx.fillStyle = "#ffffff";
		ctx.font = "600 38px sans-serif";
		ctx.fillText("debian  Installer", 40, 58);
		ctx.fillStyle = "#2e3436";
		ctx.font = "700 30px sans-serif";
		ctx.fillText("Partition disks", 100, 160);
		ctx.font = "20px sans-serif";
		ctx.fillText(`Write the changes to the disks of ${machine}?`, 100, 210);
		ctx.fillStyle = "#3584e4";
		ctx.fillRect(1000, 620, 170, 46);
		ctx.fillStyle = "#ffffff";
		ctx.fillText("Continue", 1040, 650);
	}, [machine]);
	return (
		<section
			className="mch-stage mch-vnc"
			data-view-only={viewOnly}
			aria-label={`Screen of ${machine}`}
		>
			<div className="mch-vnc-canvas demo-screen">
				<canvas ref={canvas} width={1280} height={720} />
			</div>
		</section>
	);
}
const demoScreen = (props: ScreenProps) => (
	<DemoScreen key={props.machine} {...props} />
);

const server = new FakeAssistantServer({ beat: 450 });
const client = new QueryClient();
// For poking states from the console: `demoServer.setRunState("c1", "paused")`.
Object.assign(window, { demoServer: server });

function Demo() {
	const [chatId, setChatId] = useState<string | null>(
		query.get("chat") ?? "c1",
	);
	return (
		<QueryClientProvider client={client}>
			<div className="demo-bar">
				<b>Assistant demo</b>
				<button type="button" onClick={() => server.demo.busy()}>
					Busy in another chat
				</button>
				<button type="button" onClick={() => server.demo.freeSlot()}>
					Free the slot
				</button>
				<button
					type="button"
					onClick={() => server.demo.cost(chatId ?? "c3", 5_040_000)}
				>
					$5 warning
				</button>
				<button type="button" onClick={() => server.demo.month(101_370_000)}>
					$100 month warning
				</button>
				<button
					type="button"
					onClick={() => server.demo.stepLimit(chatId ?? "c3")}
				>
					Step limit
				</button>
				<button
					type="button"
					onClick={() => {
						const light = document.documentElement.dataset.theme === "light";
						document.documentElement.dataset.theme = light ? "dark" : "light";
					}}
				>
					Theme
				</button>
			</div>
			<div className="demo-stage">
				<AssistantPage
					mode="page"
					phone={query.get("phone") === "1" ? true : undefined}
					api={server}
					transportFactory={(id) => new FakeAssistantTransport(server, id)}
					chatId={chatId}
					onChatChange={setChatId}
					renderConsole={(ctx) => (
						<ConsolePane {...ctx} renderScreen={demoScreen} />
					)}
				/>
			</div>
		</QueryClientProvider>
	);
}

const root = document.getElementById("root");
if (root) {
	createRoot(root).render(
		<StrictMode>
			<style>{`
				body { margin: 0; } #root { display: flex; flex-direction: column; height: 100dvh; }
				.demo-bar { display: flex; gap: 8px; align-items: center; padding: 6px 10px; border-bottom: 1px solid var(--line); background: var(--bg); font-size: 12px; flex-wrap: wrap; }
				.demo-bar button { border: 1px solid var(--line-2); border-radius: 6px; padding: 3px 8px; color: var(--fg-2); }
				.demo-bar button:hover { color: var(--fg); }
				.demo-stage { flex: 1; min-height: 0; }
				.demo-stage .asst.is-page { height: 100%; }
				.demo-screen { container-type: size; display: grid; place-items: center; }
				.demo-screen canvas { aspect-ratio: 16 / 9; width: min(100cqw, 100cqh * 16 / 9); height: auto; }
			`}</style>
			<Demo />
		</StrictMode>,
	);
}
