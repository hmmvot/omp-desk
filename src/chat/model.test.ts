/**
 * Behavioral tests for the chat model reducer shared by the host and the page: pending rows and their
 * reconciliation, epoch fencing, snapshot round trip, the dialog queue, notices and presentation state, and the
 * todo/window projections. Runner: `node --test src/chat/model.test.ts`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatEntry, ChatMessage } from "./messages.ts";
import {
	MAX_COMMAND_OUTPUTS,
	MAX_FORM_HTML_CHARS,
	MAX_COMMAND_OUTPUT_TEXT,
	applyChatEntries,
	applyChatEvent,
	applyChatOlder,
	applyChatRewrite,
	applyChatSnapshot,
	applyChatUiCancel,
	applyChatUiRequest,
	createChatModel,
	chatTurnInProgress,
	isUnsavedRow,
	markPendingUnsaved,
	askAnswersMatch,
	normalizeUiRequest,
	reduceChatFrame,
	snapshotOf,
	windowOf,
	type ChatEpoch,
	type ChatEventFrame,
	type ChatModel,
	type ChatSnapshotPayload,
} from "./model.ts";
import { assistantMessage, messageEntry, toolResultMessage, userMessage } from "../host/rpc/test-support.ts";
import { positionTranscript } from "./projection.ts";
import { CLEAR_MARKER_TYPE } from "./clear.ts";
import { splitClearedHistory } from "./cleared-history.ts";
import { FORM_REQUEST_TITLE } from "../shared/form-request-title.ts";

const EPOCH: ChatEpoch = { nonce: "n", counter: 1 };

function emptySnapshot(overrides: Partial<ChatSnapshotPayload> = {}): ChatSnapshotPayload {
	return {
		...snapshotOf(createChatModel(), EPOCH),
		phase: "live",
		header: { id: "s", cwd: "c", timestamp: "" },
		...overrides,
	};
}

function live(overrides: Partial<ChatSnapshotPayload> = {}): ChatModel {
	return applyChatSnapshot(createChatModel(), emptySnapshot(overrides), { now: 1 });
}

function end(model: ChatModel, messageId: string, message: ChatMessage): ChatModel {
	return reduceChatFrame(model, { type: "message_end", messageId, message }, { now: 1 });
}

const ids = (model: ChatModel): string[] => model.entries.map(entry => entry.id);

describe("link stalled", () => {
	it("is set and cleared by its host-owned frame, and a repeat changes nothing", () => {
		const base = live();
		assert.equal(base.linkStalled, false);
		const stalled = reduceChatFrame(base, { type: "link_stalled", stalled: true }, { now: 2 });
		assert.equal(stalled.linkStalled, true);
		assert.equal(reduceChatFrame(stalled, { type: "link_stalled", stalled: true }, { now: 3 }), stalled, "no new model for the same state");
		assert.equal(reduceChatFrame(stalled, { type: "link_stalled", stalled: false }, { now: 4 }).linkStalled, false);
	});

	it("travels in a snapshot only while set, and a fresh snapshot replaces what the page held", () => {
		const stalled = reduceChatFrame(live(), { type: "link_stalled", stalled: true }, { now: 2 });
		assert.equal(snapshotOf(stalled, EPOCH).linkStalled, true);
		assert.equal("linkStalled" in snapshotOf(live(), EPOCH), false);
		assert.equal(applyChatSnapshot(createChatModel(), { ...emptySnapshot(), linkStalled: true }, { now: 1 }).linkStalled, true);
		assert.equal(applyChatSnapshot(stalled, emptySnapshot(), { now: 3 }).linkStalled, false);
	});
});

describe("a tool's observed start", () => {
	it("is marked only when tool_execution_start was seen, not when the record began at an update", () => {
		let model = reduceChatFrame(live(), { type: "tool_execution_start", toolCallId: "seen", toolName: "read", args: {} }, { now: 100 });
		model = reduceChatFrame(model, { type: "tool_execution_update", toolCallId: "late", toolName: "read", args: {}, partialResult: {} }, { now: 250 });
		assert.equal(model.activeTools.get("seen")?.startObserved, true);
		assert.equal(model.activeTools.get("late")?.startObserved, undefined);
		assert.equal(model.activeTools.get("late")?.startedAt, 250);
		const restored = applyChatSnapshot(createChatModel(), snapshotOf(model, EPOCH));
		assert.equal(restored.activeTools.get("seen")?.startObserved, true, "a snapshot carries it");
		assert.equal(restored.activeTools.get("late")?.startObserved, undefined);
	});
});

describe("a snapshot of rows the page already holds", () => {
	it("keeps the held object of every row whose content did not change, and takes the new object of one that did", () => {
		const rows = [messageEntry("u1", null, userMessage("first", 1)), messageEntry("u2", "u1", userMessage("second", 2)), messageEntry("u3", "u2", userMessage("third", 3))];
		const held = live({ entries: rows });
		// A snapshot is parsed anew: the same rows come back as new objects, one of them edited, one of them new.
		const fresh: ChatEntry[] = JSON.parse(JSON.stringify([rows[0], rows[1], messageEntry("u3", "u2", userMessage("third, edited", 3)), messageEntry("u4", "u3", userMessage("fourth", 4))]));
		const next = applyChatSnapshot(held, emptySnapshot({ entries: fresh }), { now: 2 });
		assert.equal(next.entries[0], held.entries[0], "an unchanged row is the held object: what the page keyed on it stays valid");
		assert.equal(next.entries[1], held.entries[1]);
		assert.equal(next.entries[2], fresh[2], "a changed row is the new object");
		assert.equal(next.entries[3], fresh[3], "a row the page did not hold is the new object");
		assert.deepEqual(ids(next), ["u1", "u2", "u3", "u4"], "the order and the set are the snapshot's");
	});
});

describe("turn working status", () => {
	it("retains streamed and active intents across engine gaps, snapshots and asks until settle", () => {
		let model = reduceChatFrame(live(), { type: "agent_start" }, { now: 100 });
		assert.equal(chatTurnInProgress(model), true);
		assert.equal(model.workingIntent, null);
		const message = { ...assistantMessage("", 101), content: [{ type: "toolCall" as const, id: "read-one", name: "read", arguments: { i: "  Reading source...  ", path: "a.ts" } }] };
		model = reduceChatFrame(model, { type: "message_update", messageId: "reply", message });
		assert.equal(model.workingIntent, "Reading source");
		model = reduceChatFrame(model, { type: "tool_execution_start", toolCallId: "read-two", toolName: "read", args: { i: "Checking behavior." } });
		model = reduceChatFrame(model, { type: "tool_execution_update", toolCallId: "read-two", toolName: "read", args: { i: false }, partialResult: {} });
		model = reduceChatFrame(model, { type: "tool_execution_end", toolCallId: "read-two", toolName: "read", result: {}, isError: false });
		assert.equal(model.workingIntent, "Checking behavior");
		model = reduceChatFrame(model, { type: "agent_end", isTerminal: false, awaitingAsyncWork: true });
		assert.equal(model.working, false);
		assert.equal(chatTurnInProgress(model), true, "async engine gaps do not blink");
		model = applyChatSnapshot(createChatModel(), snapshotOf(model, EPOCH));
		assert.equal(model.workingIntent, "Checking behavior");
		model = applyChatUiRequest(model, { id: "ask", method: "confirm", title: "Continue?", message: "" });
		assert.equal(chatTurnInProgress(model), true);
		model = reduceChatFrame(model, { type: "agent_start" }, { now: 200 });
		assert.equal(model.workingIntent, "Checking behavior", "same turn resumes its intent");
		model = reduceChatFrame(model, { type: "agent_end" });
		assert.equal(chatTurnInProgress(model), true, "terminal engine end still awaits settle");
		model = reduceChatFrame(model, { type: "session_settled" }, { now: 300 });
		assert.equal(chatTurnInProgress(model), false);
		model = reduceChatFrame(model, { type: "agent_start" }, { now: 400 });
		assert.equal(model.workingIntent, null, "a fresh turn cannot reuse an old intent");
	});
});

describe("pending rows", () => {
	it("turns a live message_end into a pending row that the durable entry replaces by role and message timestamp", () => {
		let model = live();
		model = end(model, "msg-1", userMessage("hi", 100));
		model = end(model, "msg-2", assistantMessage("yo", 200));
		assert.deepEqual(ids(model), ["live:msg-1", "live:msg-2"]);
		assert.equal(model.durableCount, 0);

		const durable = messageEntry("d-user", null, userMessage("hi", 100));
		model = applyChatEntries(model, [durable], "d-user", { now: 2 });
		assert.deepEqual(ids(model), ["d-user", "live:msg-2"], "durable rows come first; the unmatched row stays");
		assert.equal(model.durableCount, 1);
		assert.equal(model.leafId, "d-user");
		assert.deepEqual([...model.pending.keys()], ["live:msg-2"]);
	});

	it("does not match on the entry's own persist time and never matches a different role", () => {
		let model = end(live(), "msg-1", userMessage("hi", 100));
		// Same timestamp number, other role; and an entry whose ISO persist time equals the message time.
		const wrongRole = messageEntry("x1", null, assistantMessage("hi", 100));
		const persistTimeOnly: ChatEntry = { ...messageEntry("x2", "x1", userMessage("hi", 999)), timestamp: new Date(100).toISOString() };
		model = applyChatEntries(model, [wrongRole, persistTimeOnly], "x2");
		assert.deepEqual(ids(model), ["x1", "x2", "live:msg-1"]);
	});

	it("is idempotent for a durable id it already holds and for a replayed message_end", () => {
		const durable = messageEntry("d1", null, assistantMessage("a", 500));
		let model = applyChatEntries(live(), [durable], "d1");
		model = applyChatEntries(model, [durable], "d1");
		assert.deepEqual(ids(model), ["d1"]);
		model = end(model, "msg-7", assistantMessage("a", 500));
		assert.deepEqual(ids(model), ["d1"], "a ring replay of an already-durable message is not a new row");
	});

	it("skips a replayed message_end older than the loaded window when older rows exist", () => {
		const model = end(live({ entries: [messageEntry("d5", null, userMessage("new", 5_000))], olderCount: 3 }), "msg-1", userMessage("old", 1_000));
		assert.deepEqual(ids(model), ["d5"]);
		const noOlder = end(live({ entries: [messageEntry("d5", null, userMessage("new", 5_000))], olderCount: 0 }), "msg-1", userMessage("old", 1_000));
		assert.deepEqual(ids(noOlder), ["d5", "live:msg-1"], "with the whole history loaded an unknown message is genuinely pending");
	});

	it("re-ending the same messageId replaces its pending row instead of duplicating it", () => {
		let model = end(live(), "msg-1", assistantMessage("a", 1));
		model = end(model, "msg-1", assistantMessage("ab", 1));
		assert.equal(model.entries.length, 1);
		assert.equal(model.pending.size, 1);
	});

	it("flags unmatched rows unsaved without dropping them, and keeps the flag across a snapshot round trip", () => {
		let model = end(live(), "msg-1", userMessage("hi", 100));
		model = markPendingUnsaved(model);
		assert.equal(isUnsavedRow(model, "live:msg-1"), true);
		assert.equal(markPendingUnsaved(model), model, "idempotent");
		const restored = applyChatSnapshot(createChatModel(), snapshotOf(model, EPOCH));
		assert.deepEqual(ids(restored), ["live:msg-1"]);
		assert.equal(isUnsavedRow(restored, "live:msg-1"), true);
	});

	it("filters durable rows to the chat entry types", () => {
		const usage = { type: "model_usage", id: "mu", parentId: null, timestamp: "", purpose: "x" } as unknown as ChatEntry;
		const model = applyChatEntries(live(), [usage, messageEntry("m", null, userMessage("hi", 1))], "m");
		assert.deepEqual(ids(model), ["m"]);
	});
});

describe("epoch fencing and snapshots", () => {
	it("drops events of another epoch and applies the current one", () => {
		const model = live();
		const frame: ChatEventFrame = { type: "agent_start" };
		assert.equal(applyChatEvent(model, { nonce: "n", counter: 0 }, frame), model);
		assert.equal(applyChatEvent(model, { nonce: "other", counter: 1 }, frame), model);
		assert.equal(applyChatEvent(model, null, frame), model);
		assert.equal(applyChatEvent(model, EPOCH, frame).working, true);
	});

	it("resets unconditionally on a snapshot, even to a lower counter from a new host", () => {
		const first = applyChatSnapshot(createChatModel(), emptySnapshot({ epoch: { nonce: "old", counter: 99 }, working: true }));
		const next = applyChatSnapshot(first, emptySnapshot({ epoch: { nonce: "new", counter: 1 }, working: false }));
		assert.deepEqual(next.epoch, { nonce: "new", counter: 1 });
		assert.equal(next.working, false);
		assert.equal(applyChatEvent(next, { nonce: "old", counter: 99 }, { type: "agent_start" }).working, false);
	});

	it("round-trips the in-flight state through snapshotOf and applyChatSnapshot", () => {
		let model = live();
		model = reduceChatFrame(model, { type: "agent_start" });
		model = reduceChatFrame(model, { type: "message_update", messageId: "msg-3", message: assistantMessage("par", 9) });
		model = reduceChatFrame(model, { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } }, { now: 7 });
		model = applyChatUiRequest(model, { id: "u1", method: "confirm", title: "T", message: "M" });
		model = applyChatUiRequest(model, { id: "u2", method: "input", title: "T2" });
		const restored = applyChatSnapshot(createChatModel(), snapshotOf(model, EPOCH));
		assert.equal(restored.working, true);
		assert.equal(restored.streamId, "msg-3");
		assert.equal(restored.stream?.role, "assistant");
		assert.deepEqual([...restored.activeTools.keys()], ["t1"]);
		assert.equal(restored.uiRequest?.id, "u1");
		assert.deepEqual(restored.uiQueue.map(request => request.id), ["u2"]);
	});
});

describe("streaming projection", () => {
	it("holds the assistant ghost from message_start/update and hands it to a pending row at message_end", () => {
		let model = live();
		model = reduceChatFrame(model, { type: "message_start", messageId: "msg-1", message: assistantMessage("", 10) });
		model = reduceChatFrame(model, { type: "message_update", messageId: "msg-1", message: assistantMessage("hel", 10) });
		assert.equal(model.stream?.role, "assistant");
		assert.deepEqual(ids(model), []);
		model = end(model, "msg-1", assistantMessage("hello", 10));
		assert.equal(model.stream, null);
		assert.deepEqual(ids(model), ["live:msg-1"]);
	});

	it("ignores a user message_start and clears tools when the turn ends", () => {
		let model = reduceChatFrame(live(), { type: "message_start", messageId: "msg-1", message: userMessage("q", 1) });
		assert.equal(model.stream, null);
		model = reduceChatFrame(model, { type: "tool_execution_start", toolCallId: "t", toolName: "x", args: {} });
		model = reduceChatFrame(model, { type: "tool_stream_update", toolCallId: "t", toolName: "x", update: { diff: 1 } });
		assert.deepEqual(model.activeTools.get("t")?.streamUpdate, { diff: 1 });
		model = reduceChatFrame(model, { type: "agent_end" });
		assert.equal(model.activeTools.size, 0);
		assert.equal(model.working, false);
	});

	it("tracks settle: agent_start unsettles, session_settled settles", () => {
		let model = reduceChatFrame(live(), { type: "agent_start" });
		assert.equal(model.settled, false);
		model = reduceChatFrame(model, { type: "prompt_result", id: "vsc:1", status: "completed", agentInvoked: true, sessionSettled: false });
		assert.equal(model.settled, false);
		assert.deepEqual(model.lastPromptResult, { id: "vsc:1", status: "completed", agentInvoked: true, sessionSettled: false });
		model = reduceChatFrame(model, { type: "session_settled" });
		assert.equal(model.settled, true);
		assert.equal(model.working, false);
	});

	it("applies state_update as the authority for the footer and streaming flag", () => {
		let model = reduceChatFrame(live(), { type: "agent_start" });
		model = reduceChatFrame(model, {
			type: "state_update",
			state: { model: null, thinkingLevel: "low", isStreaming: false, isCompacting: false, queuedMessageCount: 1 },
			todoSeed: [],
		});
		assert.equal(model.working, false);
		assert.equal(model.state?.thinkingLevel, "low");
		model = reduceChatFrame(model, { type: "config_update", model: { provider: "p", id: "m", contextWindow: null } });
		assert.equal(model.state?.model?.id, "m");
	});
});

describe("dialogs", () => {
	it("queues FIFO, ignores a duplicate id, and removes the head or a queued one on cancel", () => {
		let model = live();
		for (const id of ["a", "b", "c"]) model = applyChatUiRequest(model, { id, method: "input", title: id });
		model = applyChatUiRequest(model, { id: "b", method: "input", title: "dup" });
		assert.equal(model.uiRequest?.id, "a");
		assert.deepEqual(model.uiQueue.map(request => request.id), ["b", "c"]);
		model = applyChatUiCancel(model, "b");
		assert.deepEqual(model.uiQueue.map(request => request.id), ["c"]);
		model = applyChatUiCancel(model, "a");
		assert.equal(model.uiRequest?.id, "c");
		assert.equal(applyChatUiCancel(model, "zzz"), model);
	});

	it("normalizes and bounds a select request and rejects shapes it cannot render", () => {
		const request = normalizeUiRequest({
			id: "r",
			method: "select",
			title: "T\u0000itle",
			options: ["A", "B"],
			optionDetails: [{ description: "first" }],
		});
		assert.deepEqual(request, { id: "r", method: "select", title: "Title", options: [{ label: "A", description: "first" }, { label: "B" }] });
		const many = normalizeUiRequest({ id: "r", method: "select", title: "t", options: new Array(500).fill("x") });
		assert.equal(many?.method === "select" && many.options.length, 200);
		assert.equal(normalizeUiRequest({ id: "r", method: "select", title: "t", options: [1] }), null);
		assert.equal(normalizeUiRequest({ id: "", method: "input", title: "t" }), null);
		assert.equal(normalizeUiRequest({ id: "r", method: "wat", title: "t" }), null);
		assert.deepEqual(normalizeUiRequest({ id: "r", method: "editor", title: "t", prefill: "p", promptStyle: true }), {
			id: "r",
			method: "editor",
			title: "t",
			prefill: "p",
			promptStyle: true,
		});
	});

	it("keeps OMP's secret hint of an input dialog (18.13.2) and drops it for anything but `true`", () => {
		assert.deepEqual(normalizeUiRequest({ id: "s", method: "input", title: "Token", placeholder: "p", secret: true }), { id: "s", method: "input", title: "Token", placeholder: "p", secret: true });
		assert.deepEqual(normalizeUiRequest({ id: "s", method: "input", title: "Token", secret: true }), { id: "s", method: "input", title: "Token", secret: true });
		for (const secret of [false, "true", 1, null, undefined]) {
			assert.deepEqual(normalizeUiRequest({ id: "s", method: "input", title: "Token", secret }), { id: "s", method: "input", title: "Token" }, String(secret));
		}
		assert.deepEqual(normalizeUiRequest({ id: "e", method: "editor", title: "Edit", secret: true }), { id: "e", method: "editor", title: "Edit" }, "only an input dialog can be secret");
	});

	it("normalizes an ask frame into one request carrying every question and refuses keys it cannot answer faithfully", () => {
		const frame = {
			id: "a1",
			method: "ask",
			questions: [
				{ id: "q1", question: "Scope?", header: " Scope ", options: [{ label: "Narrow", description: " small " }, { label: "Wide" }], recommended: 1 },
				{ id: "q2", question: "Checks?", multi: true, options: [{ label: "Typecheck" }], recommended: 7 },
			],
		};
		const request = normalizeUiRequest(frame);
		assert.deepEqual(request, {
			id: "a1",
			method: "ask",
			title: "Scope? (+1 more)",
			questions: [
				{ id: "q1", question: "Scope?", header: "Scope", options: [{ label: "Narrow", description: "small" }, { label: "Wide" }], multi: false, recommended: 1 },
				{ id: "q2", question: "Checks?", options: [{ label: "Typecheck" }], multi: true },
			],
		});
		// An answer key the child compares by identity is never rewritten: a label sanitising would change makes the dialog unrenderable.
		assert.equal(normalizeUiRequest({ ...frame, questions: [{ id: "q", question: "x", options: [{ label: "A\u0000B" }] }] }), null);
		assert.equal(normalizeUiRequest({ ...frame, questions: [{ id: "q", question: "x", options: [{ label: "A" }, { label: "A" }] }] }), null);
		assert.equal(normalizeUiRequest({ ...frame, questions: [{ id: "q", question: "x", options: [] }, { id: "q", question: "y", options: [] }] }), null);
		assert.equal(normalizeUiRequest({ ...frame, questions: [] }), null);
		assert.equal(normalizeUiRequest({ id: "", method: "ask", questions: frame.questions }), null);
	});

	it("accepts only ask answers the child would accept", () => {
		const request = normalizeUiRequest({
			id: "a1",
			method: "ask",
			questions: [
				{ id: "q1", question: "Scope?", options: [{ label: "Narrow" }, { label: "Wide" }] },
				{ id: "q2", question: "Checks?", multi: true, options: [{ label: "Typecheck" }, { label: "Unit" }] },
			],
		});
		assert.ok(request !== null && request.method === "ask");
		const ok = [{ id: "q1", selectedOptions: ["Narrow"] }, { id: "q2", selectedOptions: ["Typecheck", "Unit"], customInput: "more" }];
		assert.equal(askAnswersMatch(request, ok), true);
		assert.equal(askAnswersMatch(request, [{ id: "q1", selectedOptions: [] }, { id: "q2", selectedOptions: [] }]), true, "unanswered questions are allowed");
		assert.equal(askAnswersMatch(request, ok.slice(0, 1)), false, "one answer per question");
		assert.equal(askAnswersMatch(request, [ok[1]!, ok[0]!]), false, "in question order");
		assert.equal(askAnswersMatch(request, [{ id: "q1", selectedOptions: ["Nope"] }, ok[1]!]), false, "unknown option");
		assert.equal(askAnswersMatch(request, [{ id: "q1", selectedOptions: ["Narrow", "Wide"] }, ok[1]!]), false, "single-select takes one");
		assert.equal(askAnswersMatch(request, [{ id: "q1", selectedOptions: ["Narrow"], customInput: "x" }, ok[1]!]), false, "single-select is one answer or a custom one");
		assert.equal(askAnswersMatch(request, [ok[0]!, { id: "q2", selectedOptions: ["Unit", "Unit"] }]), false, "no repeated option");
	});

	it("normalizes a form frame, which has no title, keeping its html verbatim", () => {
		const html = "  <form>\n<input name=\"a\">\u0000</form>  ";
		assert.deepEqual(normalizeUiRequest({ id: "f1", method: "form", html }), { id: "f1", method: "form", title: FORM_REQUEST_TITLE, html });
		assert.deepEqual(normalizeUiRequest({ id: "f1", method: "form", html, timeout: 90_000, title: "ignored" }), { id: "f1", method: "form", title: FORM_REQUEST_TITLE, html, timeoutMs: 90_000 });
		assert.deepEqual(normalizeUiRequest({ id: "f1", method: "form", html, timeout: 24 * 60 * 60 * 1000 }), { id: "f1", method: "form", title: FORM_REQUEST_TITLE, html, timeoutMs: 24 * 60 * 60 * 1000 }, "24 h is the longest limit");
		for (const timeout of [0, -1, 1.5, Number.NaN, 24 * 60 * 60 * 1000 + 1, "5", null]) {
			assert.deepEqual(normalizeUiRequest({ id: "f1", method: "form", html, timeout }), { id: "f1", method: "form", title: FORM_REQUEST_TITLE, html }, String(timeout));
		}
	});

	it("refuses a form it cannot show: no html, blank html, too much html, a bad id", () => {
		for (const frame of [
			{ id: "f1", method: "form" },
			{ id: "f1", method: "form", html: 5 },
			{ id: "f1", method: "form", html: "" },
			{ id: "f1", method: "form", html: " \n\t " },
			{ id: "f1", method: "form", html: "x".repeat(MAX_FORM_HTML_CHARS + 1) },
			{ id: "", method: "form", html: "<form></form>" },
			{ id: "x".repeat(257), method: "form", html: "<form></form>" },
			{ id: 7, method: "form", html: "<form></form>" },
		]) {
			assert.equal(normalizeUiRequest(frame), null, JSON.stringify(frame).slice(0, 80));
		}
		assert.notEqual(normalizeUiRequest({ id: "f1", method: "form", html: "x".repeat(MAX_FORM_HTML_CHARS) }), null, "the bound itself is allowed");
	});

	it("queues a form and closes it on cancel like any dialog", () => {
		const form = normalizeUiRequest({ id: "f1", method: "form", html: "<form></form>" });
		assert.ok(form !== null);
		let model = applyChatUiRequest(createChatModel(), form);
		assert.equal(model.uiRequest?.id, "f1");
		model = applyChatUiCancel(model, "f1");
		assert.equal(model.uiRequest, null);
	});
});

describe("command output and presentation", () => {
	it("caps handled-command cards and strips control characters without flattening lines", () => {
		let model = live();
		for (let index = 0; index < MAX_COMMAND_OUTPUTS + 5; index += 1) model = reduceChatFrame(model, { type: "command_output", text: `output ${index}` });
		assert.equal(model.ephemeral.filter(item => item.kind === "command_output").length, MAX_COMMAND_OUTPUTS);
		assert.deepEqual(model.ephemeral[0]?.payload, { text: "output 5" });
		model = reduceChatFrame(model, { type: "command_output", text: "line\u0007 one\nline two" });
		assert.deepEqual(model.ephemeral.at(-1)?.payload, { text: "line one\nline two" });
	});

	it("shows OMP's compaction-complete report as nothing and its failure as a warning notice, not as command output", () => {
		let model = reduceChatFrame(live(), { type: "command_output", text: "Compaction complete. Tokens: 269158 -> 58986 (saved 210172)." }, { now: 1 });
		model = reduceChatFrame(model, { type: "command_output", text: "Compaction complete." }, { now: 2 });
		assert.deepEqual(model.ephemeral, []);
		model = reduceChatFrame(model, { type: "command_output", text: "Compaction failed: Nothing to compact (session too small)" }, { now: 3 });
		assert.deepEqual(model.ephemeral.map(item => [item.kind, item.payload]), [["notice", { type: "notice", level: "warning", message: "Nothing to compact (session too small)", source: "Compaction failed" }]]);
		model = reduceChatFrame(model, { type: "command_output", text: "The Compaction complete line inside other output stays." }, { now: 4 });
		assert.equal(model.ephemeral.at(-1)?.kind, "command_output");
		model = reduceChatFrame(live(), { type: "auto_compaction_end", action: "context-full", aborted: false, willRetry: false }, { now: 5 });
		assert.deepEqual([model.maintenance?.status, model.ephemeral], ["complete", []], "a completed pass keeps its state and adds no row");
		model = reduceChatFrame(live(), { type: "auto_compaction_end", action: "soft", aborted: false, willRetry: false, skipped: true }, { now: 6 });
		assert.deepEqual([model.maintenance?.status, model.ephemeral], ["skipped", []]);
	});

	it("shows one failure notice when OMP announces a failed compaction as its own notice and again as the report line, in either order", () => {
		const announced = { type: "notice", level: "warning", message: "snapcompact needs a vision-capable model", source: "compaction" } as const;
		const report = { type: "command_output", text: "Compaction failed: snapcompact cannot run locally" } as const;
		const expected = [["notice", { type: "notice", level: "warning", message: "snapcompact cannot run locally", source: "Compaction failed" }]];
		let model = reduceChatFrame(reduceChatFrame(live(), announced, { now: 1 }), report, { now: 2 });
		assert.deepEqual(model.ephemeral.map(item => [item.kind, item.payload]), expected);
		model = reduceChatFrame(reduceChatFrame(live(), report, { now: 1 }), announced, { now: 2 });
		assert.deepEqual(model.ephemeral.map(item => [item.kind, item.payload]), expected);
		model = reduceChatFrame(live(), announced, { now: 3 });
		assert.deepEqual(model.ephemeral.map(item => item.kind), ["notice"], "a compaction notice without a report stays");
	});

	it("keeps SGR styling of a handled command's output whole and removes every other sequence, never just the ESC byte", () => {
		const styled = "\u001b[38;2;0;180;255m░░░\u001b[39m] 1%\u001b[2K\u001b]0;title\u0007 \u001b[1;31mdone\u001b[0m";
		const model = reduceChatFrame(live(), { type: "command_output", text: styled });
		assert.deepEqual(model.ephemeral.at(-1)?.payload, { text: "\u001b[38;2;0;180;255m░░░\u001b[39m] 1% \u001b[1;31mdone\u001b[0m" });
		const clamped = reduceChatFrame(live(), { type: "command_output", text: `${"\u001b[31mx\u001b[0m".repeat(MAX_COMMAND_OUTPUT_TEXT)}` });
		const payload = clamped.ephemeral.at(-1)?.payload;
		assert.ok(typeof payload === "object" && payload !== null && "text" in payload && typeof payload.text === "string");
		const text = payload.text;
		assert.ok(text.length <= MAX_COMMAND_OUTPUT_TEXT);
		assert.match(text, /…$/);
		assert.doesNotMatch(text.slice(0, -1), /\u001b(?!\[(?:31|0)m)|\u001b$/);
	});

	it("strips terminal sequences from plain text surfaces instead of leaving their fragments", () => {
		let model = reduceChatFrame(live(), { type: "ui_status", key: "a", text: "\u001b[31mred\u001b[0m status" });
		assert.equal(model.statusLine, "red status");
		model = reduceChatFrame(model, { type: "ui_notify", level: "warning", message: "\u001b]8;;https://x.test\u001b\\link\u001b]8;;\u001b\\ ok" });
		assert.equal(model.extensionNotice?.message, "link ok");
		model = reduceChatFrame(model, { type: "ui_widget", key: "w", lines: ["\u001b[32mgreen\u001b[0m", "\u001b[2J"] });
		assert.deepEqual(model.widgets.get("w")?.lines, ["\u001b[32mgreen\u001b[0m", ""]);
		model = reduceChatFrame(model, { type: "ui_widget", key: "w", lines: ["\u001b[0m", "\u001b[2K "] });
		assert.equal(model.widgets.has("w"), false);
	});

	it("keeps one bounded status line, and widgets as separate multi-line blocks at their placement", () => {
		let model = reduceChatFrame(live(), { type: "ui_status", key: "a", text: "one" });
		model = reduceChatFrame(model, { type: "ui_widget", key: "w", lines: ["two", "lines"] });
		model = reduceChatFrame(model, { type: "ui_widget", key: "below", lines: ["under"], placement: "belowEditor" });
		assert.equal(model.statusLine, "one", "a widget is not folded into the status line");
		assert.deepEqual([...model.widgets], [["w", { lines: ["two", "lines"], placement: "aboveEditor" }], ["below", { lines: ["under"], placement: "belowEditor" }]]);
		model = reduceChatFrame(model, { type: "ui_status", key: "a", text: null });
		assert.equal(model.statusLine, null);
		model = reduceChatFrame(model, { type: "ui_widget", key: "w", lines: null });
		model = reduceChatFrame(model, { type: "ui_widget", key: "below", lines: ["", " "] });
		assert.equal(model.widgets.size, 0, "a null or blank widget is removed");
		for (let index = 0; index < 40; index += 1) model = reduceChatFrame(model, { type: "ui_status", key: `k${index}`, text: "x".repeat(500) });
		assert.ok((model.statusLine ?? "").length <= 200);
		assert.ok(model.statusEntries.size <= 16);
	});

	it("shows each extension notice once, a repeat with a new id", () => {
		let model = reduceChatFrame(live(), { type: "ui_notify", level: "warning", message: "Index is stale" });
		const first = model.extensionNotice;
		assert.deepEqual({ level: first?.level, message: first?.message }, { level: "warning", message: "Index is stale" });
		model = reduceChatFrame(model, { type: "ui_notify", level: "warning", message: "Index is stale" });
		assert.notEqual(model.extensionNotice?.id, first?.id);
	});

	it("re-issues composer text with a new seq so the same text can repeat", () => {
		let model = reduceChatFrame(live(), { type: "ui_editor_text", text: "x" });
		const first = model.pendingEditorText?.seq;
		model = reduceChatFrame(model, { type: "ui_editor_text", text: "x" });
		assert.equal(model.pendingEditorText?.seq, (first ?? 0) + 1);
	});


	it("updates the title from session_info_update", () => {
		const model = reduceChatFrame(live(), { type: "session_info_update", title: "Renamed" });
		assert.equal(model.header?.title, "Renamed");
	});
});

describe("projections", () => {
	it("projects the todo list from a pending tool result and falls back to the state's seed", () => {
		const phases = [{ name: "P", tasks: [{ content: "do it", status: "in_progress" }] }];
		let model = end(live(), "msg-1", toolResultMessage("c", 50, "todo", { op: "set", phases }));
		assert.deepEqual(model.todo?.phases, phases);
		const seeded = live({ todoSeed: phases });
		assert.deepEqual(seeded.todo?.phases, phases);
		assert.equal(live({ todoSeed: "garbage" }).todo, null);
	});

	it("mounts a window over durable and pending rows and prepends older rows without duplicates", () => {
		const rows: ChatEntry[] = [];
		for (let index = 0; index < 6; index += 1) rows.push(messageEntry(`u${index}`, index === 0 ? null : `u${index - 1}`, userMessage(`q${index}`, 100 + index)));
		let model = live({ entries: rows.slice(3), olderCount: 3, leafId: "u5" });
		model = end(model, "msg-1", assistantMessage("live", 900));
		const window = windowOf(model, 2, null);
		assert.deepEqual(window.rows.map(row => row.id), ["u5", "live:msg-1"]);
		assert.equal(window.olderRows, 2);
		model = applyChatOlder(model, rows.slice(0, 4), 0);
		assert.deepEqual(ids(model), ["u0", "u1", "u2", "u3", "u4", "u5", "live:msg-1"]);
		assert.equal(model.olderCount, 0);
	});

	it("rewrites the durable rows wholesale and consumes the pending rows they now cover", () => {
		let model = end(live(), "msg-1", userMessage("hi", 100));
		model = end(model, "msg-2", assistantMessage("yo", 200));
		const rows = [messageEntry("d1", null, userMessage("hi", 100)), messageEntry("d0", null, userMessage("other", 1))];
		model = applyChatRewrite(model, rows, 0, "d1");
		assert.deepEqual(ids(model), ["d1", "d0", "live:msg-2"]);
		assert.equal(model.leafId, "d1");
	});

	it("keeps a maintenance row anchored to the streaming message across the rewrite its own end triggers", () => {
		const user = messageEntry("u1", null, userMessage("hi", 100));
		let model = live({ entries: [user], leafId: "u1" });
		model = reduceChatFrame(model, { type: "agent_start" }, { now: 1 });
		model = reduceChatFrame(model, { type: "message_start", messageId: "msg-9", message: assistantMessage("", 200) }, { now: 2 });
		// OMP's auto-shake fallback reports its result while the next reply is already streaming.
		model = reduceChatFrame(model, { type: "auto_compaction_end", action: "shake", aborted: false, willRetry: false, errorMessage: "Auto-shake reclaimed ~5000 tokens but context is still above the threshold." }, { now: 3 });
		assert.deepEqual(model.ephemeral.map(item => [item.kind, item.anchorId]), [["maintenance", "live:msg-9"]]);
		// The host re-reads the file on every `auto_compaction_end`; the stream is not in it yet.
		model = applyChatRewrite(model, [user], 0, "u1");
		assert.deepEqual(model.ephemeral.map(item => [item.kind, item.anchorId]), [["maintenance", "live:msg-9"]], "the row stays under its message");
		model = end(model, "msg-9", assistantMessage("done", 200));
		assert.deepEqual(windowOf(model, 10, null).rows.map(row => row.id), ["u1", "live:msg-9", "event:2"]);
	});

	it("keeps a command result row when the re-read lacks the entry it was anchored to", () => {
		const user = messageEntry("u1", null, userMessage("hi", 100));
		const reply = messageEntry("a1", "u1", assistantMessage("done", 200));
		let model = live({ entries: [user, reply], leafId: "a1" });
		// An idle /shake: OMP answers with command output and no new entry; the host then re-reads the session file.
		model = reduceChatFrame(model, { type: "auto_compaction_start", action: "shake", reason: "manual" }, { now: 3 });
		model = reduceChatFrame(model, { type: "command_output", text: "Shook 12 tool results (~7941 tokens freed)." }, { now: 4 });
		model = reduceChatFrame(model, { type: "auto_compaction_end", action: "shake", aborted: false, willRetry: false }, { now: 5 });
		assert.deepEqual(model.ephemeral.map(item => [item.kind, item.anchorId]), [["command_output", "a1"]], "a completed pass leaves no row of its own");
		// The file trails the process: the reply is not on disk yet, so the re-read holds only its parent.
		model = applyChatRewrite(model, [user], 0, "u1");
		assert.deepEqual(model.ephemeral.map(item => [item.kind, item.anchorId]), [["command_output", "u1"]], "the row moves to the nearest surviving ancestor");
		model = applyChatRewrite(model, [user, reply], 0, "a1");
		assert.equal(windowOf(model, 10, null).rows.some(row => row.id === "event:1"), true, "the result is still on screen");
	});

	it("keeps a compaction below the live turn it follows when the re-read lacks the entry that turn was anchored to", () => {
		const at = "2026-10-19T09:45:00.000Z";
		// OMP's `get_entries` returns every entry, so a delta holds model usage and title changes as unknown rows; the file reader returns chat rows only.
		const unknown = (id: string, parentId: string | null, nativeType: string): ChatEntry => ({ type: "unknown", id, parentId, timestamp: at, nativeType, data: {} });
		const u1 = messageEntry("u1", null, userMessage("first question", 100));
		const a1 = messageEntry("a1", "u1", assistantMessage("first answer", 200));
		const usage = unknown("mu1", "a1", "model_usage");
		let model = applyChatRewrite(live(), [u1, a1], 0, "a1");
		model = applyChatEntries(model, [usage], "mu1");
		// The next prompt and its reply end live; each anchors to the last row of the transcript, the usage entry for the prompt.
		model = end(model, "msg-1", userMessage("second question", 300));
		model = end(model, "msg-2", assistantMessage("second answer", 400));
		const u2 = messageEntry("u2", "mu1", userMessage("second question", 300));
		const a2 = messageEntry("a2", "u2", assistantMessage("second answer", 400));
		model = applyChatEntries(model, [u2, a2, unknown("t2", "a2", "title_change")], "t2");
		assert.equal(model.durablePositions.get("u2")?.anchorId, "mu1");
		// A typed `/compact` reports and the host re-reads the file: the compaction entry follows the reply, and mu1 is not among the rows.
		const compaction: ChatEntry = { type: "compaction", id: "c1", parentId: "t2", timestamp: at, summary: "Summary of the first two turns", firstKeptEntryId: "u1", tokensBefore: 366_427, tokensAfter: 62_160 };
		model = applyChatRewrite(model, [u1, a1, u2, a2, compaction], 0, "c1");
		assert.equal(model.durablePositions.get("u2")?.anchorId, "a1", "the prompt moved to the nearest row the re-read still holds");
		assert.deepEqual(windowOf(model, 10, null).rows.map(row => row.id), ["u1", "a1", "u2", "a2", "c1"]);
	});

	it("keeps a clear's boundary and marker below the whole turn a snapshot positioned, when the model usage between them is not held", () => {
		const at = "2026-10-30T14:00:50.000Z";
		const u1 = messageEntry("u1", null, userMessage("question", 100));
		const a1 = messageEntry("a1", "u1", assistantMessage("answer", 200));
		// The host's snapshot: the turn's rows hold the positions they had live, the first one anchored to a row the host no longer holds.
		let model = live({ entries: [u1, a1], leafId: "a1", durablePositions: [{ entryId: "u1", anchorId: "notice-gone", seq: 1 }, { entryId: "a1", anchorId: "u1", seq: 2 }] });
		// The clear's rows follow model usage OMP wrote after the answer; the host's file reader never returns it.
		const boundary: ChatEntry = { type: "reset_boundary", id: "b1", parentId: "usage-not-held", timestamp: at };
		const marker = { type: "custom", id: "m1", parentId: "b1", timestamp: at, customType: CLEAR_MARKER_TYPE, data: { v: 1, requestId: "a".repeat(32), boundaryId: "b1" } } as ChatEntry;
		model = applyChatEntries(model, [boundary, marker], "m1");
		const shown = positionTranscript(model.entries, model.durableCount, model.pending, model.ephemeral, null, model.durablePositions);
		assert.deepEqual(shown.map(row => row.id), ["u1", "a1", "b1", "m1"]);
		const split = splitClearedHistory(shown, 5)!;
		assert.deepEqual([split.messages, split.atLeast, split.after.map(row => row.id)], [2, true, ["b1", "m1"]], "the divider counts the turn it hides and shows nothing of it");
	});
});

describe("IRC and custom rows reconcile without a false 'not yet saved'", () => {
	const custom = (customType: string, timestamp: number, content: string, details: unknown): ChatMessage =>
		({ role: "custom", customType, content, display: true, details, attribution: "agent", timestamp }) as ChatMessage;
	const incoming = (timestamp: number, id: string, body = "hello"): ChatMessage => custom("irc:incoming", timestamp, `<irc>${body}</irc>`, { id, from: "Scout", message: body });
	/** A saved custom_message: the entry carries its own persist timestamp, the message's own is epoch-ms of `at`. */
	const saved = (id: string, parentId: string | null, message: ChatMessage, at = message.timestamp): ChatEntry => {
		const { role: _role, timestamp: _timestamp, ...fields } = message as ChatMessage & { role: "custom"; timestamp: number };
		return { type: "custom_message", id, parentId, timestamp: new Date(at).toISOString(), ...fields } as ChatEntry;
	};
	const observe = (model: ChatModel, message: ChatMessage): ChatModel => reduceChatFrame(model, { type: "irc_message", message } as never, { now: 1 });
	const flagged = (model: ChatModel): string[] => [...model.pending.keys()].filter(id => isUnsavedRow(model, id));

	it("folds the irc_message observation and the agent's own message_end into one pending row that its entry replaces", () => {
		const message = incoming(5_000, "irc-1");
		let model = observe(live(), message);
		model = end(model, "msg-7", message);
		assert.equal(model.pending.size, 1, "one record is one row, not an observation plus a message");
		assert.equal(model.entries.length, 1);
		model = applyChatEntries(model, [saved("d1", null, message)], "d1");
		assert.deepEqual(ids(model), ["d1"]);
		assert.equal(model.pending.size, 0);
		assert.deepEqual(flagged(markPendingUnsaved(model)), []);
	});

	it("is the same row whichever of the observation and the message_end arrives first, and under replay", () => {
		const message = incoming(5_000, "irc-1");
		let model = end(live(), "msg-7", message);
		model = observe(model, message);
		model = end(model, "msg-7", message);
		model = observe(model, message);
		assert.equal(model.pending.size, 1);
		assert.equal(model.entries.length, 1);
		model = applyChatEntries(model, [saved("d1", null, message)], "d1");
		model = observe(end(model, "msg-7", message), message);
		assert.deepEqual(ids(model), ["d1"], "once saved, a replayed observation or message_end adds nothing");
	});

	it("matches an entry OMP stamped at append time (plan-mode IRC and sendCustomMessage) by content, keeping the row's place", () => {
		const before = userMessage("question", 4_000);
		const message = incoming(5_000, "irc-2");
		const async = custom("async-result", 5_100, "job done", { jobs: [{ jobId: "j1", type: "task" }] });
		let model = applyChatEntries(live(), [messageEntry("u1", null, before)], "u1");
		model = observe(model, message);
		model = end(model, "msg-9", async);
		model = applyChatEntries(model, [saved("d-irc", "u1", message, 5_037), saved("d-async", "d-irc", async, 5_212)], "d-async");
		assert.deepEqual(ids(model), ["u1", "d-irc", "d-async"]);
		assert.equal(model.pending.size, 0);
		assert.equal(model.durablePositions.get("d-irc")?.anchorId, "u1", "the saved row keeps the position the live row held");
	});

	it("still flags a record whose entry never arrives, and never matches different content or a distant entry", () => {
		const message = incoming(5_000, "irc-3");
		let model = observe(live(), message);
		const other = incoming(5_010, "irc-other", "different body");
		const distant = saved("d-far", null, message, 5_000 + 120_000);
		model = applyChatEntries(model, [saved("d-other", null, other), distant], "d-far");
		assert.deepEqual([...model.pending.keys()], ["live:irc:irc:incoming:5000"], "neither a different message nor a distant entry consumes it");
		model = markPendingUnsaved(model);
		assert.deepEqual(flagged(model), ["live:irc:irc:incoming:5000"], "a record that truly never persisted keeps the real flag");
		const plain = markPendingUnsaved(end(live(), "msg-1", userMessage("lost", 7)));
		assert.deepEqual(flagged(plain), ["live:msg-1"]);
	});

	it("prefers the exact timestamp over a same-content neighbour, and a wholesale rewrite matches an append-stamped entry too", () => {
		const first = incoming(5_000, "dup", "same");
		const second = custom("irc:incoming", 5_800, "<irc>same</irc>", { id: "dup", from: "Scout", message: "same" });
		let model = end(end(live(), "a", first), "b", second);
		model = applyChatEntries(model, [saved("d2", null, second)], "d2");
		assert.deepEqual([...model.pending.keys()], ["live:a"], "the exact-timestamp row is the one consumed");

		const message = incoming(9_000, "irc-rw", "rewritten");
		const rewritten = applyChatRewrite(observe(live(), message), [saved("rw", null, message, 9_041)], 0, "rw");
		assert.deepEqual(ids(rewritten), ["rw"]);
		assert.equal(rewritten.pending.size, 0);
	});

	it("keeps display-only relay and work-pool cards as ephemeral rows that are never pending and never flagged", () => {
		const relay = custom("irc:relay", 6_000, "[IRC `A` → `B`]\n\nbody", { from: "A", to: "B", body: "body" });
		const pool = custom("irc:workpool", 6_001, "[pool p → W]", { pool: "p", from: "pool:p", to: "W", body: "x", mode: "queued" });
		let model = observe(observe(live(), relay), pool);
		model = observe(model, relay);
		assert.equal(model.pending.size, 0);
		assert.equal(model.ephemeral.length, 2, "a replayed observation does not duplicate the card");
		assert.deepEqual(flagged(markPendingUnsaved(model)), []);
		const shown = positionTranscript(model.entries, model.durableCount, model.pending, model.ephemeral).map(entry => entry.type === "message" ? entry.message : null);
		assert.deepEqual(shown.map(message => message?.role === "custom" ? message.customType : null), ["irc:relay", "irc:workpool"]);
		assert.equal(observe(live(), { ...relay, display: false } as ChatMessage).ephemeral.length, 0, "hidden observations stay hidden");
	});
});
