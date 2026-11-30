/**
 * The picture read of an `ask` form (`omp:chat-form-image-read` / `omp:chat-form-image`) is served by the runtime to the asking page
 * alone, for the open form of the tab's conversation and for no other: a local HTTP server and files under the test's own temp folder
 * stand for the pictures. Runner: `node --test src/host/chat-runtime-form-images.test.ts`.
 */
import assert from "node:assert/strict";
import * as fsp from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { parseChatHostMessage, parseChatWebviewMessage, type ChatHostMessage } from "../protocol/chat-messages.ts";
import type { ChatFormImageReadMessage } from "../protocol/form-image-messages.ts";
import { parseGuestHostMessage, parseGuestWebviewMessage } from "../protocol/messages.ts";
import { recordingLogger, type LoggedLine } from "../shared/logger.ts";
import { ChatRuntime, type ChatPage } from "./chat-runtime.ts";
import type { FormImageTransport } from "./form-images.ts";
import { FakeRpcChannel } from "./rpc/fake-channel.ts";
import { RpcSession } from "./rpc/session.ts";
import { ManualTimers, tick, waitUntil } from "./rpc/test-support.ts";

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PUBLIC_NAME = "pictures.example.test";
const PUBLIC_ADDRESS = "93.184.216.34";
const NOT_OF_THE_FORM = "not an image of this form";

function png(size: number, fill: number): Buffer {
	const bytes = Buffer.alloc(size, fill);
	Buffer.from(PNG_HEAD).copy(bytes);
	return bytes;
}
const pngUri = (bytes: Buffer): string => `data:image/png;base64,${bytes.toString("base64")}`;

const WEB_PICTURE = png(48, 3);
const LOCAL_PICTURE = png(40, 5);
const BIG_PICTURE = png(4000, 9);

let folder = "";
let server: http.Server;
let port = 0;
let served: string[] = [];
let webSrc = "";
const slowRequests: (() => void)[] = [];

before(async () => {
	folder = await fsp.mkdtemp(join(tmpdir(), "omp-desk-form-image-runtime-"));
	await fsp.mkdir(join(folder, "pics"));
	await fsp.writeFile(join(folder, "pics", "local.png"), LOCAL_PICTURE);
	server = http.createServer((request, response) => {
		served.push(request.url ?? "");
		response.on("error", () => undefined);
		if (request.url === "/web.png") { response.writeHead(200, { "content-type": "image/png" }); response.end(WEB_PICTURE); return; }
		if (request.url === "/big.png") { response.writeHead(200); response.end(BIG_PICTURE); return; }
		// Held until the test lets it go: a picture that is still being read when its form closes.
		if (request.url === "/slow.png") { slowRequests.push(() => { response.writeHead(200); response.end(png(32, 2)); }); return; }
		response.writeHead(404);
		response.end("nope");
	});
	await listen(server);
	port = (server.address() as AddressInfo).port;
	webSrc = `http://${PUBLIC_NAME}:${port}/web.png`;
	OPEN_FORM = formHtml(webSrc, "pics/local.png", "pics/missing.png");
});

after(async () => {
	await close(server);
	await fsp.rm(folder, { recursive: true, force: true });
});

/** Every request goes to the local server instead of the address the loader judged. */
const viaLocalServer: FormImageTransport = {
	http: ((options: http.RequestOptions, callback?: (response: http.IncomingMessage) => void) => http.request({ ...options, host: "127.0.0.1", port }, callback)) as typeof http.request,
	https: ((options: http.RequestOptions, callback?: (response: http.IncomingMessage) => void) => http.request({ ...options, host: "127.0.0.1", port }, callback)) as typeof http.request,
};

