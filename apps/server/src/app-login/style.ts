import { createHash } from "node:crypto";

// The look of the sign-in pages: the colours of neod's screens, a card in the middle, buttons, app tiles; dark, and light
// where the browser prefers it. One fixed stylesheet the pages carry themselves, allowed by its hash in their content
// policy: it takes no value of a request, and it loads nothing (no font, no picture).

/** neod's colours, each in both themes. */
export const TONES = {
	bg: { dark: "#000", light: "#fafafa" },
	surface: { dark: "#0a0a0a", light: "#fff" },
	hover: { dark: "#151515", light: "#f6f6f7" },
	line: { dark: "#242424", light: "#e6e6e8" },
	"line-2": { dark: "#353535", light: "#d4d4d8" },
	fg: { dark: "#ededed", light: "#0a0a0a" },
	"fg-2": { dark: "#a1a1a1", light: "#575757" },
	"fg-3": { dark: "#7e7e7e", light: "#717171" },
	accent: { dark: "#4f95ff", light: "#0b63e5" },
	"accent-soft": {
		dark: "rgba(79,149,255,.14)",
		light: "rgba(11,99,229,.09)",
	},
	"accent-line": { dark: "rgba(79,149,255,.4)", light: "rgba(11,99,229,.35)" },
	ok: { dark: "#3fc57a", light: "#16a05a" },
	"ok-soft": { dark: "rgba(63,197,122,.16)", light: "rgba(22,160,90,.13)" },
	warn: { dark: "#f5a524", light: "#b86e00" },
	"warn-soft": { dark: "rgba(245,165,36,.14)", light: "rgba(224,140,0,.14)" },
	bad: { dark: "#ff6369", light: "#d92d34" },
	"bad-line": { dark: "rgba(255,99,105,.34)", light: "rgba(217,45,52,.3)" },
	"btn-bg": { dark: "#ededed", light: "#0a0a0a" },
	"btn-fg": { dark: "#0a0a0a", light: "#fff" },
} as const;

const tones = (theme: "dark" | "light") =>
	Object.entries(TONES)
		.map(([name, value]) => `--${name}:${value[theme]}`)
		.join(";");

