/**
 * The HTML `ask` form's card (`components/FormDialog.tsx`), rendered by the real React app in an owned headless Chromium:
 * where the card appears, the controls and their answers read off the posted `omp:chat-ui-response`, rule breaks flagged
 * beside the field while Submit still sends them, the one size refusal, Cancel, Escape and `ui-cancel`, the countdown text,
 * and a hostile form that must leave no element of the model's markup in the card.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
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
const epoch = { nonce: "form-ui-test", counter: 1 };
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

const MIXED = `<form>
<fieldset><legend>Setup</legend><p>Which <code>database</code>?</p>
<label><input type="radio" name="db" value="pg"> Postgres</label>
<label><input type="radio" name="db" value="my"> MySQL</label></fieldset>
<fieldset><legend>Extras</legend>
<label><input type="checkbox" name="extras" value="a"> Alpha</label>
<label><input type="checkbox" name="extras" value="b"> Beta</label>
<label><input type="checkbox" name="extras" value="c"> Gamma</label>
<label>Size <select name="size"><option>S</option><option selected>M</option></select></label>
<label>Replicas <input type="number" name="replicas" min="5"></label>
<label>Name <input name="who" required></label>
</fieldset></form>`;

const HOSTILE = `<form><script>window.pwned = 1</script><img src="x" alt="a picture" onerror="window.pwned = 2">
<svg xmlns="http://www.w3.org/2000/svg" onload="window.pwned = 3"><script>window.pwned = 4</script><foreignObject><div onclick="window.pwned = 5"></div></foreignObject></svg>
<a href="javascript:window.pwned = 6">click</a><p onclick="window.pwned = 7">Hello</p><label>Name <input name="who"></label></form>`;

// Skipped when no Chromium-based browser is found; set OMP_TEST_CHROMIUM to point at one.
test("form dialog: the card, its answers, rule flags, Cancel, ui-cancel, the countdown and a hostile form", { skip: browserPath === undefined, timeout: 160_000 }, async t => {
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
		window.acquireVsCodeApi=()=>({postMessage(message){window.sent.push(message);document.dispatchEvent(new Event("fixture-post"))},setState(){}});</script>
		</head>`));
	});
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	const address = server.address(); assert.ok(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}/`;
	const profile = await mkdtemp(join(tmpdir(), "omp-form-dialog-ui-"));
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
		/** Show a form request and wait for its card. */
		async function show(id: string, html: string, extra: Record<string, unknown> = {}): Promise<void> {
			const request = JSON.stringify({ id, method: "form", title: "OMP asks you to fill in a form", html, ...extra });
			await ui.evaluate(`window.ui.push({uiRequests:[${request}],working:true,settled:false})`);
			await ui.wait("document.querySelector('.omp-form')");
		}
		const responses = () => ui.evaluate<Array<Record<string, unknown>>>("window.sent.filter(message=>message.type==='omp:chat-ui-response').map(message=>JSON.parse(JSON.stringify(message.response)))");
		/** Type into the control matching `selector`, through the browser's own text insertion. */
		async function type(selector: string, text: string): Promise<void> {
			await ui.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
			await ui.call("Input.insertText", { text });
		}
		const click = (selector: string) => ui.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
		const section = (at: number, rest: string) => `.omp-form-section:nth-of-type(${at}) ${rest}`;
		const row = (at: number, option: number) => `${section(at, "")}.omp-form-options .omp-ask-option:nth-child(${option})`;

		await t.test("a form request shows one scrolling card where the ask dialog shows, one block per fieldset, Submit last", async () => {
			await open("card");
			await show("form-card", MIXED);
			const facts = await ui.evaluate<{ cards: number; title: number; sections: string[]; legends: string[]; submitLast: boolean; scrolls: boolean; bounded: boolean; heading: string; code: string[]; ask: number; cancel: string }>(`(()=>{
			 const body=document.querySelector('.omp-form-body'),card=document.querySelector('.omp-form-card'),submit=card.lastElementChild;
			 return{cards:document.querySelectorAll('.omp-ask .omp-form-card').length,title:document.querySelectorAll('.omp-ask-title').length,
			  sections:[...document.querySelectorAll('.omp-form-section')].map(s=>s.tagName),legends:[...document.querySelectorAll('.omp-form-legend')].map(l=>l.textContent),
			  submitLast:submit.classList.contains('omp-form-submit')&&submit.querySelector('.omp-btn--primary').textContent.trim()==='Submit',
			  scrolls:getComputedStyle(body).overflowY==='auto',bounded:getComputedStyle(card).maxHeight!=='none',
			  heading:document.querySelector('.omp-form-text').textContent,code:[...document.querySelectorAll('.omp-form-text code')].map(c=>c.textContent),
			  ask:document.querySelectorAll('.omp-ask-dialog').length,cancel:document.querySelector('.omp-ask-actions .omp-btn').textContent.trim()}})()`);
			assert.equal(facts.cards, 1, "one card inside the ask frame");
			assert.equal(facts.title, 0, "the composer's own title row is skipped for a form");
			assert.deepEqual(facts.sections, ["SECTION", "SECTION"]);
			assert.deepEqual(facts.legends, ["Setup", "Extras"]);
			assert.equal(facts.submitLast, true);
			assert.equal(facts.scrolls && facts.bounded, true, "bounded height, scrolling inside");
			assert.equal(facts.heading, "Which database?");
			assert.deepEqual(facts.code, ["database"], "emphasis is an element made by React, not markup");
			assert.equal(facts.ask, 0, "no AskDialog for a form");
			assert.equal(facts.cancel, "Cancel", "the composer's footer stays");
			assert.equal(await ui.evaluate("document.querySelector('.omp-ask-timer')"), null, "no timeout, no countdown");
			assert.deepEqual(await ui.evaluate("window.errors"), []);
		});

		await t.test("radio + Other, a checkbox array, a select, a flagged required field and a rule break are all submitted as entered", async () => {
			// The radio group: Postgres, MySQL, then the Other row (the form's own options do not include one).
			assert.equal(await ui.evaluate(`document.querySelectorAll(${JSON.stringify(section(1, ".omp-ask-option"))}).length`), 3);
			assert.equal(await ui.evaluate(`document.querySelector(${JSON.stringify(`${row(1, 3)} .omp-ask-option-label`)}).textContent`), "Other (type your own)");
			await click(row(1, 1));
			assert.equal(await ui.evaluate(`document.querySelector(${JSON.stringify(row(1, 1))}).getAttribute('aria-checked')`), "true");
			await click(row(1, 3));
			await ui.wait(`document.querySelector(${JSON.stringify(section(1, "input.omp-input"))})`);
			assert.equal(await ui.evaluate(`document.querySelector(${JSON.stringify(row(1, 1))}).getAttribute('aria-checked')`), "false", "choosing Other clears the option");
			assert.equal(await ui.evaluate(`document.activeElement===document.querySelector(${JSON.stringify(section(1, "input.omp-input"))})`), true, "the Other box takes the focus");
			await type(section(1, "input.omp-input"), "SQLite");
			// The checkbox group: Alpha and Gamma, and no free text.
			await click(row(2, 1));
			await click(row(2, 3));
			assert.equal(await ui.evaluate(`document.querySelector(${JSON.stringify(row(2, 2))}).getAttribute('role')`), "checkbox");
			// A rule break is flagged next to its field as soon as it is typed.
			assert.equal(await ui.evaluate("document.querySelector('.omp-form-error')"), null, "nothing is flagged while the form is untouched");
			await type("input[type=text][aria-label='Replicas']", "3");
			await ui.wait("document.querySelector('.omp-form-error')?.textContent==='Must be at least 5'");
			// An empty required field is flagged once the user has passed it.
			await ui.evaluate("document.querySelector('input[aria-label=Name]').focus()");
			await ui.evaluate("document.querySelector('.omp-form-submit .omp-btn--primary').focus()");
			await ui.wait("document.querySelectorAll('.omp-form-error').length===2");
			const flagged = await ui.evaluate<{ errors: string[]; invalid: string[]; described: boolean; line: string }>(`(()=>{const input=document.querySelector('input[aria-label=Name]');
			 return{errors:[...document.querySelectorAll('.omp-form-error')].map(e=>e.textContent),invalid:[...document.querySelectorAll('[aria-invalid=true]')].map(e=>e.getAttribute('aria-label')),
			  described:document.getElementById(input.getAttribute('aria-describedby')).textContent==='Required',line:document.querySelector('.omp-form-submit .omp-ask-help').textContent}})()`);
			assert.deepEqual(flagged.errors, ["Must be at least 5", "Required"]);
			assert.deepEqual(flagged.invalid, ["Replicas", "Name"]);
			assert.equal(flagged.described, true);
			assert.equal(flagged.line, "2 answers break the form's rules; Submit sends them as entered.");
			assert.equal(await ui.evaluate("document.querySelector('.omp-form-submit .omp-btn--primary').disabled"), false, "a rule break never disables Submit");
			assert.deepEqual(await responses(), [], "nothing is sent before Submit");
			await click(".omp-form-submit .omp-btn--primary");
			await ui.wait("window.sent.some(message=>message.type==='omp:chat-ui-response')");
			assert.deepEqual(await responses(), [{ id: "form-card", data: { db: "SQLite", extras: ["a", "c"], size: "M", replicas: 3, who: "" } }]);
			await ui.wait("document.querySelector('.omp-form') === null");
			assert.deepEqual(await ui.evaluate("window.errors"), []);
		});

		await t.test("Cancel and Escape send cancelled, once", async () => {
			await open("cancel");
			await show("form-cancel", MIXED);
			await click(".omp-ask-actions .omp-btn");
			await ui.wait("window.sent.some(message=>message.type==='omp:chat-ui-response')");
			assert.deepEqual(await responses(), [{ id: "form-cancel", cancelled: true }]);
			await ui.wait("document.querySelector('.omp-form') === null");
			await open("escape");
			await show("form-escape", MIXED);
			await type("input[aria-label=Name]", "typed");
			await ui.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
			await ui.wait("window.sent.some(message=>message.type==='omp:chat-ui-response')");
			assert.deepEqual(await responses(), [{ id: "form-escape", cancelled: true }], "one Escape from a text box closes the whole dialog");
		});

		await t.test("a ui-cancel from OMP removes the card with its entries", async () => {
			await open("ui-cancel");
			await show("form-withdrawn", MIXED);
			await type("input[aria-label=Name]", "typed");
			await ui.evaluate("window.ui.receive({type:'omp:chat-ui-cancel',epoch:window.ui.epoch,targetId:'form-withdrawn'})");
			await ui.wait("document.querySelector('.omp-form') === null");
			assert.deepEqual(await responses(), [], "withdrawal sends nothing");
		});

		await t.test("the countdown says what OMP does at the timeout and never counts past it", async () => {
			await open("timer");
			const now = Date.now();
			await show("form-timer", MIXED, { timeoutMs: 90_000, expiresAt: now + 59_500 });
			const text = () => ui.evaluate<string>("document.querySelector('.omp-ask-timer').textContent.trim()");
			assert.match(await text(), /^OMP submits the preselected answers in (5\d s|1 min 00 s)$/);
			assert.equal(await ui.evaluate("document.querySelector('.omp-ask-timer').getAttribute('role')"), "timer");
			assert.equal(await ui.evaluate("document.querySelector('.omp-ask-timer + .omp-ask-help').textContent"),
				"If a preselected answer breaks the form's rules, no answer is given. After a Reload Window the count starts again from the full time.");
			const request = JSON.stringify({ id: "form-timer", method: "form", title: "OMP asks you to fill in a form", html: MIXED, timeoutMs: 90_000, expiresAt: now + 24 * 3_600_000 });
			await ui.evaluate(`window.ui.push({uiRequests:[${request}]})`);
			await ui.wait("document.querySelector('.omp-ask-timer')?.textContent.trim()==='OMP submits the preselected answers in 1 min 30 s'");
		});

		await t.test("a hostile form leaves no element or handler of the model's markup in the card and runs nothing", async () => {
			await open("hostile");
			await show("form-hostile", HOSTILE);
			const facts = await ui.evaluate<{ forbidden: number; handlers: string[]; text: string; pwned: unknown; fields: number }>(`(()=>{const card=document.querySelector('.omp-form');
			 const handlers=[];for(const el of card.querySelectorAll('*'))for(const a of el.attributes)if(/^on/i.test(a.name)||/javascript:/i.test(a.value))handlers.push(el.tagName+'@'+a.name);
			 return{forbidden:card.querySelectorAll('script,img,svg,iframe,a,object,embed,style,foreignobject,[href],[src]').length,handlers,text:card.textContent,pwned:window.pwned,fields:card.querySelectorAll('input[aria-label=Name]').length}})()`);
			assert.equal(facts.forbidden, 0, "no script, img, svg, link or source of the model's");
			assert.deepEqual(facts.handlers, []);
			assert.doesNotMatch(facts.text, /pwned|onerror|onload|javascript/);
			assert.equal(facts.pwned, undefined, "nothing of the model's ran");
			assert.equal(facts.fields, 1, "the form's real field is still drawn");
			assert.match(facts.text, /Hello/);
			await type("input[aria-label=Name]", "Ada");
			await click(".omp-form-submit .omp-btn--primary");
			await ui.wait("window.sent.some(message=>message.type==='omp:chat-ui-response')");
			assert.deepEqual(await responses(), [{ id: "form-hostile", data: { who: "Ada" } }]);
			assert.deepEqual(await ui.evaluate("window.errors"), []);
		});

		await t.test("text between the options of a group is drawn in document order after the whole group, as OMP's layout does", async () => {
			await open("between");
			await show("form-between", `<form><fieldset><legend>Pick</legend><p>Intro</p><label><input type="radio" name="g" value="1"> One</label><p>between</p><label><input type="radio" name="g" value="2"> Two</label><hr><label><input type="radio" name="g" value="3"> Three</label><p>after</p></fieldset></form>`);
			const order = await ui.evaluate<{ labels: string[]; texts: string[]; groupBeforeBetween: boolean; betweenBeforeAfter: boolean; sameSection: boolean }>(`(()=>{
			 const section=document.querySelector('.omp-form-section'),group=section.querySelector('.omp-form-options'),
			  texts=[...section.querySelectorAll('.omp-form-text')],between=texts.find(p=>p.textContent==='between'),after=texts.find(p=>p.textContent==='after'),
			  before=(a,b)=>Boolean(a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING);
			 return{labels:[...group.querySelectorAll('.omp-ask-option-label')].map(l=>l.textContent),texts:texts.map(p=>p.textContent),
			  groupBeforeBetween:before(group,between),betweenBeforeAfter:before(between,after),sameSection:between.closest('section')===section&&group.closest('section')===section}})()`);
			assert.deepEqual(order.labels, ["One", "Two", "Three", "Other (type your own)"], "the group's options stay together in one list");
			assert.deepEqual(order.texts, ["Intro", "between", "after"], "text blocks keep their document order");
			assert.equal(order.groupBeforeBetween, true, "OMP draws the text between the options after the group's controls");
			assert.equal(order.betweenBeforeAfter, true);
			assert.equal(order.sameSection, true);
			await ui.evaluate("window.ui.receive({type:'omp:chat-ui-cancel',epoch:window.ui.epoch,targetId:'form-between'})");
			await ui.wait("document.querySelector('.omp-form') === null");
		});

		await t.test("an answer over the transport bound is refused with the entries kept; a form with no named field cannot be shown", async () => {
			await open("big");
			const big = "x".repeat(200 * 1024);
			await show("form-big", `<form><input type="hidden" name="h" value="${big}"><label>Name <input name="who"></label></form>`);
			await type("input[aria-label=Name]", "kept");
			await click(".omp-form-submit .omp-btn--primary");
			await ui.wait("document.querySelector('.omp-form-submit [role=alert]')");
			assert.match(await ui.evaluate<string>("document.querySelector('.omp-form-submit [role=alert]').textContent"), /too long to send/);
			assert.deepEqual(await responses(), [], "nothing is sent");
			assert.equal(await ui.evaluate("document.querySelector('input[aria-label=Name]').value"), "kept", "the entries stay");
			await ui.evaluate("window.ui.receive({type:'omp:chat-ui-cancel',epoch:window.ui.epoch,targetId:'form-big'})");
			await ui.wait("document.querySelector('.omp-form') === null");
			await show("form-empty", "<form><p>Nothing to answer</p></form>");
			assert.equal(await ui.evaluate("document.querySelector('.omp-form').textContent"), "This form cannot be shown");
			assert.equal(await ui.evaluate("document.querySelectorAll('.omp-form button').length"), 0);
			await click(".omp-ask-actions .omp-btn");
			await ui.wait("window.sent.some(message=>message.type==='omp:chat-ui-response')");
			assert.deepEqual(await responses(), [{ id: "form-empty", cancelled: true }], "only Cancel works");
		});
	} finally {
		page?.socket.close(); browser?.socket.close();
		child.kill();
		await once(child, "exit").catch(() => undefined);
		server.close();
		await rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});