/** A page that records what survives the wire; `limit` models a route that refuses a message over that many characters. */
function recordingPage(id: string, options: { readOnlyReason?: string; limit?: number } = {}): { page: ChatPage; answers: Extract<ChatHostMessage, { type: "omp:chat-form-image" }>[]; all: ChatHostMessage[]; refused: number } {
	const result = { answers: [] as Extract<ChatHostMessage, { type: "omp:chat-form-image" }>[], all: [] as ChatHostMessage[], refused: 0 };
	const page: ChatPage = {
		id,
		post(message) {
			if (options.limit !== undefined && JSON.stringify(message).length > options.limit) { result.refused += 1; return "too-large"; }
			result.all.push(message);
			const parsed = parseChatHostMessage(JSON.parse(JSON.stringify(message)));
			if (parsed?.type === "omp:chat-form-image") result.answers.push(parsed);
			return "sent";
		},
		...(options.readOnlyReason === undefined ? {} : { readOnlyReason: () => options.readOnlyReason! }),
	};
	return { page, ...result, get refused() { return result.refused; } };
}

function rig() {
	const logs: LoggedLine[] = [];
	const timers = new ManualTimers();
	const runtime = new ChatRuntime({
		hostNonce: "form-images-test",
		onEvent() {},
		log: recordingLogger(logs),
		createSession: options => new RpcSession({ ...options, timers, fileExists: async () => true, watchdogIntervalMs: 60 * 60_000 }),
		formImages: { lookup: async () => [{ address: PUBLIC_ADDRESS, family: 4 }], volumeOf: () => ({ driveType: 3 }), transport: viaLocalServer },
	});
	const live = async (tabId: string): Promise<{ session: RpcSession; channel: FakeRpcChannel }> => {
		const channel = new FakeRpcChannel({ sessionFile: `D:/scratch/${tabId}.jsonl` });
		const session = runtime.startLive(tabId, { channel, sessionFile: null, cwd: folder, title: null });
		await waitUntil(() => session.phase === "live");
		return { session, channel };
	};
	return { runtime, logs, live };
}

const formHtml = (...sources: string[]): string => `<form>${sources.map(src => `<img src="${src}" alt="x">`).join("")}<input name="a"></form>`;
let OPEN_FORM = "";

async function open(channel: FakeRpcChannel, id: string, html: string): Promise<void> {
	channel.emit({ type: "extension_ui_request", id, method: "form", html });
	await tick();
}

function listen(target: http.Server): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	target.listen(0, "127.0.0.1", resolve);
	return promise;
}

async function close(target: http.Server): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	target.closeAllConnections();
	target.close(() => resolve());
	await promise;
}

let requestCounter = 0;
function read(formId: string, src: string): ChatFormImageReadMessage {
	requestCounter += 1;
	return { type: "omp:chat-form-image-read", requestId: String(requestCounter).padStart(32, "0"), formId, src };
}

test("a source of the open form is answered to the asking page alone, as a data URI, whether the picture is on the web or in the working directory", async () => {
	served = [];
	const { runtime, live } = rig();
	const { channel } = await live("chat0");
	await open(channel, "f1", OPEN_FORM);
	const asker = recordingPage("asker");
	const bystander = recordingPage("bystander");
	runtime.attachPage("chat0", asker.page);
	runtime.attachPage("chat0", bystander.page);
	const before = bystander.all.length;

	const web = read("f1", webSrc);
	assert.equal(await runtime.handleMessage("chat0", web, asker.page), "accepted");
	assert.deepEqual(asker.answers.at(-1), { type: "omp:chat-form-image", requestId: web.requestId, formId: "f1", ok: true, dataUri: pngUri(WEB_PICTURE) });
	const local = read("f1", "pics/local.png");
	assert.equal(await runtime.handleMessage("chat0", local, asker.page), "accepted");
	assert.deepEqual(asker.answers.at(-1), { type: "omp:chat-form-image", requestId: local.requestId, formId: "f1", ok: true, dataUri: pngUri(LOCAL_PICTURE) });
	assert.deepEqual(bystander.all.slice(before), [], "another page of the same tab is not told");
	assert.deepEqual(served, ["/web.png"]);

	const missing = read("f1", "pics/missing.png");
	await runtime.handleMessage("chat0", missing, asker.page);
	assert.deepEqual(asker.answers.at(-1), { type: "omp:chat-form-image", requestId: missing.requestId, formId: "f1", ok: false, reason: "not found" }, "a failure is a fixed reason");
	runtime.dispose();
});

