/**
 * The pictures of the HTML `ask` form's card (`components/FormDialog.tsx`, `lib/form-image-client.ts`), drawn by the real React
 * app in an owned headless Chromium under the page's real CSP: one read to the host per source with loading, the image and the
 * failure line; a `data:` source shown after a type check and rebuilt from its sniffed bytes; an inline or answered SVG that
 * only reaches the page through the figure sanitiser; at most four reads outstanding per form; and an answer for a closed form
 * dropped.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { crc32, deflateSync } from "node:zlib";
import { test } from "node:test";
import { build } from "esbuild";
import type * as vscode from "vscode";
import { createGuestHtml } from "../host/guest-webview.ts";

const browserPath = [process.env.OMP_TEST_CHROMIUM,
	"C:/Program Files/Google/Chrome/Application/chrome.exe",
	"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
	"/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((candidate): candidate is string => candidate !== undefined && existsSync(candidate));

class Cdp {
	#next = 0;
	#pending = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void }>();
	#events = new Map<string, (() => void)[]>();
	readonly socket: WebSocket;
	constructor(socket: WebSocket) {
		this.socket = socket;
		socket.addEventListener("message", event => {
			const frame = JSON.parse(String(event.data)) as { id?: number; method?: string; result?: Record<string, unknown>; error?: { message: string } };
			if (frame.id === undefined) {
				if (frame.method) { for (const resolve of this.#events.get(frame.method) ?? []) resolve(); this.#events.delete(frame.method); }
				return;
			}
			const pending = this.#pending.get(frame.id);
			if (!pending) return;
			this.#pending.delete(frame.id);
			if (frame.error) pending.reject(new Error(frame.error.message)); else pending.resolve(frame.result ?? {});
		});
		socket.addEventListener("close", () => {
			for (const pending of this.#pending.values()) pending.reject(new Error("owned browser connection closed"));
			this.#pending.clear();
		});
	}
	static async connect(url: string): Promise<Cdp> {
		const socket = new WebSocket(url);
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		socket.addEventListener("open", () => resolve(), { once: true });
		socket.addEventListener("error", () => reject(new Error("headless browser connection failed")), { once: true });
		await promise;
		return new Cdp(socket);
	}
	call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
		const id = ++this.#next;
		const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
		this.#pending.set(id, { resolve, reject });
		this.socket.send(JSON.stringify({ id, method, params }));
		return promise;
	}
	event(method: string): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#events.set(method, [...(this.#events.get(method) ?? []), resolve]);
		return promise;
	}
	async evaluate<T>(expression: string): Promise<T> {
		const result = await this.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
		if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
		const remote = result.result;
		assert.ok(remote !== null && typeof remote === "object");
		return ("value" in remote ? remote.value : undefined) as T;
	}
	async wait(expression: string): Promise<void> {
		await this.evaluate(`(async () => {
		 const {promise,resolve,reject}=Promise.withResolvers(); let timer;
		 const observer=new MutationObserver(check);
		 function cleanup(){observer.disconnect();document.removeEventListener('fixture-post',check);clearTimeout(timer)}
		 function check(){ if (${expression}) { cleanup(); resolve(); } }
		 observer.observe(document,{subtree:true,childList:true,attributes:true,characterData:true});
		 document.addEventListener('fixture-post',check);
		 timer=setTimeout(()=>{cleanup();reject(new Error('render condition timed out: '+${JSON.stringify(expression)}))},15000);
		 check(); await promise;
		})()`);
	}
}

const fixture = `
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { guestTransport, readCspNonce } from "./bridge";
import { ChatClient } from "./lib/chat-client";
import { createChatModel, snapshotOf } from "../chat/model";
import { splitChatSnapshot } from "../protocol/chat-messages";
import { injectGuestStyles } from "./styles";
import { attachSessionView } from "./lib/session-view";
import { adoptNonceForCreatedStyles } from "./lib/nonce-styles";
import { installComposerDriver } from "./test-support/composer-driver";
attachSessionView(guestTransport);
installComposerDriver(window);
const epoch = { nonce: "form-images-test", counter: 1 };
const client = new ChatClient(guestTransport); client.attach(guestTransport);
const liveState = { model: { provider: "one", id: "old", name: "Original", contextWindow: 1000000 }, thinkingLevel: "low", isStreaming: false, isCompacting: false, queuedMessageCount: 0,
 contextUsage: { tokens: 40700, contextWindow: 1000000, percent: 4.07 } };
let current = { ...snapshotOf(createChatModel(), epoch), phase: "live", state: liveState };
function receive(message) { window.dispatchEvent(new MessageEvent("message", { data: message })); }
function push(patch = {}) { current = { ...current, ...patch }; const parts = splitChatSnapshot(current, "ui-snapshot");
 receive(parts.snapshot); for (const chunk of parts.chunks) receive(chunk);
}
window.ui = {
 token: location.search, current: () => current, receive, push, epoch, liveState,
 view(patch = {}) { receive({ type: "omp:session-view", mode: "chat", title: "Owned UI session", running: true, starting: false, stopping: false, canSwitch: true, reason: null, ...patch }); },
};
const nonce=readCspNonce(); adoptNonceForCreatedStyles(nonce); injectGuestStyles(nonce);
createRoot(document.getElementById("root")).render(<App client={client} />); window.ui.view(); push({ state: liveState });
`;

// A real 1x1 PNG, a JPEG and a GIF signature, to tell the type a source claims from the bytes it holds.
function pngChunk(type: string, body: Buffer): Buffer {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(body.length, 0);
	head.write(type, 4, "latin1");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
	return Buffer.concat([head, body, crc]);
}
const IHDR = Buffer.alloc(13);
IHDR.writeUInt32BE(1, 0);
IHDR.writeUInt32BE(1, 4);
IHDR.set([8, 2, 0, 0, 0], 8);
const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	pngChunk("IHDR", IHDR),
	pngChunk("IDAT", deflateSync(Buffer.from([0, 255, 0, 0]))),
	pngChunk("IEND", Buffer.alloc(0)),
]).toString("base64");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]).toString("base64");
const GIF = Buffer.from("GIF89a\u0001\u0000\u0001\u0000", "latin1").toString("base64");

const MALICIOUS_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20" width="40" height="20" onload="window.pwned = 1"><title>Chart</title><script>window.pwned = 2</script><foreignObject width="10" height="10"><div onclick="window.pwned = 3">x</div></foreignObject><rect width="40" height="20" fill="var(--accent)" onclick="window.pwned = 4"/></svg>`;

// Skipped when no Chromium-based browser is found; set OMP_TEST_CHROMIUM to point at one.
test("form pictures: loading, the image, a failure, data: sources, SVG, the four-read bound and a closed form", { skip: browserPath === undefined, timeout: 240_000 }, async t => {
	const bundled = await build({ stdin: { contents: fixture, loader: "tsx", resolveDir: join(process.cwd(), "src/webview") },
		bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic", loader: { ".css": "text" }, define: { "process.env.NODE_ENV": '"production"' } });
	const script = bundled.outputFiles[0]!.text;
	const server = createServer((request, response) => {
		const pathname = new URL(request.url ?? "/", "http://fixture").pathname;
		if (pathname === "/codicons/codicon.css" || pathname === "/codicons/codicon.ttf") {
			const file = pathname.endsWith(".css") ? "codicon.css" : "codicon.ttf";
			response.setHeader("Content-Type", file.endsWith(".css") ? "text/css" : "font/ttf");
			response.end(readFileSync(join(process.cwd(), "node_modules/@vscode/codicons/dist", file)));
			return;
		}
		if (pathname === "/ui.js") { response.setHeader("Content-Type", "text/javascript"); response.end(script); return; }
		response.setHeader("Content-Type", "text/html");
		const webview = {
			cspSource: "'self'",
			asWebviewUri: (uri: { path: string }) => ({ toString: () => uri.path.endsWith(".js") ? "/ui.js" : "/codicons/codicon.css" }),
		} as unknown as vscode.Webview;
		const extensionUri = { path: "/extension", with({ path }: { path: string }) { return { path }; } } as unknown as vscode.Uri;
		const html = createGuestHtml(webview, extensionUri, "tab:2c26b46b-68ff-4c1d-a3d8-1e0f9a0b7c6d", null);
		const nonce = /<script nonce="([^"]+)"/.exec(html)![1]!;
		response.end(html.replace("</head>", `<style nonce="${nonce}">:root {
			--vscode-editor-background:#1e1e1e;--vscode-editor-foreground:#dddddd;--vscode-foreground:#dddddd;--vscode-editorWidget-background:#252526;
			--vscode-button-background:#007acc;--vscode-button-foreground:white;--vscode-input-background:#3c3c3c;
			--vscode-input-foreground:#ddd;--vscode-panel-border:#555;--vscode-font-family:Arial;--vscode-font-size:13px;
		}</style><script nonce="${nonce}">window.sent=[];window.errors=[];window.addEventListener("error",event=>window.errors.push(event.message));
		window.csp=[];document.addEventListener("securitypolicyviolation",event=>window.csp.push(event.violatedDirective+" "+event.sample+" @"+event.lineNumber));
		window.acquireVsCodeApi=()=>({postMessage(message){window.sent.push(message);document.dispatchEvent(new Event("fixture-post"))},setState(){}});</script>
		</head>`));
	});
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	const address = server.address(); assert.ok(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}/`;
	const profile = await mkdtemp(join(tmpdir(), "omp-form-images-ui-"));
	const child = spawn(browserPath!, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
		"--disable-extensions", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
	let browser: Cdp | undefined;
	let page: Cdp | undefined;
	try {
		const readiness = Promise.withResolvers<string>();
		let stderr = "";
		const timer = setTimeout(() => readiness.reject(new Error("owned headless browser did not publish a DevTools endpoint")), 60_000);
		child.once("error", error => { clearTimeout(timer); readiness.reject(error); });
		child.stderr!.on("data", data => {
			stderr += String(data);
			const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
			if (match) { clearTimeout(timer); readiness.resolve(match[1]!); }
		});
		const endpoint = await readiness.promise;
		browser = await Cdp.connect(endpoint);
		const target = await browser.call("Target.createTarget", { url: "about:blank" });
		const targets = await (await fetch(`http://${new URL(endpoint).host}/json/list`)).json() as { id: string; webSocketDebuggerUrl: string }[];
		page = await Cdp.connect(targets.find(row => row.id === target.targetId)!.webSocketDebuggerUrl);
		const ui = page;
		await ui.call("Page.enable");
		await ui.call("Emulation.setFocusEmulationEnabled", { enabled: true });
		await ui.call("Emulation.setDeviceMetricsOverride", { width: 900, height: 800, deviceScaleFactor: 1, mobile: false });
		async function open(name: string): Promise<void> {
			const loaded = ui.event("Page.loadEventFired");
			await ui.call("Page.navigate", { url: `${url}?${name}` });
			await loaded;
			await ui.wait(`window.ui?.token === '?${name}' && document.querySelector('#root').firstElementChild`);
		}
		async function show(id: string, html: string): Promise<void> {
			const request = JSON.stringify({ id, method: "form", title: "OMP asks you to fill in a form", html });
			await ui.evaluate(`window.ui.push({uiRequests:[${request}],working:true,settled:false})`);
			await ui.wait(`document.querySelector('.omp-form')`);
		}
		interface Read { type: string; requestId: string; formId: string; src: string }
		const reads = () => ui.evaluate<Read[]>("window.sent.filter(message=>message.type==='omp:chat-form-image-read').map(message=>JSON.parse(JSON.stringify(message)))");
		const waitReads = (count: number) => ui.wait(`window.sent.filter(message=>message.type==='omp:chat-form-image-read').length>=${count}`);
		/** The host's answer to one read; `formId` and `requestId` default to the read's own. */
		const answer = (read: Pick<Read, "requestId" | "formId">, payload: { ok: true; dataUri: string } | { ok: false; reason: string }) =>
			ui.evaluate(`window.ui.receive(${JSON.stringify({ type: "omp:chat-form-image", requestId: read.requestId, formId: read.formId, ...payload })})`);
		const media = () => ui.evaluate<string[]>("[...document.querySelectorAll('.omp-form-image')].map(node=>node.textContent.trim())");
		const imgs = () => ui.evaluate<Array<{ src: string; alt: string; width: string | null; height: string | null; maxWidth: string; maxHeight: string; inLabel: boolean }>>(
			`[...document.querySelectorAll('.omp-form img')].map(img=>({src:img.getAttribute('src'),alt:img.alt,width:img.getAttribute('width'),height:img.getAttribute('height'),maxWidth:img.style.maxWidth,maxHeight:img.style.maxHeight,inLabel:img.closest('label')!==null}))`);
		const svgText = (src: string) => decodeURIComponent(src.slice(src.indexOf(",") + 1));
		const click = (selector: string) => ui.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
		const responses = () => ui.evaluate<Array<Record<string, unknown>>>("window.sent.filter(message=>message.type==='omp:chat-ui-response').map(message=>JSON.parse(JSON.stringify(message.response)))");
		const REASON_TYPE = "not a PNG, JPEG, GIF, WebP or SVG image";

		await t.test("an image asks the host once, reads loading, then shows the image built from its bytes", async () => {
			await open("png");
			await show("form-png", `<form><p>Logo:</p><img src="https://example.test/logo.png" alt="Company logo"><img src="https://example.test/logo.png" alt="Same again"><label>Name <input name="who"></label></form>`);
			assert.deepEqual(await media(), ["▣ Company logo — loading…", "▣ Same again — loading…"]);
			await waitReads(1);
			const [read, ...rest] = await reads();
			assert.deepEqual(rest, [], "one source of the card is asked once");
			assert.equal(read!.formId, "form-png");
			assert.equal(read!.src, "https://example.test/logo.png");
			assert.match(read!.requestId, /^[0-9a-f]{32}$/);
			await answer(read!, { ok: true, dataUri: `data:image/png;base64,${PNG}` });
			await ui.wait("document.querySelectorAll('.omp-form img').length===2");
			const shown = await imgs();
			assert.deepEqual(shown.map(image => image.alt), ["Company logo", "Same again"]);
			for (const image of shown) {
				assert.equal(image.src, `data:image/png;base64,${PNG}`, "the src is a data: URI the page built");
				assert.equal(image.maxWidth, "100%");
				assert.match(image.maxHeight, /^\d+px$/, "a maximum height");
			}
			assert.equal(await ui.evaluate("[...document.querySelectorAll('.omp-form img')].every(img=>img.complete&&img.naturalWidth===1)"), true, "the browser draws it under the page's policy");
			assert.equal((await reads()).length, 1, "nothing is asked again");
			assert.deepEqual(await ui.evaluate("window.errors"), []);
		});

		await t.test("a failure reads couldn't load with the reason, and the form stays usable while a picture is still loading", async () => {
			await open("failure");
			await show("form-failure", `<form><img src="https://example.test/gone.png" alt="Missing"><img src="https://example.test/slow.png" alt="Slow"><label>Name <input name="who"></label></form>`);
			await waitReads(2);
			const [gone] = await reads();
			assert.equal(gone!.src, "https://example.test/gone.png");
			await answer(gone!, { ok: false, reason: "not found" });
			await ui.wait("document.querySelector('.omp-form-image')?.textContent.trim()==='▣ Missing — couldn\\'t load: not found'");
			assert.deepEqual(await media(), ["▣ Missing — couldn't load: not found", "▣ Slow — loading…"]);
			assert.equal((await reads()).length, 2, "a failed source is not asked again");
			await ui.evaluate("document.querySelector('input[aria-label=Name]').focus()");
			await ui.call("Input.insertText", { text: "Ada" });
			await click(".omp-form-submit .omp-btn--primary");
			await ui.wait("window.sent.some(message=>message.type==='omp:chat-ui-response')");
			assert.deepEqual(await responses(), [{ id: "form-failure", data: { who: "Ada" } }], "Submit works with a picture outstanding");
		});

		await t.test("a data: source is checked and shown without the host; its own type string and parameters never reach src", async () => {
			await open("data");
			const dirty = `data:IMAGE/PNG;charset=evil;name=x"onerror="window.pwned=1;base64,${PNG}`;
			await show("form-data", `<form><img src="${dirty.replaceAll('"', "&quot;")}" alt="Inline"><img src="data:image/png;base64,${JPEG}" alt="Mislabeled"><img src="data:image/jpeg;base64,${GIF}" alt="Mislabeled GIF"><img src="data:text/html;base64,PGI+" alt="Page"><img src="data:image/png;base64,!!!" alt="Broken"><label>Name <input name="who"></label></form>`);
			await ui.wait("document.querySelectorAll('.omp-form img').length===1");
			assert.deepEqual(await reads(), [], "a data: source never goes to the host");
			const [shown] = await imgs();
			assert.equal(shown!.src, `data:image/png;base64,${PNG}`, "rebuilt from the sniffed bytes with the sniffed type");
			assert.equal(shown!.alt, "Inline");
			assert.deepEqual(await media(), [
				`▣ Mislabeled — couldn't load: ${REASON_TYPE}`,
				`▣ Mislabeled GIF — couldn't load: ${REASON_TYPE}`,
				`▣ Page — couldn't load: ${REASON_TYPE}`,
				`▣ Broken — couldn't load: ${REASON_TYPE}`,
			]);
			assert.equal(await ui.evaluate("window.pwned"), undefined);
		});

		await t.test("a host answer whose type does not match its bytes is refused, and one that does is shown", async () => {
			await open("mislabeled");
			await show("form-mislabeled", `<form><img src="https://example.test/a.png" alt="A"><img src="https://example.test/b.gif" alt="B"><label>Name <input name="who"></label></form>`);
			await waitReads(2);
			const [first, second] = await reads();
			await answer(first!, { ok: true, dataUri: `data:image/gif;base64,${PNG}` });
			await answer(second!, { ok: true, dataUri: `data:image/gif;base64,${GIF}` });
			await ui.wait("document.querySelectorAll('.omp-form img').length===1");
			assert.deepEqual(await media(), [`▣ A — couldn't load: ${REASON_TYPE}`]);
			assert.equal((await imgs())[0]!.src, `data:image/gif;base64,${GIF}`);
		});

		await t.test("an inline <svg>, a data:image/svg+xml source and an answered SVG are sanitised and shown as image/svg+xml images", async () => {
			await open("svg");
			const dataSvg = `data:image/svg+xml;utf8,${encodeURIComponent(MALICIOUS_SVG)}`;
			const noSize = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>').toString("base64")}`;
			await show("form-svg", `<form>${MALICIOUS_SVG}<img src="${dataSvg.replaceAll('"', "&quot;")}" alt="From data"><img src="${noSize}" alt="Sizeless"><img src="https://example.test/remote.svg" alt="Remote"><label>Name <input name="who"></label></form>`);
			await waitReads(1);
			const [read] = await reads();
			assert.equal(read!.src, "https://example.test/remote.svg", "only the remote source goes to the host");
			await answer(read!, { ok: true, dataUri: `data:image/svg+xml;base64,${Buffer.from(MALICIOUS_SVG.replace("<title>Chart</title>", "")).toString("base64")}` });
			await ui.wait("document.querySelectorAll('.omp-form img').length===3");
			const shown = await imgs();
			assert.deepEqual(shown.map(image => image.alt), ["Chart", "From data", "Remote"], "the figure's title stands in for a missing alt");
			for (const image of shown) {
				assert.match(image.src, /^data:image\/svg\+xml;charset=utf-8,/);
				const text = svgText(image.src);
				assert.doesNotMatch(text, /script|onload|onclick|foreignObject|pwned/i, "nothing active reaches the image");
				assert.match(text, /<rect/, "the drawing is kept");
				assert.equal(image.width, "40");
				assert.equal(image.height, "20");
				assert.equal(image.maxWidth, "100%");
			}
			assert.equal(await ui.evaluate("document.querySelectorAll('.omp-form svg, .omp-form script, .omp-form foreignObject').length"), 0, "no markup of the model's is mounted");
			assert.deepEqual(await media(), [
				"Unsafe or unsupported parts were removed.",
				"Unsafe or unsupported parts were removed.",
				"▣ Sizeless — couldn't draw: The figure has no viewBox or size",
				"Unsafe or unsupported parts were removed.",
			], "a note for each figure that lost parts, in document order, and a refusal line for the one that cannot be drawn");
			assert.equal(await ui.evaluate("window.pwned"), undefined);
			assert.deepEqual(await ui.evaluate("window.errors"), []);
			// The model's three event attributes (onload, two onclick) are reported once each as blocked inline handlers (script-src-attr) while the page reads the form; none ran (`pwned` above). What must not appear is a refused picture.
			const violations = await ui.evaluate<string[]>("window.csp.map(entry=>entry.split(' ')[0])");
			assert.deepEqual(violations.filter(directive => directive !== "script-src-attr"), [], "no picture is blocked by the page's policy");
		});

		await t.test("an <img> inside a label shows only its alt and asks nothing", async () => {
			await open("label");
			await show("form-label", `<form><label>Name <img src="https://example.test/icon.png" alt="icon"> <input name="who"></label></form>`);
			assert.deepEqual(await reads(), []);
			assert.equal(await ui.evaluate("document.querySelectorAll('.omp-form img').length"), 0);
			assert.match(await ui.evaluate<string>("document.querySelector('.omp-form-card').textContent"), /Name icon/);
		});

		await t.test("a form of 64 images has at most 4 reads outstanding and sends the next only when an answer arrives", async () => {
			await open("sixty-four");
			const sources = Array.from({ length: 64 }, (_, at) => `https://example.test/i${at}.png`);
			await show("form-64", `<form>${sources.map((src, at) => `<img src="${src}" alt="i${at}">`).join("")}<label>Name <input name="who"></label></form>`);
			await waitReads(4);
			// The fifth read, were the page to send it, goes out in the same turn as the fourth; nothing is awaited for it.
			assert.equal((await reads()).length, 4, "four at once and no fifth while none is answered");
			const answered = new Set<string>();
			let most = 0;
			for (;;) {
				const all = await reads();
				const outstanding = all.filter(read => !answered.has(read.requestId));
				most = Math.max(most, outstanding.length);
				assert.ok(outstanding.length <= 4, `${outstanding.length} outstanding`);
				if (answered.size === 64) break;
				const next = outstanding[0]!;
				await answer(next, answered.size % 2 === 0 ? { ok: true, dataUri: `data:image/png;base64,${PNG}` } : { ok: false, reason: "not found" });
				answered.add(next.requestId);
				if (answered.size === 1) {
					await waitReads(5);
					assert.equal((await reads()).length, 5, "the fifth read waited for the first answer");
				}
				await waitReads(Math.min(64, answered.size + 4));
			}
			assert.equal(most, 4);
			const all = await reads();
			assert.equal(all.length, 64);
			assert.deepEqual(all.map(read => read.src).sort(), [...sources].sort(), "every source is asked exactly once");
			await ui.wait("document.querySelectorAll('.omp-form img').length===32");
			assert.equal((await media()).filter(line => line.endsWith("couldn't load: not found")).length, 32);
		});

		await t.test("an answer for a closed form is dropped, and a form's reads stop with it", async () => {
			await open("closed");
			const six = Array.from({ length: 6 }, (_, at) => `<img src="https://example.test/old${at}.png" alt="old${at}">`).join("");
			await show("form-old", `<form>${six}<label>Name <input name="who"></label></form>`);
			await waitReads(4);
			const old = await reads();
			await ui.evaluate("window.ui.receive({type:'omp:chat-ui-cancel',epoch:window.ui.epoch,targetId:'form-old'})");
			await ui.wait("document.querySelector('.omp-form') === null");
			await show("form-new", `<form><img src="https://example.test/old0.png" alt="Same source"><label>Name <input name="who"></label></form>`);
			await waitReads(5);
			const fresh = (await reads()).at(-1)!;
			assert.equal(fresh.formId, "form-new");
			await answer(old[0]!, { ok: true, dataUri: `data:image/png;base64,${PNG}` });
			await answer({ requestId: old[1]!.requestId, formId: "form-new" }, { ok: true, dataUri: `data:image/png;base64,${PNG}` });
			await answer({ requestId: fresh.requestId, formId: "form-old" }, { ok: true, dataUri: `data:image/png;base64,${PNG}` });
			// Dropped answers change nothing on screen: let two frames pass so that a wrong match would have been drawn.
			await ui.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
			assert.deepEqual(await media(), ["▣ Same source — loading…"], "matched by requestId and formId, so none of these is the new form's answer");
			assert.equal((await reads()).length, 5, "the closed form's fifth read was never sent");
			await answer(fresh, { ok: true, dataUri: `data:image/png;base64,${PNG}` });
			await ui.wait("document.querySelectorAll('.omp-form img').length===1");
			assert.deepEqual(await ui.evaluate("window.errors"), []);
		});
	} finally {
		page?.socket.close(); browser?.socket.close();
		child.kill();
		await once(child, "exit").catch(() => undefined);
		server.close();
		await rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});