export const PAGE_STYLE = [
	`:root{color-scheme:dark;${tones("dark")}}`,
	`@media (prefers-color-scheme:light){:root{color-scheme:light;${tones("light")}}}`,
	"*{box-sizing:border-box;margin:0;padding:0}",
	"[hidden]{display:none!important}",
	"body{min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;background:var(--bg);color:var(--fg);font:400 14px/1.45 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;-webkit-font-smoothing:antialiased}",
	"main{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;min-width:0;padding:32px 20px}",
	".card{width:100%;max-width:360px;text-align:center}",
	// neod's logo, above what the page is about
	".logo{display:flex;justify-content:center;margin-bottom:24px}",
	".card h1{margin-top:18px;font-size:22px;font-weight:600;letter-spacing:-.02em;line-height:1.25;text-wrap:balance;overflow-wrap:anywhere}",
	".card h2{margin-top:26px;font-size:13px;font-weight:600;color:var(--fg-3)}",
	".card p{margin-top:8px;color:var(--fg-2);text-wrap:pretty;overflow-wrap:anywhere}",
	".card p.host{margin-top:6px;font:13px/1.45 ui-monospace,'SF Mono',Menlo,Consolas,monospace;color:var(--fg-3)}",
	".card p.small{margin-top:18px;color:var(--fg-3);font-size:13px}",
	// the mark above the title: an app's letter, or a picture of what happened
	".tile{display:grid;place-items:center;width:60px;height:60px;margin:0 auto;border-radius:16px;background:var(--accent);color:var(--bg);font-size:26px;font-weight:600}",
	".mark{display:grid;place-items:center;width:60px;height:60px;margin:0 auto;border:1px solid var(--line-2);border-radius:50%;background:var(--surface);color:var(--fg-2)}",
	".mark svg{width:26px;height:26px}",
	".mark.warn{color:var(--warn);border-color:var(--warn);background:var(--warn-soft)}",
	".mark.ok{color:var(--ok);border-color:var(--ok);background:var(--ok-soft)}",
	".mark.accent{color:var(--accent);border-color:var(--accent-line);background:var(--accent-soft)}",
	".tile.pic{padding:9px;border:1px solid var(--line-2);background:var(--surface)}",
	".tile img{display:block;width:100%;height:100%;object-fit:contain}",
	".acts{display:flex;flex-direction:column;gap:10px;margin-top:26px}",
	".btn{display:flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:8px 16px;border:1px solid var(--line-2);border-radius:8px;background:var(--surface);color:var(--fg);font:600 15px/1.3 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;text-align:center;text-decoration:none;cursor:pointer}",
	".btn:hover{background:var(--hover)}",
	".btn.primary{background:var(--btn-bg);border-color:var(--btn-bg);color:var(--btn-fg)}",
	".btn.ghost{background:transparent;border-color:transparent;color:var(--fg-2)}",
	".btn.danger{background:transparent;border-color:var(--bad-line);color:var(--bad)}",
	".btn:disabled{opacity:.5;cursor:default}",
	".btn svg{width:16px;height:16px;flex:none}",
	".btn:focus-visible,a:focus-visible,button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}",
	".apps{display:flex;flex-wrap:wrap;justify-content:center;gap:12px;margin-top:22px}",
	".app{display:flex;flex-direction:column;align-items:center;gap:8px;width:96px;padding:12px 6px;border:1px solid var(--line);border-radius:12px;background:var(--surface);color:var(--fg);font-size:13px;text-decoration:none;overflow-wrap:anywhere}",
	"a.app:hover{background:var(--hover);border-color:var(--line-2)}",
	".app .tile{width:44px;height:44px;border-radius:12px;font-size:19px}",
	// a guest's own page: who, their apps, what is signed in, their passkeys
	".card.wide{max-width:520px;text-align:left}",
	".me{display:flex;align-items:center;gap:12px}",
	".card .me h1{margin:0;font-size:18px}",
	".card .me p{margin:2px 0 0;color:var(--fg-3);font-size:13px}",
	".av{display:grid;place-items:center;flex:none;width:40px;height:40px;border-radius:50%;background:var(--accent);color:var(--bg);font-weight:600}",
	".wide .apps{justify-content:flex-start;margin-top:10px}",
	".empty{margin-top:10px;padding:24px 16px;border:1px solid var(--line);border-radius:12px;background:var(--surface);text-align:center}",
	".card .empty h3{font-size:14px}",
	".card p.hint{margin-top:8px;color:var(--fg-3);font-size:12px}",
	".two{display:flex;flex-wrap:wrap;gap:8px;margin-top:24px}",
	".two .btn{min-height:36px;padding:6px 14px;font-size:13px}",
	// rows of the guest's own page: passkeys, and the like
	".rows{margin-top:10px;border:1px solid var(--line);border-radius:12px;background:var(--surface);text-align:left}",
	".row{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;padding:12px 14px;min-width:0}",
	".row+.row{border-top:1px solid var(--line)}",
	".row>div{flex:1 1 180px;min-width:0;overflow-wrap:anywhere}",
	".row>div b{display:block;font-size:13.5px;font-weight:600}",
	".row>div span{display:block;color:var(--fg-3);font-size:12px}",
	".row>svg{flex:none;width:18px;height:18px;color:var(--fg-2)}",
	".row .tile{flex:none;width:30px;height:30px;margin:0;border-radius:8px;font-size:14px}",
	".row .tile.pic{padding:4px}",
	".row>.btn{min-height:34px;margin-left:auto;padding:4px 12px;font-size:13px}",
	// what a guest reads before the first passkey, and its name
	".facts{display:grid;gap:10px;margin-top:22px;text-align:left;font-size:13px}",
	".facts>div{display:grid;grid-template-columns:18px minmax(0,1fr);gap:8px}",
	".facts svg{width:16px;height:16px;margin-top:2px;color:var(--fg-2)}",
	".facts small{display:block;color:var(--fg-3);font-size:12px}",
	".field{display:block;margin-top:18px;text-align:left;color:var(--fg-2);font-size:13px}",
	".field input{display:block;width:100%;margin-top:6px;padding:10px 12px;border:1px solid var(--line-2);border-radius:8px;background:var(--surface);color:var(--fg);font:400 15px/1.3 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif}",
	"dialog{width:calc(100% - 40px);max-width:360px;margin:auto;padding:20px;border:1px solid var(--line-2);border-radius:16px;background:var(--surface);color:var(--fg);text-align:center}",
	"dialog::backdrop{background:rgba(0,0,0,.55)}",
	".card dialog h2{margin:0;color:var(--fg);font-size:16px}",
	"dialog p{margin-top:8px;color:var(--fg-2)}",
	// the two answers side by side
	"dialog .acts{flex-direction:row;flex-wrap:wrap;justify-content:center;margin-top:18px}",
	"dialog .btn{min-height:40px;padding:6px 14px;font-size:14px}",
	"footer{display:flex;flex-wrap:wrap;justify-content:center;align-items:center;gap:6px 14px;padding:16px;color:var(--fg-3);font-size:12px;overflow-wrap:anywhere}",
	"footer a{color:inherit}",
].join("\n");

/** What `style-src` names to allow exactly this stylesheet. */
export const STYLE_SOURCE = `'sha256-${createHash("sha256").update(PAGE_STYLE, "utf8").digest("base64")}'`;