test("the picture is read once for the form: a source asked again, by any page, is served from the form's results", async () => {
	served = [];
	const { runtime, live } = rig();
	const { channel } = await live("chat0");
	await open(channel, "f1", OPEN_FORM);
	const first = recordingPage("first");
	const second = recordingPage("second");
	await Promise.all([runtime.handleMessage("chat0", read("f1", webSrc), first.page), runtime.handleMessage("chat0", read("f1", webSrc), second.page)]);
	await runtime.handleMessage("chat0", read("f1", webSrc), first.page);
	assert.equal(served.length, 1);
	assert.deepEqual([first.answers.length, second.answers.length], [2, 1]);
	assert.ok([...first.answers, ...second.answers].every(answer => answer.ok));
	runtime.dispose();
});

test("a source the open form does not hold, a form that is not pending and a dialog that is no form are answered as not an image of this form", async () => {
	served = [];
	const { runtime, live } = rig();
	const { channel } = await live("chat0");
	await open(channel, "f1", OPEN_FORM);
	await open(channel, "f2", formHtml("pics/other.png"));
	channel.emit({ type: "extension_ui_request", id: "s1", method: "select", title: "Pick", options: ["a", "b"] });
	await tick();
	const asker = recordingPage("asker");
	await fsp.writeFile(join(folder, "pics", "other.png"), png(30, 1));
	const asked: [string, string][] = [
		["f1", "pics/other.png"],
		["f1", "http://pictures.example.test/else.png"],
		["f1", ""],
		["f1", "../pics/local.png"],
		["ghost", "pics/local.png"],
		["s1", "pics/local.png"],
	];
	for (const [formId, src] of asked) {
		const message = read(formId, src);
		assert.equal(await runtime.handleMessage("chat0", message, asker.page), "accepted", `${formId} ${src}`);
		assert.deepEqual(asker.answers.at(-1), { type: "omp:chat-form-image", requestId: message.requestId, formId, ok: false, reason: NOT_OF_THE_FORM }, `${formId} ${src}`);
	}
	assert.equal(asker.answers.length, asked.length, "every read is answered");
	assert.deepEqual(served, [], "nothing was requested for a refused source");
	// A queued form (not yet shown) is a pending form of the conversation too.
	const queued = read("f2", "pics/other.png");
	await runtime.handleMessage("chat0", queued, asker.page);
	assert.equal(asker.answers.at(-1)?.ok, true);
	runtime.dispose();
});

test("a form that was answered or withdrawn serves no more pictures, even one it had served", async () => {
	served = [];
	const { runtime, live } = rig();
	const { session, channel } = await live("chat0");
	const asker = recordingPage("asker");
	const picture = async (formId: string, src: string): Promise<boolean> => {
		await runtime.handleMessage("chat0", read(formId, src), asker.page);
		const answer = asker.answers.at(-1)!;
		if (!answer.ok) assert.equal(answer.reason, NOT_OF_THE_FORM);
		return answer.ok;
	};

	await open(channel, "answered", OPEN_FORM);
	assert.equal(await picture("answered", webSrc), true);
	assert.equal(await session.respondUi({ id: "answered", cancelled: true }), true);
	assert.equal(await picture("answered", webSrc), false, "the results of an answered form are freed");
	assert.equal(await picture("answered", "pics/local.png"), false);

	await open(channel, "withdrawn", OPEN_FORM);
	assert.equal(await picture("withdrawn", "pics/local.png"), true);
	channel.emit({ type: "extension_ui_request", id: "c1", method: "cancel", targetId: "withdrawn" });
	await tick();
	assert.equal(await picture("withdrawn", "pics/local.png"), false, "OMP's cancel closes the form's pictures");
	assert.equal(await picture("withdrawn", webSrc), false);

	await open(channel, "answered", OPEN_FORM);
	assert.equal(await picture("answered", webSrc), true, "a new form that reuses an id is a new form, with its own results");
	assert.equal(served.length, 2, "one request for the first form's picture and one for the second's");
	runtime.dispose();
});

