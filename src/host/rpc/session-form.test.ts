/**
 * OMP >= 19.1's `ask` tool reaches the host as one `extension_ui_request` with method `form` (an HTML form, optional
 * `timeout`) and is answered with `data` or `cancelled`. The session must carry it through the shared dialog path:
 * queue it, post it, answer it, close it on OMP's `cancel`, rebuild it after a reattach, and answer one it cannot
 * show `cancelled` so OMP is never left waiting. Runner: `node --test src/host/rpc/session-form.test.ts`.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { FORM_REQUEST_TITLE } from "../../shared/form-request-title.ts";
import { FakeRpcChannel } from "./fake-channel.ts";
import { RpcSession, type RpcSessionOutput } from "./session.ts";
import { ManualTimers, tick } from "./test-support.ts";

const sessions: RpcSession[] = [];
afterEach(() => {
	for (const session of sessions.splice(0)) session.dispose();
});

const HTML = '<form><label>Name <input name="name"></label><label><input type="radio" name="pick" value="a"> A</label></form>';

async function boot(setup?: (channel: FakeRpcChannel) => void) {
	const channel = new FakeRpcChannel({ sessionFile: null });
	setup?.(channel);
	const timers = new ManualTimers();
	const session = new RpcSession({ channel, sessionFile: null, cwd: "D:\\scratch", hostNonce: "host-a", timers, fileExists: async () => true, watchdogIntervalMs: 60 * 60_000 });
	sessions.push(session);
	const outputs: RpcSessionOutput[] = [];
	session.subscribe(output => outputs.push(output));
	await session.start();
	await tick();
	return { channel, session, timers, outputs };
}

const responses = (channel: FakeRpcChannel) => channel.written.filter(frame => frame.type === "extension_ui_response");

describe("a form request", () => {
	it("becomes a pending dialog with the fixed title, is posted to the page and counts its timeout from arrival", async () => {
		const { channel, session, timers, outputs } = await boot();
		channel.emit({ type: "extension_ui_request", id: "f1", method: "form", html: HTML, timeout: 90_000 });
		await tick();
		const expected = { id: "f1", method: "form", title: FORM_REQUEST_TITLE, html: HTML, timeoutMs: 90_000, expiresAt: timers.now() + 90_000 };
		assert.deepEqual(session.model.uiRequest, expected);
		const posted = outputs.filter(output => output.type === "ui-request");
		assert.equal(posted.length, 1);
		assert.deepEqual(posted[0]?.type === "ui-request" ? posted[0].request : null, expected);
		assert.equal(session.diagnostics().unrenderableDialogs, 0);
	});

	it("has no expiry when OMP set no timeout", async () => {
		const { channel, session } = await boot();
		channel.emit({ type: "extension_ui_request", id: "f2", method: "form", html: HTML });
		await tick();
		assert.deepEqual(session.model.uiRequest, { id: "f2", method: "form", title: FORM_REQUEST_TITLE, html: HTML });
	});

	it("is answered cancelled at once when it cannot be shown, so OMP is not left waiting", async () => {
		const { channel, session } = await boot();
		for (const [id, frame] of [
			["blank", { html: "  \n " }],
			["missing", {}],
			["not-text", { html: 7 }],
			["huge", { html: "x".repeat(64 * 1024 * 1024 + 1) }],
		] as const) channel.emit({ type: "extension_ui_request", id, method: "form", ...frame });
		await tick();
		assert.equal(session.model.uiRequest, null);
		assert.deepEqual(responses(channel), ["blank", "missing", "not-text", "huge"].map(id => ({ type: "extension_ui_response", id, cancelled: true })));
		assert.equal(session.diagnostics().unrenderableDialogs, 4);
	});
});

describe("answering a form", () => {
	it("writes the data OMP validates and closes the dialog", async () => {
		const { channel, session, outputs } = await boot();
		channel.emit({ type: "extension_ui_request", id: "f1", method: "form", html: HTML });
		await tick();
		const data = { name: "Ada", pick: "a", tags: ["x", "y"], count: 3 };
		assert.equal(await session.respondUi({ id: "f1", data }), true);
		assert.deepEqual(responses(channel), [{ type: "extension_ui_response", id: "f1", data }]);
		assert.equal(session.model.uiRequest, null);
		assert.ok(outputs.some(output => output.type === "ui-cancel" && output.targetId === "f1"), "the page closes the card");
	});

	it("writes cancelled without timedOut: OMP owns the clock", async () => {
		const { channel, session } = await boot();
		channel.emit({ type: "extension_ui_request", id: "f1", method: "form", html: HTML, timeout: 5_000 });
		await tick();
		assert.equal(await session.respondUi({ id: "f1", cancelled: true }), true);
		assert.deepEqual(responses(channel), [{ type: "extension_ui_response", id: "f1", cancelled: true }]);
		assert.equal(session.model.uiRequest, null);
	});

	it("refuses any other answer shape and leaves the form open", async () => {
		const { channel, session } = await boot();
		channel.emit({ type: "extension_ui_request", id: "f1", method: "form", html: HTML });
		await tick();
		for (const response of [
			{ id: "f1", value: "Ada" },
			{ id: "f1", confirmed: true },
			{ id: "f1", answers: [{ id: "q", selectedOptions: [] }] },
		] as const) assert.equal(await session.respondUi(response), false, JSON.stringify(response));
		assert.deepEqual(responses(channel), []);
		assert.equal(session.model.uiRequest?.id, "f1");
	});

	it("refuses data for a dialog that is not a form", async () => {
		const { channel, session } = await boot();
		channel.emit({ type: "extension_ui_request", id: "s1", method: "select", title: "Pick", options: ["a", "b"] });
		channel.emit({ type: "extension_ui_request", id: "i1", method: "input", title: "Name" });
		await tick();
		assert.equal(await session.respondUi({ id: "s1", data: { name: "Ada" } }), false);
		assert.equal(await session.respondUi({ id: "i1", data: { name: "Ada" } }), false);
		assert.deepEqual(responses(channel), []);
		assert.equal(session.model.uiRequest?.id, "s1");
	});

	it("refuses data for a dialog nobody asked", async () => {
		const { channel, session } = await boot();
		assert.equal(await session.respondUi({ id: "ghost", data: {} }), false);
		assert.deepEqual(responses(channel), []);
	});

	it("measures the answer as the bridge encodes it, not in UTF-8 bytes", async () => {
		const { channel, session } = await boot();
		channel.emit({ type: "extension_ui_request", id: "f1", method: "form", html: HTML });
		await tick();
		// 40,000 CJK characters are 120,000 bytes of UTF-8 but 240,000 characters once escaped (the bound is 196,608).
		assert.equal(await session.respondUi({ id: "f1", data: { note: "\u4e2d".repeat(40_000) } }), false);
		assert.deepEqual(responses(channel), []);
		assert.equal(session.model.uiRequest?.id, "f1", "the form stays answerable");
		assert.equal(await session.respondUi({ id: "f1", data: { note: "\u4e2d".repeat(30_000) } }), true);
		assert.equal(responses(channel).length, 1);
	});
});

describe("a form OMP withdraws or the page reattaches to", () => {
	it("is closed by `cancel` naming it, and the page is told", async () => {
		const { channel, session, outputs } = await boot();
		channel.emit({ type: "extension_ui_request", id: "f1", method: "form", html: HTML, timeout: 1_000 });
		await tick();
		channel.emit({ type: "extension_ui_request", id: "c1", method: "cancel", targetId: "f1" });
		await tick();
		assert.equal(session.model.uiRequest, null);
		assert.ok(outputs.some(output => output.type === "ui-cancel" && output.targetId === "f1"));
		assert.equal(await session.respondUi({ id: "f1", data: { name: "late" } }), false, "a late answer is not written");
		assert.deepEqual(responses(channel), []);
	});

	it("is rebuilt from the replay after a reattach, with its timeout counted again", async () => {
		const { session, timers, outputs } = await boot(channel => {
			channel.emit({ type: "extension_ui_request", id: "f1", method: "form", html: HTML, timeout: 30_000 });
		});
		assert.deepEqual(session.model.uiRequest, { id: "f1", method: "form", title: FORM_REQUEST_TITLE, html: HTML, timeoutMs: 30_000, expiresAt: timers.now() + 30_000 });
		const live = outputs.findLast(output => output.type === "snapshot" && output.payload.phase === "live");
		assert.ok(live?.type === "snapshot");
		assert.deepEqual(live.payload.uiRequests.map(request => request.id), ["f1"], "the snapshot carries the pending form");
	});
});