test("a picture still being read when its form closes is answered as not of the form", async () => {
	const { runtime, live } = rig();
	const { session, channel } = await live("chat0");
	const src = `http://${PUBLIC_NAME}:${port}/slow.png`;
	await open(channel, "f1", formHtml(src));
	const asker = recordingPage("asker");
	const inFlight = runtime.handleMessage("chat0", read("f1", src), asker.page);
	await waitUntil(() => slowRequests.length > 0);
	assert.equal(await session.respondUi({ id: "f1", cancelled: true }), true);
	slowRequests.splice(0).forEach(release => release());
	assert.equal(await inFlight, "accepted");
	assert.equal(asker.answers.length, 1, "the read is answered, never left holding a slot");
	const answer = asker.answers[0]!;
	assert.deepEqual(answer.ok ? "served" : answer.reason, NOT_OF_THE_FORM);
	runtime.dispose();
});

test("a tab with no conversation, and one whose conversation is not live, still answers the read", async () => {
	const { runtime } = rig();
	const orphan = recordingPage("orphan");
	const message = read("f1", "pics/local.png");
	assert.equal(await runtime.handleMessage("ghost", message, orphan.page), "accepted");
	assert.deepEqual(orphan.answers, [{ type: "omp:chat-form-image", requestId: message.requestId, formId: "f1", ok: false, reason: NOT_OF_THE_FORM }]);

	await runtime.showViewOnly("history", { file: join(folder, "none.jsonl"), cwd: folder, title: null, reason: "Stopped", phase: "view-only" });
	const history = recordingPage("history");
	runtime.attachPage("history", history.page);
	assert.equal(await runtime.handleMessage("history", read("f1", "pics/local.png"), history.page), "accepted");
	assert.equal(history.answers.at(-1)?.ok, false);
	assert.equal(await runtime.handleMessage("ghost", read("f1", "pics/local.png"), null), "ignored", "a read with no page to answer is not served");
	runtime.dispose();
});

test("a read-only route is answered with the picture, before the refusal that every other message gets", async () => {
	const { runtime, live } = rig();
	const { channel } = await live("chat0");
	await open(channel, "f1", OPEN_FORM);
	const readOnly = recordingPage("detail", { readOnlyReason: "This page is read-only." });
	runtime.attachPage("chat0", readOnly.page);
	const before = readOnly.all.length;
	assert.equal(await runtime.handleMessage("chat0", read("f1", "pics/local.png"), readOnly.page), "accepted");
	assert.deepEqual(readOnly.all.slice(before).map(message => message.type), ["omp:chat-form-image"], "no notice rides along");
	assert.equal(readOnly.answers.at(-1)?.ok, true);
	runtime.dispose();
});

test("a reply the route cannot carry is answered `too large for this connection`, and a small one on the same route is carried", async () => {
	served = [];
	const { runtime, live } = rig();
	const { channel } = await live("chat0");
	const bigSrc = `http://${PUBLIC_NAME}:${port}/big.png`;
	await open(channel, "f1", formHtml(bigSrc, "pics/local.png"));
	const bridge = recordingPage("bridge", { limit: 1000 });
	const big = read("f1", bigSrc);
	assert.equal(await runtime.handleMessage("chat0", big, bridge.page), "accepted");
	assert.equal(bridge.refused, 1, "the picture was offered to the route once, whole");
	assert.deepEqual(bridge.answers, [{ type: "omp:chat-form-image", requestId: big.requestId, formId: "f1", ok: false, reason: "too large for this connection" }]);
	assert.equal(await runtime.handleMessage("chat0", read("f1", "pics/local.png"), bridge.page), "accepted");
	assert.equal(bridge.answers.at(-1)?.ok, true);
	assert.deepEqual(bridge.all.map(message => message.type).filter(type => type !== "omp:chat-form-image"), [], "nothing else is pushed: no fragments");
	runtime.dispose();
});

test("the log names the fixed reason of a refusal and never the source or a path", async () => {
	const { runtime, logs, live } = rig();
	const { channel } = await live("chat0");
	await open(channel, "f1", OPEN_FORM);
	const page = recordingPage("p");
	await runtime.handleMessage("chat0", read("f1", "pics/missing.png"), page.page);
	await runtime.handleMessage("chat0", read("f1", "elsewhere/secret-name.png"), page.page);
	await runtime.handleMessage("chat0", read("f1", "pics/local.png"), page.page);
	const lines = logs.filter(line => line.message.includes("form picture"));
	assert.equal(lines.length, 2, "one line per refused read, none for a served one");
	assert.ok(lines.every(line => line.level === "debug"));
	assert.ok(lines.some(line => line.message.includes("not found")) && lines.some(line => line.message.includes(NOT_OF_THE_FORM)));
	const everything = logs.map(line => line.message).join("\n");
	for (const secret of ["missing.png", "secret-name", "local.png", folder, webSrc]) assert.ok(!everything.includes(secret), secret);
	runtime.dispose();
});

test("the pictures of a form are not part of the dialog the page is sent", async () => {
	const { runtime, live } = rig();
	const { channel, session } = await live("chat0");
	const page = recordingPage("p");
	runtime.attachPage("chat0", page.page);
	await open(channel, "f1", OPEN_FORM);
	await runtime.handleMessage("chat0", read("f1", "pics/local.png"), page.page);
	const dialog = page.all.find(message => message.type === "omp:chat-ui-request");
	assert.ok(dialog?.type === "omp:chat-ui-request");
	assert.deepEqual(Object.keys(dialog.request).sort(), ["html", "id", "method", "title"]);
	assert.deepEqual(Object.keys(session.model.uiRequest ?? {}).sort(), ["html", "id", "method", "title"]);
	runtime.dispose();
});

test("the read and its answer are parsed on the wire with bounded fields", () => {
	const requestId = "a".repeat(32);
	const good = { type: "omp:chat-form-image-read", requestId, formId: "f1", src: "pics/a.png" };
	assert.deepEqual(parseChatWebviewMessage({ ...good, extra: 1 }), good);
	assert.deepEqual(parseChatWebviewMessage({ ...good, src: "" }), { ...good, src: "" }, "an empty source parses and is answered as not of the form");
	assert.deepEqual(parseChatWebviewMessage({ ...good, src: "a".repeat(4096) }), { ...good, src: "a".repeat(4096) });
	for (const bad of [
		{ ...good, src: "a".repeat(4097) },
		{ ...good, src: 7 },
		{ ...good, src: undefined },
		{ ...good, formId: "" },
		{ ...good, formId: "f".repeat(257) },
		{ ...good, formId: 3 },
		{ ...good, requestId: "nope" },
		{ ...good, requestId: undefined },
	]) assert.equal(parseChatWebviewMessage(bad), null, JSON.stringify(bad).slice(0, 80));
	assert.deepEqual(parseGuestWebviewMessage(good), good, "the guest vocabulary routes it");

	const answer = { type: "omp:chat-form-image", requestId, formId: "f1" };
	const dataUri = `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`;
	assert.deepEqual(parseChatHostMessage({ ...answer, ok: true, dataUri, extra: 1 }), { ...answer, ok: true, dataUri });
	for (const reason of [NOT_OF_THE_FORM, "no working directory", "not found", "HTTP 404", "HTTP 503", "timed out after 10 s", "larger than 10 MiB", "not a PNG, JPEG, GIF, WebP or SVG image", "blocked path", "address not public", "could not be read", "form image budget used up", "too large for this connection"]) {
		assert.deepEqual(parseChatHostMessage({ ...answer, ok: false, reason }), { ...answer, ok: false, reason }, reason);
	}
	assert.deepEqual(parseGuestHostMessage({ ...answer, ok: false, reason: "not found" }), { ...answer, ok: false, reason: "not found" }, "the guest vocabulary routes it");
	for (const bad of [
		{ ...answer, ok: false, reason: "ENOENT: C:\\secret\\path" },
		{ ...answer, ok: false, reason: "HTTP 20" },
		{ ...answer, ok: false },
		{ ...answer, ok: true },
		{ ...answer, ok: true, dataUri: "data:text/html;base64,AAAA" },
		{ ...answer, ok: true, dataUri: "https://example.test/a.png" },
		{ ...answer, ok: true, dataUri: `data:image/png;base64,${"A".repeat(14 * 1024 * 1024)}` },
		{ ...answer, ok: "yes", dataUri },
		{ ...answer, requestId: "nope", ok: true, dataUri },
		{ ...answer, formId: "", ok: true, dataUri },
	]) assert.equal(parseChatHostMessage(bad), null, JSON.stringify(bad).slice(0, 80));
});
