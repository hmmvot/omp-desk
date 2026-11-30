/**
 * The guest dispatcher through its interface with fake dependencies: which owner each `omp:*` page message
 * reaches, what the bounded handoffs (composer draft, page selection) ask of a page and what a silent or foreign
 * answer leaves behind, how a chat command's outcome is reported to the page, and how a tab without a live
 * conversation is presented.
 *
 * Everything of the window (tab records, conversation runtime, editor and bridge lifecycle, terminal, control
 * exchanges, notices) is a fake that records what it was asked; `vscode` is the stand-in of
 * `vscode-test-stub.ts`, so this file must run under `node --test`. The timeouts of the handoffs run on mocked
 * timers.
 */
import assert from "node:assert/strict";
import module from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import type { ChatPage } from "../host/chat-runtime.ts";
import type { SessionIndex } from "../host/session-index.ts";
import type { LoggedLine } from "../shared/logger.ts";
import { composeFileBlocks, fileMarker, reduceFileBlocks } from "../shared/file-blocks.ts";
import { recordingLogger } from "../shared/logger.ts";
import type { CarriedDraft, GuestDispatcher, GuestDispatcherDeps, GuestTab } from "./guest-dispatcher.ts";
import { registerRecentSessions } from "./recent-sessions.ts";
import { parseGuestHostMessage } from "../protocol/messages.ts";
import type { GuestAttachedFilesMessage, GuestFilesReadMessage } from "../protocol/messages.ts";

/** What the page was sent as an answer to an attach: parsed by the real boundary parser, so a malformed answer fails here too. */
function attachedAnswer(message: unknown): GuestAttachedFilesMessage {
	const parsed = parseGuestHostMessage(message);
	assert.ok(parsed?.type === "omp:attached-files", `not an attach answer: ${JSON.stringify(message)}`);
	return parsed;
}

/** The same for the answer to a read at send. */
function readAnswer(message: unknown): GuestFilesReadMessage {
	const parsed = parseGuestHostMessage(message);
	assert.ok(parsed?.type === "omp:files-read", `not a read answer: ${JSON.stringify(message)}`);
	return parsed;
}

/** The reference of the first document an answer carries. */
function firstRef(answer: GuestAttachedFilesMessage): string {
	const item = answer.items.find(candidate => candidate.kind === "document");
	assert.ok(item?.kind === "document");
	return item.ref;
}

// The module and the host modules it imports load the `vscode` specifier; map it before the first import.
if (typeof module.registerHooks === "function") {
	const stubUrl = new URL("./vscode-test-stub.ts", import.meta.url).href;
	const EXTENSIONLESS = /^\.(?!.*\.[cm]?[jt]sx?$)/;
	module.registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier === "vscode") return { url: stubUrl, shortCircuit: true };
			if (EXTENSIONLESS.test(specifier) && (context.parentURL ?? "").includes("/src/")) {
				for (const candidate of [`${specifier}.ts`, `${specifier}.tsx`]) {
					try {
						return nextResolve(candidate, context);
					} catch {
						// Try the next extension.
					}
				}
			}
			return nextResolve(specifier, context);
		},
	});
}

const stub = await import("./vscode-test-stub.ts");
const { registerGuestDispatcher, CHAT_COMMAND_TYPES } = await import("./guest-dispatcher.ts");
const { GUEST_PROTOCOL_VERSION } = await import("../protocol/messages.ts");
const { DETAIL_VIEW_TYPE, LEGACY_DETAIL_VIEW_TYPE } = await import("../host/detail-tabs.ts");
const { TAB_INPUT_VIEW_TYPE_PREFIX } = await import("../host/bridge-identity.ts");

const SLOT = "slot-1";
const OTHER_SLOT = "slot-2";
const TAB = "tab:11111111-2222-4333-8444-555555555555";
const HEX = (digit: string): string => digit.repeat(32);
const REQUEST = HEX("a");
const SCOPE = "11111111-2222-4333-8444-555555555555";

/** An editor record the cases may change after the dispatcher has seen it (a document replaced, a panel disposed). */
type FakeTab = { -readonly [K in keyof GuestTab]: GuestTab[K] } & { hosted: { readonly cwd: string } | null };

interface PostedMessage {
	type: string;
	requestId?: number;
	[key: string]: unknown;
}
type OnPost = (message: PostedMessage) => Promise<void> | void;

/** One editor of a fake window: its record, its panel and what the panel was sent. */
interface FakeEditor {
	tab: FakeTab;
	panel: never;
	posted: PostedMessage[];
	/** Whether the panel accepts what it is sent (a disposed panel does not). */
	state: { accept: boolean };
}

/** A panel whose `postMessage` records and may answer, like a page that is listening. */
function fakePanel(onPost?: OnPost): Pick<FakeEditor, "panel" | "posted" | "state"> {
	const posted: PostedMessage[] = [];
	const state = { accept: true };
	const panel = {
		webview: {
			postMessage: async (message: PostedMessage) => {
				posted.push(message);
				await onPost?.(message);
				return state.accept;
			},
		},
	};
	return { panel: panel as never, posted, state };
}

const guestDocument = (): { kind: string } => ({ kind: "guest" });

function tabRecord(slotId: string, panel: unknown, overrides: Partial<FakeTab> = {}): FakeTab {
	return { slotId, tabId: TAB, mode: "chat", panel: panel as never, document: guestDocument(), heldReadyReport: null, hosted: null, bridge: null, ...overrides };
}

const indexOf = (entries: Record<string, { cwd: string; sessionFile: string | null; title: string | null }>): SessionIndex =>
	({ get: (tabId: string) => entries[tabId] ?? null }) as never;

/** What one fake window did when the dispatcher called into it, and the records the cases set. */
function world(overrides: Partial<GuestDispatcherDeps<FakeTab>> = {}) {
	const state = {
		tabs: new Map<string, FakeTab>(),
		draftRestores: new Map<string, CarriedDraft<FakeTab>>(),
		popups: new Set<string>(),
		context: { id: "context" } as never,
		active: null as (FakeTab & { tabId: string; panel: never }) | null,
		kind: null as "live" | "view-only" | "legacy" | null,
		epoch: { nonce: "n", counter: 4 } as unknown,
		outcome: "accepted" as string,
		handleMessageThrows: false,
		files: ["a.ts", "b/c.ts"],
		sessionFile: "C:\\sessions\\a.jsonl" as string | null,
		artifactOutcome: { opened: true } as { opened: true } | { opened: false; reason: string },
		route: null as { routeGeneration: string | null } | null,
		recentRows: [] as { tabId: string; headline: string; entry: { kind: string; cwd: string }; conversation: { lastAt: string | null } | null }[],
		picked: [] as string[],
		pickFails: false,
		pickCalls: [] as (string | null)[],
		dirty: new Set<string>(),
	};
	const calls: string[] = [];
	const lines: LoggedLine[] = [];
	const infos: string[] = [];
	const warnings: string[] = [];
	const errors: string[] = [];
	const chatMessages: { tabId: string; message: { type: string }; page: ChatPage }[] = [];
	const remembered: string[] = [];
	const viewOnly: { tabId: string; input: Record<string, unknown> }[] = [];
	const routesAttached: unknown[][] = [];
	const detailOpens: { conversation: string; target: unknown }[] = [];
	const mermaidOpens: string[] = [];
	const artifactOpens: { sessionFile: string; artifactId: string }[] = [];
	const chatActions: unknown[][] = [];
	const terminalMessages: { slot: string; type: string }[] = [];
	const terminalCopies: { tab: FakeTab; reply: Parameters<GuestDispatcherDeps<FakeTab>["acceptTerminalCopy"]>[1] }[] = [];
	const modeSwitches: unknown[][] = [];
	const controlRequests: unknown[][] = [];
	const pinned: unknown[][] = [];
	const acknowledged: { kind: string; tabId: string; panel: unknown }[] = [];
	const clicks: string[] = [];
	const recents = registerRecentSessions({
		listed: () => state.recentRows,
		itemFor: async tabId => state.recentRows.find(candidate => candidate.tabId === tabId),
		click: async (_index, picked) => { clicks.push(picked.tabId); },
		info: message => { infos.push(message); },
	});
	const deps: GuestDispatcherDeps<FakeTab> = {
		context: () => state.context,
		tabs: () => state.tabs,
		tab: key => key === null ? undefined : state.tabs.get(key) ?? [...state.tabs.values()].find(candidate => candidate.tabId === key),
		activePanelTab: () => state.active,
		draftRestores: () => state.draftRestores,
		composerPopupTabs: () => state.popups,
		conversations: () => ({
			command: async (tabId: string, message: { type: string }, page: ChatPage) => {
				chatMessages.push({ tabId, message, page });
				if (state.handleMessageThrows) throw new Error("channel failed");
				return state.outcome;
			},
			stateOf: () => ({ epoch: state.epoch }),
			kindOf: () => state.kind,
			showViewOnly: async (tabId: string, input: Record<string, unknown>) => { viewOnly.push({ tabId, input }); state.kind = "view-only"; },
		}) as never,
		detailTabs: () => ({ open: (conversation, target) => { detailOpens.push({ conversation, target }); return "created"; } }),
		mermaidPreviews: () => ({ open: source => { mermaidOpens.push(source); return "created"; } }),
		artifactDocuments: () => ({
			open: async (sessionFile, artifactId) => {
				artifactOpens.push({ sessionFile, artifactId });
				return state.artifactOutcome;
			},
		}),
		sessionFileOf: () => state.sessionFile,
		panelChatPage: (tab, panel) => ({ id: `page-of-${tab.slotId}`, post: () => "sent", panel }) as never,
		attachChatRoute: (slot, force) => { calls.push(`attachChatRoute:${slot}:${force}`); },
		attachChatRoutes: (tabId, force) => { routesAttached.push([tabId, force]); },
		rememberPrompt: text => { remembered.push(text); },
		runChatAction: async (...args) => { chatActions.push(args); },
		hostedCwd: tabId => [...state.tabs.values()].find(candidate => candidate.tabId === tabId)?.hosted?.cwd ?? null,
		searchSymbol: async (query, tabId) => { calls.push(`searchSymbol:${tabId}:${query}`); },
		completeFiles: async (cwd, query) => { calls.push(`completeFiles:${cwd}:${String(query)}`); return state.files; },
		pickFiles: async defaultFolder => {
			state.pickCalls.push(defaultFolder);
			if (state.pickFails) throw new Error("dialog failed");
			return state.picked;
		},
		hasUnsavedChanges: fsPath => state.dirty.has(fsPath),
		pushSessionView: (_index, _tab, force) => { calls.push(`pushSessionView:${force}`); },
		noteReadyDocument: (_tab, documentId) => { calls.push(`noteReadyDocument:${documentId}`); },
		activateNativeEditor: () => { calls.push("activateNativeEditor"); },
		switchSessionMode: async (...args) => { modeSwitches.push(args); },
		refreshGuestContext: () => { calls.push("refreshGuestContext"); },
		bridgeRouteOf: () => state.route,
		pinBridgeOrigin: (...args) => { calls.push("pinBridgeOrigin"); pinned.push(args); },
		redeliverBridgeBinding: async () => { calls.push("redeliverBridgeBinding"); },
		acknowledgeBridgeRoute: (tabId, panel) => { acknowledged.push({ kind: "route", tabId, panel }); },
		acknowledgeBridgeSecret: (tabId, panel) => { acknowledged.push({ kind: "secret", tabId, panel }); },
		isTerminalPanelType: type => type.startsWith("omp:terminal-") && type !== "omp:terminal-copy-reply",
		handleTerminalMessage: async (slot, parsed) => { terminalMessages.push({ slot, type: parsed.type }); },
		acceptTerminalCopy: async (tab, reply) => { terminalCopies.push({ tab, reply }); },
		recents,
		controlRequest: async (...args) => { controlRequests.push(args); },
		openKeyConflict: async command => { calls.push(`openKeyConflict:${command}`); },
		servedModels: async asked => asked.map(() => "unknown"),
		log: recordingLogger(lines),
		info: message => { infos.push(message); },
		warn: message => { warnings.push(message); },
		error: message => { errors.push(message); },
		...overrides,
	};
	const dispatcher = registerGuestDispatcher(deps);
	/** One editor of the fake window, with its panel. */
	const editor = (slot = SLOT, overrides: Partial<FakeTab> = {}, onPost?: OnPost): FakeEditor => {
		const page = fakePanel(onPost);
		const tab = tabRecord(slot, page.panel, overrides);
		state.tabs.set(slot, tab);
		return { tab, ...page };
	};
	return {
		state, dispatcher, deps, calls, get logged(): string[] { return lines.map(line => line.message); }, lines, infos, warnings, errors, chatMessages, remembered, viewOnly, routesAttached, detailOpens, mermaidOpens, artifactOpens,
		chatActions, terminalMessages, terminalCopies, modeSwitches, controlRequests, pinned, acknowledged, clicks, editor,
	};
}

const index = indexOf({ [TAB]: { cwd: "/work", sessionFile: "/work/s.jsonl", title: "Session" } });
const nextTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
	stub.commands.calls.length = 0;
	stub.commands.handler = null;
});
afterEach(() => { mock.timers.reset(); });

describe("the gate on a page message", () => {
	it("ignores a message from a panel that no longer serves the slot, and one from a folder shell", async () => {
		const w = world();
		const live = w.editor();
		const stale = fakePanel();
		await w.dispatcher.handleMessage(index, SLOT, stale.panel, { type: "omp:focus-trace", detail: "stale" });
		await w.dispatcher.handleMessage(index, "unknown-slot", live.panel, { type: "omp:focus-trace", detail: "unknown" });
		w.editor(OTHER_SLOT, { tabId: null });
		await w.dispatcher.handleMessage(index, OTHER_SLOT, w.state.tabs.get(OTHER_SLOT)!.panel as never, { type: "omp:focus-trace", detail: "shell" });
		assert.deepEqual(w.logged, []);
	});

	it("logs a message the boundary does not recognize and dispatches nothing", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:nonsense" });
		await w.dispatcher.handleMessage(index, SLOT, live.panel, "text");
		assert.deepEqual(w.logged, [`slot ${SLOT}: ignored an unrecognized guest message`, `slot ${SLOT}: ignored an unrecognized guest message`]);
		assert.deepEqual(w.chatMessages, []);
	});

	it("ignores a terminal-vocabulary message a chat editor has no use for", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:terminal-visibility", visible: true });
		assert.deepEqual(w.terminalMessages, []);
		assert.deepEqual(w.logged, [`slot ${SLOT}: ignored a omp:terminal-visibility message from a chat editor`]);
	});
});

describe("each message reaches its owner", () => {
	it("sends chat commands to the conversation of the slot's tab with the panel's page", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:chat-abort", requestId: REQUEST });
		assert.equal(w.chatMessages.length, 1);
		assert.equal(w.chatMessages[0]!.tabId, TAB);
		assert.equal(w.chatMessages[0]!.message.type, "omp:chat-abort");
		assert.equal(w.chatMessages[0]!.page.id, `page-of-${SLOT}`);
	});

	it("sends a form picture read to the conversation with the panel's page, and takes no mutation slot of its own", async () => {
		const w = world();
		const live = w.editor();
		const read = { type: "omp:chat-form-image-read", requestId: REQUEST, formId: "form-1", src: "pics/a.png" };
		await w.dispatcher.handleMessage(index, SLOT, live.panel, read);
		assert.deepEqual(w.chatMessages.map(call => [call.tabId, call.message, call.page.id]), [[TAB, read, `page-of-${SLOT}`]]);
		assert.equal(CHAT_COMMAND_TYPES.has("omp:chat-form-image-read"), true);
		assert.deepEqual(w.logged, [], "an answered read leaves nothing in the log");
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { ...read, src: "x".repeat(4097) });
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:chat-form-image-read", requestId: "not-an-id", formId: "form-1", src: "a.png" });
		assert.equal(w.chatMessages.length, 1, "a read the boundary refuses never reaches the conversation");
	});

	it("sends a terminal link of a chat editor to the terminal and the terminal vocabulary of a terminal editor", async () => {
		const w = world();
		const chat = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, chat.panel, { type: "omp:terminal-link-validate", requestId: 1, target: "./a.ts" });
		assert.deepEqual(w.terminalMessages, [{ slot: SLOT, type: "omp:terminal-link-validate" }]);
		const terminal = w.editor(OTHER_SLOT, { mode: "terminal" });
		await w.dispatcher.handleMessage(index, OTHER_SLOT, terminal.panel, { type: "omp:terminal-visibility", visible: false });
		assert.deepEqual(w.terminalMessages.at(-1), { slot: OTHER_SLOT, type: "omp:terminal-visibility" });
	});

	it("hands a terminal copy reply to the terminal with the sending editor's record", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:terminal-copy-reply", requestId: HEX("b"), generation: null, text: "copied" });
		assert.equal(w.terminalCopies.length, 1);
		assert.equal(w.terminalCopies[0]!.tab, live.tab, "the reply is answered against the record of the editor that sent it");
		assert.equal(w.terminalCopies[0]!.reply.text, "copied");
	});

	it("asks for a session mode switch only once the extension has a context", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:session-mode", mode: "terminal" });
		assert.equal(w.modeSwitches.length, 1);
		assert.deepEqual([w.modeSwitches[0]![0], w.modeSwitches[0]![1], w.modeSwitches[0]![2], w.modeSwitches[0]![3]], [w.state.context, index, live.tab, "terminal"]);
		w.state.context = undefined as never;
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:session-mode", mode: "chat" });
		assert.equal(w.modeSwitches.length, 1);
	});

	it("runs a named chat action through the context, and the control request over the panel", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:chat-command", command: "compact" });
		assert.deepEqual(w.chatActions[0], [w.state.context, index, TAB, "compact"]);
		const request = { type: "omp:control-request", scope: SCOPE, requestId: 1, action: "snapshot" };
		await w.dispatcher.handleMessage(index, SLOT, live.panel, request);
		assert.equal(w.controlRequests.length, 1);
		assert.deepEqual([w.controlRequests[0]![0], w.controlRequests[0]![1], w.controlRequests[0]![3]], [index, TAB, live.panel]);
		assert.equal((w.controlRequests[0]![2] as { requestId: number }).requestId, 1);
		w.state.context = undefined as never;
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:chat-command", command: "shake" });
		assert.equal(w.chatActions.length, 1);
	});

	it("hands a bridge acknowledgement to the bridge only from the panel that serves the slot", async () => {
		const w = world();
		const live = w.editor();
		const stale = fakePanel();
		const route = { type: "omp:route-ack", hostGeneration: HEX("1"), documentId: HEX("2"), routeGeneration: HEX("3") };
		const secret = { type: "omp:bridge-ack", hostGeneration: HEX("1"), documentId: HEX("2"), bindingHash: "4".repeat(64) };
		await w.dispatcher.handleMessage(index, SLOT, stale.panel, route);
		await w.dispatcher.handleMessage(index, SLOT, stale.panel, secret);
		assert.deepEqual(w.acknowledged, [], "a panel the slot no longer shows cannot acknowledge for it");
		await w.dispatcher.handleMessage(index, SLOT, live.panel, route);
		await w.dispatcher.handleMessage(index, SLOT, live.panel, secret);
		assert.deepEqual(w.acknowledged, [{ kind: "route", tabId: TAB, panel: live.panel }, { kind: "secret", tabId: TAB, panel: live.panel }]);
	});

	it("traces focus into the log and keeps the popup flag of the tab in step with the page", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:focus-trace", detail: "composer" });
		assert.deepEqual(w.logged, [`tab ${TAB}: focus: composer`]);
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:composer-popup", open: true });
		assert.deepEqual([...w.state.popups], [TAB]);
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:composer-popup", open: false });
		assert.deepEqual([...w.state.popups], []);
		assert.deepEqual(w.calls, ["refreshGuestContext", "refreshGuestContext"]);
	});

	it("opens a detail tab for a chat editor and for none that cannot show it", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:open-detail", kind: "agent", agentId: "worker" });
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:open-detail", kind: "todo" });
		assert.deepEqual(w.detailOpens, [
			{ conversation: TAB, target: { kind: "agent", agentId: "worker" } },
			{ conversation: TAB, target: { kind: "todo" } },
		]);
		assert.deepEqual(w.logged, [`tab ${TAB}: detail tab agent was created`, `tab ${TAB}: detail tab todo was created`]);
		w.state.kind = "legacy";
		w.dispatcher.openDetailTab(TAB, "chat", { type: "omp:open-detail", kind: "agents" });
		w.state.kind = "live";
		w.dispatcher.openDetailTab(TAB, "terminal", { type: "omp:open-detail", kind: "agents" });
		assert.equal(w.detailOpens.length, 2);
	});

	it("opens a diagram tab for the source a chat page sends, and drops one the parser refuses", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:open-mermaid", source: "flowchart TD\n A-->B" });
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:open-mermaid", source: "x".repeat(50_001) });
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:open-mermaid", source: "" });
		assert.deepEqual(w.mermaidOpens, ["flowchart TD\n A-->B"]);
		assert.deepEqual(w.logged, ["diagram tab was created", "slot slot-1: ignored an unrecognized guest message", "slot slot-1: ignored an unrecognized guest message"]);
	});
});

describe("omp:open-artifact", () => {
	const request = (overrides: Record<string, unknown> = {}) => ({ type: "omp:open-artifact", artifactId: "7", epoch: { nonce: "n", counter: 4 }, ...overrides });

	it("opens the artifact of the session file the sending editor's conversation has, and names no path of the page's", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, request());
		assert.deepEqual(w.artifactOpens, [{ sessionFile: "C:\\sessions\\a.jsonl", artifactId: "7" }]);
		assert.deepEqual(w.warnings, []);
	});

	it("drops a request of another conversation epoch, one with no session file, and anything the parser refuses", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, request({ epoch: { nonce: "n", counter: 3 } }));
		await w.dispatcher.handleMessage(index, SLOT, live.panel, request({ epoch: { nonce: "other", counter: 4 } }));
		assert.deepEqual(w.artifactOpens, []);
		w.state.sessionFile = null;
		await w.dispatcher.handleMessage(index, SLOT, live.panel, request());
		assert.deepEqual(w.artifactOpens, []);
		assert.equal(w.warnings.length, 1);
		w.state.sessionFile = "C:\\sessions\\a.jsonl";
		for (const bad of [request({ artifactId: "../x" }), request({ artifactId: "" }), request({ sessionFile: "C:\\x" }), { type: "omp:open-artifact", artifactId: "7" }]) {
			await w.dispatcher.handleMessage(index, SLOT, live.panel, bad);
		}
		assert.deepEqual(w.artifactOpens, []);
	});

	it("warns with the reason when the lookup refuses, and answers a passive or detail caller through the same function", async () => {
		const w = world();
		const live = w.editor();
		w.state.artifactOutcome = { opened: false, reason: "Artifact 7 is not in this session's artifacts directory." };
		await w.dispatcher.handleMessage(index, SLOT, live.panel, request());
		assert.deepEqual(w.warnings, ["Artifact 7 is not in this session's artifacts directory."]);
		w.state.artifactOutcome = { opened: true };
		await w.dispatcher.openArtifact(TAB, request() as never);
		assert.equal(w.artifactOpens.length, 2);
	});
});

describe("file completions", () => {
	it("answers the page that asked with the paths below its session's folder", async () => {
		const w = world();
		const live = w.editor(SLOT, { hosted: { cwd: "/runtime" } });
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:complete-files", requestId: 7, query: "ab" });
		assert.deepEqual(w.calls, ["completeFiles:/runtime:ab"]);
		assert.deepEqual(live.posted, [{ type: "omp:file-completions", requestId: 7, paths: ["a.ts", "b/c.ts"] }]);
	});

	it("falls back to the row's folder, and stays silent without a folder or after the panel was replaced", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:complete-files", requestId: 1, query: "x" });
		assert.deepEqual(w.calls, ["completeFiles:/work:x"]);
		const orphan = world();
		const lone = orphan.editor();
		await orphan.dispatcher.handleMessage(indexOf({}), SLOT, lone.panel, { type: "omp:complete-files", requestId: 2, query: "x" });
		assert.deepEqual([orphan.calls, lone.posted], [[], []]);
		const tabs = new Map<string, FakeTab>();
		const replaced = world({ tabs: () => tabs, completeFiles: async () => { tabs.set(SLOT, tabRecord(SLOT, fakePanel().panel)); return ["a.ts"]; } });
		const gone = fakePanel();
		tabs.set(SLOT, tabRecord(SLOT, gone.panel, { hosted: { cwd: "/runtime" } }));
		await replaced.dispatcher.handleMessage(index, SLOT, gone.panel, { type: "omp:complete-files", requestId: 3, query: "x" });
		assert.deepEqual(gone.posted, []);
	});
});

describe("omp:attach-uris", () => {
	it("answers the asking page with the images it read, a document without its text and a sentence for what it refused, and never a replaced page", async () => {
		const folder = await mkdtemp(join(tmpdir(), "omp-desk-attach-"));
		try {
			const image = join(folder, "shot.png");
			const notes = join(folder, "notes.md");
			await writeFile(image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]));
			await writeFile(notes, "# Notes\n");
			const w = world();
			const live = w.editor();
			await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:attach-uris", requestId: 5, uris: [pathToFileURL(image).href, pathToFileURL(notes).href, "https://example.com/a.png"] });
			assert.equal(live.posted.length, 1);
			const answer = attachedAnswer(live.posted[0]);
			assert.equal(answer.requestId, 5);
			assert.deepEqual(answer.items[0], { kind: "image", name: "shot.png", mimeType: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]).toString("base64") });
			assert.deepEqual({ ...answer.items[1], ref: "x" }, { kind: "document", name: "notes.md", ref: "x", bytes: 8, chars: 8 });
			assert.deepEqual(answer.refusals, ["Dropped item: only files on this computer can be attached by dropping."]);
			const tabs = new Map<string, FakeTab>();
			const gone = fakePanel();
			tabs.set(SLOT, tabRecord(SLOT, fakePanel().panel));
			const replaced = world({ tabs: () => tabs });
			await replaced.dispatcher.handleMessage(index, SLOT, gone.panel, { type: "omp:attach-uris", requestId: 6, uris: [pathToFileURL(image).href] });
			assert.deepEqual(gone.posted, [], "a panel that is no longer the tab's own gets no answer");
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});
});

describe("omp:pick-files", () => {
	it("opens the dialog in the session's folder, answers what was chosen like a drop, and always answers an empty reply for a cancelled or failed dialog", async () => {
		const folder = await mkdtemp(join(tmpdir(), "omp-desk-pick-"));
		try {
			const notes = join(folder, "notes.md");
			await writeFile(notes, "hello");
			const w = world();
			const live = w.editor(SLOT, { hosted: { cwd: folder } });
			w.state.picked = [notes, join(folder, "missing.md")];
			await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:pick-files", requestId: 8 });
			assert.deepEqual(w.state.pickCalls, [folder]);
			const answer = attachedAnswer(live.posted[0]);
			assert.deepEqual(answer.items.map(item => [item.kind, item.name, item.kind === "document" ? item.chars : -1]), [["document", "notes.md", 5]]);
			assert.deepEqual(answer.refusals, ["missing.md: could not be read."]);

			w.state.picked = [];
			await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:pick-files", requestId: 9 });
			assert.deepEqual(live.posted[1], { type: "omp:attached-files", requestId: 9, items: [], refusals: [] }, "a cancelled dialog settles the request");

			w.state.pickFails = true;
			await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:pick-files", requestId: 10 });
			assert.deepEqual(live.posted[2], { type: "omp:attached-files", requestId: 10, items: [], refusals: [] }, "a failed dialog settles the request");
			assert.equal(w.warnings.length, 0);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});

	it("refuses a result over the guard of 1000 before reading anything, and shows no dialog to a replaced page", async () => {
		const w = world();
		const live = w.editor();
		w.state.picked = Array.from({ length: 1001 }, (_, index) => `C:\\x\\f${index}.md`);
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:pick-files", requestId: 3 });
		assert.deepEqual(live.posted, [{ type: "omp:attached-files", requestId: 3, items: [], refusals: ["At most 1000 files can be attached at once."] }]);

		const tabs = new Map<string, FakeTab>();
		const gone = fakePanel();
		tabs.set(SLOT, tabRecord(SLOT, fakePanel().panel));
		const replaced = world({ tabs: () => tabs });
		replaced.state.picked = ["C:\\x\\a.md"];
		await replaced.dispatcher.handleMessage(index, SLOT, gone.panel, { type: "omp:pick-files", requestId: 4 });
		assert.deepEqual(gone.posted, []);
		assert.deepEqual(replaced.state.pickCalls, [], "the dialog was not shown");
	});
});

describe("omp:read-files", () => {
	it("reads the files a pick attached, by reference, with the label against the session's folder and the unsaved-changes fact, only for the asking page", async () => {
		const folder = await mkdtemp(join(tmpdir(), "omp-desk-read-"));
		try {
			await mkdir(join(folder, "docs"));
			const plan = join(folder, "docs", "plan.md");
			await writeFile(plan, "# Plan\r\n");
			const w = world();
			const live = w.editor(SLOT, { hosted: { cwd: folder } });
			w.state.picked = [plan];
			await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:pick-files", requestId: 1 });
			const ref = firstRef(attachedAnswer(live.posted[0]));
			w.state.dirty.add(plan);
			await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:read-files", requestId: 2, files: [{ number: 4, ref }, { number: 5, ref: "AAAAAAAAAAAA" }], budget: 1000 });
			assert.deepEqual(live.posted[1], {
				type: "omp:files-read",
				requestId: 2,
				files: [{ number: 4, label: "docs/plan.md", content: "# Plan\n", dirty: true }],
				failures: [{ number: 5, name: "", reason: "An attached file is no longer known; attach it again." }],
			});

			const tabs = new Map<string, FakeTab>();
			const gone = fakePanel();
			tabs.set(SLOT, tabRecord(SLOT, fakePanel().panel));
			const replaced = world({ tabs: () => tabs });
			await replaced.dispatcher.handleMessage(index, SLOT, gone.panel, { type: "omp:read-files", requestId: 3, files: [{ number: 1, ref }], budget: 10 });
			assert.deepEqual(gone.posted, []);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});

	it("keeps one registry per conversation: a reference minted for one tab does not read for another", async () => {
		const folder = await mkdtemp(join(tmpdir(), "omp-desk-read2-"));
		try {
			const notes = join(folder, "n.md");
			await writeFile(notes, "x");
			const w = world();
			const first = w.editor(SLOT, { hosted: { cwd: folder } });
			w.state.picked = [notes];
			await w.dispatcher.handleMessage(index, SLOT, first.panel, { type: "omp:pick-files", requestId: 1 });
			const ref = firstRef(attachedAnswer(first.posted[0]));
			const second = w.editor(OTHER_SLOT, { tabId: "other-tab", hosted: { cwd: folder } });
			await w.dispatcher.handleMessage(index, OTHER_SLOT, second.panel, { type: "omp:read-files", requestId: 2, files: [{ number: 1, ref }], budget: 10 });
			const answer = readAnswer(second.posted[0]);
			assert.equal(answer.failures.length, 1);
			assert.deepEqual(answer.files, []);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});
});

describe("recalledPrompt", () => {
	it("hands a text with no reduced blocks over whole, and a reduced block with a path back as a file reference the page can read", async () => {
		const w = world();
		assert.deepEqual(await w.dispatcher.recalledPrompt(TAB, "plain words"), { type: "omp:recall-prompt", text: "plain words", documents: [], notes: [] });
		const folder = await mkdtemp(join(tmpdir(), "omp-desk-recall-"));
		try {
			const plan = join(folder, "plan.md");
			await writeFile(plan, "# Plan\n");
			const prose = `see ${fileMarker(1, "plan.md")} and ${fileMarker(2, "loose.txt")} and ${fileMarker(3, "gone.md")}`;
			const reduced = reduceFileBlocks(composeFileBlocks(prose, [
				{ number: 1, name: "plan.md", label: "plan.md", content: "# Plan\n" },
				{ number: 2, name: "loose.txt", label: null, content: "x" },
				{ number: 3, name: "gone.md", label: "gone.md", content: "y" },
			]), label => join(folder, label));
			const recall = await w.dispatcher.recalledPrompt(TAB, reduced);
			assert.equal(recall.text, prose);
			assert.deepEqual(recall.documents.map(document => [document.number, document.name, document.bytes, document.chars]), [[1, "plan.md", 7, 7]]);
			assert.match(recall.documents[0]!.ref, /^[A-Za-z0-9_-]{12,}$/);
			assert.equal(recall.notes.length, 2);
			assert.match(recall.notes[0]!, /^loose\.txt was not remembered/);
			assert.match(recall.notes[1]!, /gone\.md/);
			assert.notEqual(parseGuestHostMessage(recall), null, "the page's boundary parser accepts it");
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});

	it("restores a full text, a block that was not reduced, whole for the page to read itself", async () => {
		const w = world();
		const text = composeFileBlocks(`see ${fileMarker(1, "a.md")}`, [{ number: 1, name: "a.md", label: null, content: "body" }]);
		assert.deepEqual(await w.dispatcher.recalledPrompt(TAB, text), { type: "omp:recall-prompt", text, documents: [], notes: [] });
	});
});

describe("the empty chat's recent sessions", () => {
	const row = (tabId: string, lastAt: string, cwd = "/runtime") => ({
		tabId, headline: `Session ${tabId}`, entry: { kind: "session", cwd }, conversation: { lastAt },
	});

	it("answers the sending editor's own folder and opens a picked row through the Sessions click", async () => {
		const w = world();
		w.state.recentRows = [row("t1", "2026-10-13T09:00:00.000Z"), row("t2", "2026-10-13T11:00:00.000Z"), row("elsewhere", "2026-10-13T12:00:00.000Z", "/other")];
		const live = w.editor(SLOT, { hosted: { cwd: "/runtime" } });
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:recent-sessions-request", requestId: 4 });
		assert.deepEqual(live.posted, [{
			type: "omp:recent-sessions",
			requestId: 4,
			items: [{ title: "Session t2", updatedAt: Date.UTC(2026, 9, 13, 11) }, { title: "Session t1", updatedAt: Date.UTC(2026, 9, 13, 9) }],
		}]);
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:open-recent", requestId: 4, index: 1 });
		assert.deepEqual([w.clicks, w.infos], [["t1"], []]);
	});

	it("refuses a pick it never offered and stays silent for a panel that no longer serves the slot", async () => {
		const w = world();
		w.state.recentRows = [row("t1", "2026-10-13T09:00:00.000Z")];
		const live = w.editor(SLOT, { hosted: { cwd: "/runtime" } });
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:open-recent", requestId: 1, index: 0 });
		assert.deepEqual([w.clicks, w.infos], [[], ["That session is not listed in Sessions any more. Refresh and try again."]]);
		const stale = fakePanel();
		await w.dispatcher.handleMessage(index, SLOT, stale.panel, { type: "omp:recent-sessions-request", requestId: 2 });
		await w.dispatcher.handleMessage(index, SLOT, stale.panel, { type: "omp:open-recent", requestId: 2, index: 0 });
		assert.deepEqual([stale.posted, w.clicks, w.infos.length], [[], [], 1]);
	});

	it("does not answer an editor with no folder", async () => {
		const w = world();
		const lone = w.editor();
		await w.dispatcher.handleMessage(indexOf({}), SLOT, lone.panel, { type: "omp:recent-sessions-request", requestId: 1 });
		assert.deepEqual(lone.posted, []);
	});
});

describe("omp:ready", () => {
	it("sends the conversation fresh and shows saved history while nothing serves the tab", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:ready", protocolVersion: GUEST_PROTOCOL_VERSION });
		await nextTurn();
		assert.deepEqual(w.calls, ["pushSessionView:true", "noteReadyDocument:undefined", "activateNativeEditor", `attachChatRoute:${SLOT}:true`]);
		assert.deepEqual(w.viewOnly, [{ tabId: TAB, input: { file: "/work/s.jsonl", cwd: "/work", title: "Session", reason: "Restoring the session…", phase: "resyncing" } }]);
		assert.deepEqual(w.routesAttached, [[TAB, true]]);
	});

	it("shows no history for a tab with no file, a terminal editor, or a conversation that already exists", async () => {
		const noFile = world();
		const live = noFile.editor();
		await noFile.dispatcher.handleMessage(indexOf({ [TAB]: { cwd: "/work", sessionFile: null, title: null } }), SLOT, live.panel, { type: "omp:ready", protocolVersion: GUEST_PROTOCOL_VERSION });
		const terminal = world();
		const shell = terminal.editor(SLOT, { mode: "terminal" });
		await terminal.dispatcher.handleMessage(index, SLOT, shell.panel, { type: "omp:ready", protocolVersion: GUEST_PROTOCOL_VERSION });
		const served = world();
		served.state.kind = "live";
		const chat = served.editor();
		await served.dispatcher.handleMessage(index, SLOT, chat.panel, { type: "omp:ready", protocolVersion: GUEST_PROTOCOL_VERSION });
		await nextTurn();
		assert.deepEqual([noFile.viewOnly, terminal.viewOnly, served.viewOnly], [[], [], []]);
	});

	it("refuses a page of another protocol version with a reload notice and sends it nothing", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:ready", protocolVersion: GUEST_PROTOCOL_VERSION + 1 });
		assert.deepEqual(w.calls, []);
		assert.equal(w.errors.length, 1);
		assert.match(w.errors[0]!, /different versions/);
		assert.deepEqual(w.lines, [{ level: "error", message: `tab ${TAB}: guest protocol ${GUEST_PROTOCOL_VERSION + 1} != ${GUEST_PROTOCOL_VERSION}; the conversation was not sent` }]);
	});

	it("pins the origin a page reports with its ticket and drops the report held for it", async () => {
		const w = world();
		const live = w.editor(SLOT, { heldReadyReport: { held: true } });
		await w.dispatcher.handleMessage(index, SLOT, live.panel, {
			type: "omp:ready", protocolVersion: GUEST_PROTOCOL_VERSION,
			editorId: HEX("1"), documentId: HEX("2"), bootstrapId: HEX("3"), origin: "vscode-webview://abc",
		});
		assert.equal(live.tab.heldReadyReport, null);
		assert.deepEqual(w.pinned, [[TAB, live.panel, { documentId: HEX("2"), bootstrapId: HEX("3"), origin: "vscode-webview://abc" }]]);
		assert.deepEqual(w.calls.slice(0, 3), ["pinBridgeOrigin", "redeliverBridgeBinding", "pushSessionView:true"]);
		assert.equal(w.calls[3], `noteReadyDocument:${HEX("2")}`);
	});
});

describe("the draft handoff", () => {
	const held = { number: 1, name: "n.md", ref: null, label: "n.md", content: "text\n", bytes: 5, chars: 5 };
	const content = { text: "edited draft [File #1: n.md]", attachments: 1, recoverable: [{ text: "pending", attachments: 2, unconfirmed: true }], documents: [held] };

	it("captures the draft the page answers with and holds nothing back when it is complete", async () => {
		const w = world();
		const live = w.editor(SLOT, {}, async message => {
			if (message.type === "omp:draft-request") {
				await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:draft-reply", requestId: message.requestId, captured: true, ...content });
			}
		});
		const carried = await w.dispatcher.captureDraft(live.tab);
		assert.ok(carried);
		assert.deepEqual({ text: carried.reply.text, attachments: carried.reply.attachments, recoverable: carried.reply.recoverable, documents: carried.reply.documents }, content);
		assert.equal(carried.source, live.tab);
		assert.equal(carried.panel, live.panel);
		assert.equal(carried.document, live.tab.document);
		assert.equal(carried.restoredDocument, null);
		assert.deepEqual(live.posted.map(message => message.type), ["omp:draft-request"]);
	});

	it("is not captured, and the page is told to unlock, when the page says it could not capture all of it", async () => {
		const w = world();
		const live = w.editor(SLOT, {}, async message => {
			if (message.type === "omp:draft-request") {
				await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:draft-reply", requestId: message.requestId, captured: false, text: "", attachments: 0, recoverable: [], documents: [] });
			}
		});
		assert.equal(await w.dispatcher.captureDraft(live.tab), null);
		assert.deepEqual(live.posted.map(message => message.type), ["omp:draft-request", "omp:draft-release"]);
		assert.equal(live.posted[1]!.requestId, live.posted[0]!.requestId);
	});

	it("is not captured when the page cannot receive the request", async () => {
		const w = world();
		const live = w.editor();
		live.state.accept = false;
		assert.equal(await w.dispatcher.captureDraft(live.tab), null);
		assert.deepEqual(live.posted.map(message => message.type), ["omp:draft-request", "omp:draft-release"]);
	});

	it("is not captured within the bound when the page stays silent, or answers for another request or document", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const silent = world();
		const quiet = silent.editor();
		const waiting = silent.dispatcher.captureDraft(quiet.tab);
		await nextTurn();
		mock.timers.tick(1_500);
		assert.equal(await waiting, null);
		assert.deepEqual(quiet.posted.map(message => message.type), ["omp:draft-request", "omp:draft-release"]);

		const foreign = world();
		const page = foreign.editor(SLOT, {}, async message => {
			if (message.type !== "omp:draft-request") return;
			await foreign.dispatcher.handleMessage(index, SLOT, page.panel, { type: "omp:draft-reply", requestId: message.requestId! + 1, captured: true, ...content });
			page.tab.document = guestDocument();
			await foreign.dispatcher.handleMessage(index, SLOT, page.panel, { type: "omp:draft-reply", requestId: message.requestId, captured: true, ...content });
		});
		const asking = foreign.dispatcher.captureDraft(page.tab);
		await nextTurn();
		mock.timers.tick(1_500);
		assert.equal(await asking, null);
	});

	it("asks no page that shows no guest document", async () => {
		const w = world();
		const noPanel = w.editor(SLOT, { panel: null });
		const unavailable = w.editor(OTHER_SLOT, { document: { kind: "unavailable" } });
		assert.equal(await w.dispatcher.captureDraft(noPanel.tab), null);
		assert.equal(await w.dispatcher.captureDraft(unavailable.tab), null);
		assert.deepEqual(unavailable.posted, []);
	});

	it("cancels only the capture of a document that is still the one shown", async () => {
		const w = world();
		const live = w.editor();
		const carried = { reply: { requestId: 9 }, source: live.tab, panel: live.panel, document: live.tab.document, restoredDocument: null } as unknown as CarriedDraft<FakeTab>;
		w.dispatcher.releaseCarriedDraft(null);
		w.dispatcher.releaseCarriedDraft(carried);
		assert.deepEqual(live.posted, [{ type: "omp:draft-release", requestId: 9 }]);
		live.tab.document = guestDocument();
		w.dispatcher.releaseCarriedDraft(carried);
		assert.equal(live.posted.length, 1);
	});

	it("carries the draft of the panel being replaced, and says so when an image or the whole input is lost", async () => {
		const w = world();
		const live = w.editor(SLOT, {}, async message => {
			if (message.type === "omp:draft-request") {
				await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:draft-reply", requestId: message.requestId, captured: true, ...content });
			}
		});
		assert.equal(await w.dispatcher.carryDraftFrom(null), null);
		assert.equal(await w.dispatcher.carryDraftFrom(fakePanel().panel), null);
		const carried = await w.dispatcher.carryDraftFrom(live.panel);
		assert.equal(carried?.reply.text, "edited draft [File #1: n.md]");
		assert.deepEqual(w.infos, ["3 images could not be carried to the replacement document. Their text is preserved; reattach them before sending."]);
		assert.deepEqual(w.warnings, []);

		const lost = world();
		const silent = lost.editor();
		silent.state.accept = false;
		assert.equal(await lost.dispatcher.carryDraftFrom(silent.panel), null);
		assert.deepEqual(lost.warnings, ["This editor's complete unsent input could not be captured before the editor was replaced (a read or an edit was still pending, or the input is longer than 2 000 000 characters), so it was not preserved."]);

		const terminal = world();
		const shell = terminal.editor(SLOT, { mode: "terminal" });
		assert.equal(await terminal.dispatcher.carryDraftFrom(shell.panel), null);
		assert.deepEqual(shell.posted, []);
	});

	it("puts the draft back once into the document that replaced its source, and only that request's acknowledgement consumes it", async () => {
		const w = world();
		const live = w.editor();
		const source = guestDocument();
		w.state.draftRestores.set(SLOT, {
			reply: { type: "omp:draft-reply", requestId: 5, captured: true, ...content }, source: live.tab, panel: live.panel, document: source, restoredDocument: null,
		} as never);
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:ready", protocolVersion: GUEST_PROTOCOL_VERSION });
		const restores = live.posted.filter(message => message.type === "omp:draft-restore");
		assert.equal(restores.length, 1);
		assert.deepEqual({ requestId: restores[0]!.requestId, text: restores[0]!.text, attachments: restores[0]!.attachments, documents: restores[0]!.documents }, { requestId: 5, text: "edited draft [File #1: n.md]", attachments: 1, documents: [held] });
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:draft-restored", requestId: 6 });
		assert.ok(w.state.draftRestores.has(SLOT), "a foreign acknowledgement cannot consume input");
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:draft-restored", requestId: 5 });
		assert.equal(w.state.draftRestores.has(SLOT), false);
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:ready", protocolVersion: GUEST_PROTOCOL_VERSION });
		assert.equal(live.posted.filter(message => message.type === "omp:draft-restore").length, 1);
	});

	it("does not put a draft back into the document it was captured from", async () => {
		const w = world();
		const live = w.editor();
		w.state.draftRestores.set(SLOT, {
			reply: { type: "omp:draft-reply", requestId: 5, captured: true, ...content }, source: live.tab, panel: live.panel, document: live.tab.document, restoredDocument: null,
		} as never);
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:ready", protocolVersion: GUEST_PROTOCOL_VERSION });
		assert.deepEqual(live.posted, []);
	});
});

describe("the draft kept across a window reload", () => {
	const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
	const image = { number: 1, name: "shot.png", mimeType: "image/png", bytes: PNG.byteLength, data: PNG.toString("base64") };
	const saving = (saveId: number, extra: Record<string, unknown> = {}) => ({ type: "omp:draft-save", saveId, imagesKey: "", images: [], text: "", attachments: 0, recoverable: [], documents: [], ...extra });
	const ready = { type: "omp:ready", protocolVersion: GUEST_PROTOCOL_VERSION };
	let storage = "";
	beforeEach(async () => { storage = await mkdtemp(join(tmpdir(), "omp-desk-draft-dispatch-")); });
	afterEach(async () => { await rm(storage, { recursive: true, force: true }); });
	/** A window whose activation context has a storage folder, like every real one. */
	const windowWithStorage = () => world({ context: () => ({ globalStorageUri: { fsPath: storage } }) as never });
	/** The page's posts are made after real file reads: waits, by turns of the event loop, until the page was posted something of `type`. */
	async function posted(editor: FakeEditor, type: string): Promise<PostedMessage | undefined> {
		for (let turn = 0; turn < 5_000 && !editor.posted.some(message => message.type === type); turn++) await nextTurn();
		return editor.posted.find(message => message.type === type);
	}
	const CONTROL_SLOT = "slot-control";
	/** A window that saved a draft for the control editor; once the control gets its record back, every read started before it has finished. */
	async function withControl(): Promise<void> {
		const before = windowWithStorage();
		const old = before.editor(CONTROL_SLOT);
		await before.dispatcher.handleMessage(index, CONTROL_SLOT, old.panel, saving(1, { text: "control" }));
	}
	async function settle(w: ReturnType<typeof windowWithStorage>): Promise<void> {
		const control = w.editor(CONTROL_SLOT);
		await w.dispatcher.handleMessage(index, CONTROL_SLOT, control.panel, ready);
		assert.ok(await posted(control, "omp:draft-recall"));
	}

	it("keeps what a page saves and acknowledges it with the image set it holds, empty for a draft that is empty", async () => {
		const w = windowWithStorage();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, saving(1, { text: "hello [Image #1]", imagesKey: "1", images: [image] }));
		assert.deepEqual(live.posted, [{ type: "omp:draft-saved", saveId: 1, imagesKey: "1" }]);
		await w.dispatcher.handleMessage(index, SLOT, live.panel, saving(2));
		assert.deepEqual(live.posted.at(-1), { type: "omp:draft-saved", saveId: 2, imagesKey: "" });
	});

	it("offers the saved draft once to the document of the same editor in a new window, and never to another editor", async () => {
		await withControl();
		const before = windowWithStorage();
		const old = before.editor();
		await before.dispatcher.handleMessage(index, SLOT, old.panel, saving(1, { text: "draft text", imagesKey: "1", images: [image] }));

		const after = windowWithStorage();
		const other = after.editor(OTHER_SLOT);
		await after.dispatcher.handleMessage(index, OTHER_SLOT, other.panel, ready);
		const live = after.editor();
		await after.dispatcher.handleMessage(index, SLOT, live.panel, ready);
		const recall = await posted(live, "omp:draft-recall");
		assert.ok(recall);
		assert.deepEqual({ text: recall.text, imagesKey: recall.imagesKey, images: recall.images }, { text: "draft text", imagesKey: "1", images: [image] });
		await after.dispatcher.handleMessage(index, SLOT, live.panel, ready);
		await nextTurn();
		assert.equal(live.posted.filter(message => message.type === "omp:draft-recall").length, 1, "a page announcing itself again is not offered the record twice");
		await settle(after);
		assert.equal(other.posted.some(message => message.type === "omp:draft-recall"), false);
	});

	it("offers nothing to a terminal editor, and nothing when the editor saved nothing", async () => {
		await withControl();
		const before = windowWithStorage();
		const old = before.editor();
		await before.dispatcher.handleMessage(index, SLOT, old.panel, saving(1, { text: "draft text" }));

		const after = windowWithStorage();
		const shell = after.editor(SLOT, { mode: "terminal" });
		await after.dispatcher.handleMessage(index, SLOT, shell.panel, ready);
		const empty = after.editor(OTHER_SLOT);
		await after.dispatcher.handleMessage(index, OTHER_SLOT, empty.panel, ready);
		await settle(after);
		assert.deepEqual([shell.posted, empty.posted], [[], []]);
	});

	it("puts back the draft carried from a replaced document, and does not also offer the saved one", async () => {
		await withControl();
		const before = windowWithStorage();
		const old = before.editor();
		await before.dispatcher.handleMessage(index, SLOT, old.panel, saving(1, { text: "saved text" }));

		const after = windowWithStorage();
		const live = after.editor();
		after.state.draftRestores.set(SLOT, {
			reply: { type: "omp:draft-reply", requestId: 5, captured: true, text: "carried text", attachments: 0, recoverable: [], documents: [] },
			source: after.editor(OTHER_SLOT).tab, panel: fakePanel().panel, document: guestDocument(), restoredDocument: null,
		} as never);
		await after.dispatcher.handleMessage(index, SLOT, live.panel, ready);
		await settle(after);
		assert.deepEqual(live.posted.map(message => message.type), ["omp:draft-restore"]);
	});

	/** The editor of `SLOT` closes in a window with the record saved; `back` says whether an editor of the slot is open again when the grace ends. */
	async function closedEditor(back: boolean): Promise<ReturnType<typeof windowWithStorage>> {
		await withControl();
		const before = windowWithStorage();
		const old = before.editor();
		await before.dispatcher.handleMessage(index, SLOT, old.panel, saving(1, { text: "draft text" }));
		mock.timers.enable({ apis: ["setTimeout"] });
		const forgotten = before.dispatcher.forgetDraft(SLOT);
		if (!back) old.tab.panel = null as never;
		mock.timers.tick(4_999);
		await nextTurn();
		mock.timers.tick(1);
		await forgotten;
		return windowWithStorage();
	}

	it("deletes the record of an editor the user closed once the grace has passed", async () => {
		const after = await closedEditor(false);
		const live = after.editor();
		await after.dispatcher.handleMessage(index, SLOT, live.panel, ready);
		await settle(after);
		assert.equal(live.posted.some(message => message.type === "omp:draft-recall"), false);
	});

	it("keeps the record when an editor of the slot is open again after the grace, and when the window dies before it ends", async () => {
		const reopened = await closedEditor(true);
		const live = reopened.editor();
		await reopened.dispatcher.handleMessage(index, SLOT, live.panel, ready);
		assert.ok(await posted(live, "omp:draft-recall"), "an editor back in the slot finds its draft");
		mock.timers.reset();
		await withControl();
		const before = windowWithStorage();
		const old = before.editor();
		await before.dispatcher.handleMessage(index, SLOT, old.panel, saving(1, { text: "draft text" }));
		mock.timers.enable({ apis: ["setTimeout"] });
		void before.dispatcher.forgetDraft(SLOT);
		old.tab.panel = null as never;
		mock.timers.tick(4_999);
		const dying = windowWithStorage();
		const next = dying.editor();
		await dying.dispatcher.handleMessage(index, SLOT, next.panel, ready);
		assert.ok(await posted(next, "omp:draft-recall"), "the window died before the grace ended: the record is still there");
	});

	it("ignores a malformed save and a save from a panel that no longer serves the slot", async () => {
		const w = windowWithStorage();
		const live = w.editor();
		const stale = fakePanel();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, saving(1, { imagesKey: "not a key" }));
		await w.dispatcher.handleMessage(index, SLOT, stale.panel, saving(2, { text: "stale" }));
		assert.deepEqual([live.posted, stale.posted], [[], []]);
	});
});

/** A page that answers a selection request with `text`, as the editor `sender` names it. */
const selectionAnswering = (
	dispatcher: GuestDispatcher<FakeTab>, text: string, sender: () => { slot: string; panel: never },
) => async (message: PostedMessage) => {
	if (message.type !== "omp:selection-request") return;
	const from = sender();
	await dispatcher.handleMessage(index, from.slot, from.panel, { type: "omp:selection-reply", requestId: message.requestId, text });
};
/** Make `editor` the editor in front. */
const activate = (state: { active: (FakeTab & { tabId: string; panel: never }) | null }, editor: FakeEditor) => {
	state.active = Object.assign(Object.create(null), editor.tab, { tabId: TAB, panel: editor.panel });
};

describe("the symbol search from a chat page", () => {
	it("hands what the page selected to the window's symbol search", async () => {
		const w = world();
		const live = w.editor(SLOT, {}, selectionAnswering(w.dispatcher, "  Foo  ", () => ({ slot: SLOT, panel: w.state.tabs.get(SLOT)!.panel as never })));
		activate(w.state, live);
		await w.dispatcher.searchSymbolFromChat();
		assert.deepEqual(w.calls, [`searchSymbol:${TAB}:Foo`], "the window looks the name up (a qualified one through the chat links' resolver); the tab names the folder");
		assert.deepEqual(stub.commands.calls, []);
	});

	it("opens the symbol search empty when the selection is empty, unanswered or answered by another editor", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const empty = world();
		const one = empty.editor(SLOT, {}, selectionAnswering(empty.dispatcher, "", () => ({ slot: SLOT, panel: empty.state.tabs.get(SLOT)!.panel as never })));
		activate(empty.state, one);
		await empty.dispatcher.searchSymbolFromChat();
		assert.deepEqual(stub.commands.calls, [["workbench.action.showAllSymbols"]]);

		stub.commands.calls.length = 0;
		const silent = world();
		const quiet = silent.editor();
		activate(silent.state, quiet);
		const waiting = silent.dispatcher.searchSymbolFromChat();
		await nextTurn();
		mock.timers.tick(500);
		await waiting;
		assert.deepEqual(stub.commands.calls, [["workbench.action.showAllSymbols"]]);

		stub.commands.calls.length = 0;
		const foreign = world();
		const other = foreign.editor(OTHER_SLOT);
		const asked = foreign.editor(SLOT, {}, selectionAnswering(foreign.dispatcher, "Foo", () => ({ slot: OTHER_SLOT, panel: other.panel })));
		activate(foreign.state, asked);
		const answered = foreign.dispatcher.searchSymbolFromChat();
		await nextTurn();
		mock.timers.tick(500);
		await answered;
		assert.deepEqual(stub.commands.calls, [["workbench.action.showAllSymbols"]]);
	});

	it("asks no terminal editor and no page when no OMP editor is in front", async () => {
		const w = world();
		const shell = w.editor(SLOT, { mode: "terminal" });
		activate(w.state, shell);
		await w.dispatcher.searchSymbolFromChat();
		w.state.active = null;
		await w.dispatcher.searchSymbolFromChat();
		assert.deepEqual(shell.posted, []);
		assert.deepEqual(stub.commands.calls, [["workbench.action.showAllSymbols"], ["workbench.action.showAllSymbols"]]);
	});

	it("ignores a selection reply nobody asked for, answered through the handle", async () => {
		const w = world();
		const live = w.editor();
		w.dispatcher.acceptSelectionReply(SLOT, live.panel, { type: "omp:selection-reply", requestId: 99, text: "Foo" });
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:selection-reply", requestId: 99, text: "Foo" });
		assert.deepEqual(stub.commands.calls, []);
	});
});

describe("the Go to File from a chat page", () => {
	it("seeds the quick open with what the page selected, as plain text and not as a symbol query", async () => {
		const w = world();
		const live = w.editor(SLOT, {}, selectionAnswering(w.dispatcher, "  src/Foo.cs \nmore", () => ({ slot: SLOT, panel: w.state.tabs.get(SLOT)!.panel as never })));
		activate(w.state, live);
		await w.dispatcher.searchFileFromChat();
		assert.deepEqual(stub.commands.calls, [["workbench.action.quickOpen", "src/Foo.cs"]]);
	});

	it("opens the empty Go to File when the selection is empty, unanswered or answered by another editor", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const empty = world();
		const one = empty.editor(SLOT, {}, selectionAnswering(empty.dispatcher, "  \n ", () => ({ slot: SLOT, panel: empty.state.tabs.get(SLOT)!.panel as never })));
		activate(empty.state, one);
		await empty.dispatcher.searchFileFromChat();
		assert.deepEqual(stub.commands.calls, [["workbench.action.quickOpen"]]);

		stub.commands.calls.length = 0;
		const silent = world();
		const quiet = silent.editor();
		activate(silent.state, quiet);
		const waiting = silent.dispatcher.searchFileFromChat();
		await nextTurn();
		mock.timers.tick(500);
		await waiting;
		assert.deepEqual(stub.commands.calls, [["workbench.action.quickOpen"]]);

		stub.commands.calls.length = 0;
		const foreign = world();
		const other = foreign.editor(OTHER_SLOT);
		const asked = foreign.editor(SLOT, {}, selectionAnswering(foreign.dispatcher, "Foo.cs", () => ({ slot: OTHER_SLOT, panel: other.panel })));
		activate(foreign.state, asked);
		const answered = foreign.dispatcher.searchFileFromChat();
		await nextTurn();
		mock.timers.tick(500);
		await answered;
		assert.deepEqual(stub.commands.calls, [["workbench.action.quickOpen"]]);
	});

	it("asks no terminal editor and no page when no OMP editor is in front", async () => {
		const w = world();
		const shell = w.editor(SLOT, { mode: "terminal" });
		activate(w.state, shell);
		await w.dispatcher.searchFileFromChat();
		w.state.active = null;
		await w.dispatcher.searchFileFromChat();
		assert.deepEqual(shell.posted, []);
		assert.deepEqual(stub.commands.calls, [["workbench.action.quickOpen"], ["workbench.action.quickOpen"]]);
	});
});

describe("omp:open-key-conflict", () => {
	it("hands the empty state's command to the window, from the panel that serves the slot only, and refuses a command the empty state does not show", async () => {
		const w = world();
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:open-key-conflict", command: "ompDesk.toggleThinking" });
		assert.deepEqual(w.calls.filter(call => call.startsWith("openKeyConflict")), ["openKeyConflict:ompDesk.toggleThinking"]);
		await w.dispatcher.handleMessage(index, SLOT, live.panel, { type: "omp:open-key-conflict", command: "workbench.action.quit" });
		await w.dispatcher.handleMessage(index, SLOT, {} as never, { type: "omp:open-key-conflict", command: "ompDesk.stopTurn" });
		assert.equal(w.calls.filter(call => call.startsWith("openKeyConflict")).length, 1);
	});
});

describe("running a chat command", () => {
	const prompt = { type: "omp:chat-prompt", requestId: REQUEST, text: "hello" } as never;
	const page = { id: "page", posted: [] as unknown[], post(message: unknown) { this.posted.push(message); return "sent"; } };

	beforeEach(() => { page.posted.length = 0; });

	it("answers an accepted prompt to its page with the conversation's epoch and remembers its text", async () => {
		const w = world();
		assert.equal(await w.dispatcher.runChatCommand(TAB, prompt, page as never), "accepted");
		assert.deepEqual(page.posted, [{ type: "omp:chat-send-result", epoch: w.state.epoch, requestId: REQUEST, status: "accepted" }]);
		assert.deepEqual(w.remembered, ["hello"]);
		assert.deepEqual(w.logged, []);
	});

	it("reports each other outcome of a send with its own status and logs it", async () => {
		const w = world();
		for (const [outcome, status] of [["explained", "explained"], ["unconfirmed", "unconfirmed"], ["refused", "refused"], ["ignored", "refused"]] as const) {
			page.posted.length = 0;
			w.state.outcome = outcome;
			assert.equal(await w.dispatcher.runChatCommand(TAB, prompt, page as never), outcome);
			assert.deepEqual((page.posted[0] as { status: string }).status, status);
		}
		assert.deepEqual(w.remembered, []);
		assert.equal(w.logged.length, 4);
		assert.deepEqual(w.lines[0], { level: "warn", message: `tab ${TAB}: omp:chat-prompt ${REQUEST.slice(0, 8)} was explained` });
	});

	it("tells the page a command OMP ran itself was explained, so no turn state starts, and still remembers its text", async () => {
		const w = world();
		w.state.outcome = "handled";
		assert.equal(await w.dispatcher.runChatCommand(TAB, prompt, page as never), "handled");
		assert.deepEqual(page.posted, [{ type: "omp:chat-send-result", epoch: w.state.epoch, requestId: REQUEST, status: "explained" }]);
		assert.deepEqual(w.remembered, ["hello"]);
		assert.deepEqual(w.lines, [{ level: "info", message: `tab ${TAB}: omp:chat-prompt ${REQUEST.slice(0, 8)} was handled` }]);
	});

	it("reports a send whose channel failed as unconfirmed, but lets another command's failure through", async () => {
		const w = world();
		w.state.handleMessageThrows = true;
		assert.equal(await w.dispatcher.runChatCommand(TAB, prompt, page as never), "unconfirmed");
		assert.equal((page.posted[0] as { status: string }).status, "unconfirmed");
		await assert.rejects(w.dispatcher.runChatCommand(TAB, { type: "omp:chat-abort", requestId: REQUEST } as never, page as never), /channel failed/);
	});

	it("logs a stop even when it was accepted, and sends no result for a command that is not a send", async () => {
		const w = world();
		await w.dispatcher.runChatCommand(TAB, { type: "omp:chat-abort", requestId: REQUEST } as never, page as never);
		assert.deepEqual(page.posted, []);
		assert.deepEqual(w.lines, [{ level: "info", message: `tab ${TAB}: omp:chat-abort ${REQUEST.slice(0, 8)} was accepted` }]);
	});

	it("sends no result when the conversation has no state, and tells the page a refused send through the handle", async () => {
		const w = world();
		w.state.epoch = undefined;
		await w.dispatcher.runChatCommand(TAB, prompt, page as never);
		assert.deepEqual(page.posted, []);
		w.state.epoch = { nonce: "m", counter: 1 };
		w.dispatcher.replyChatSendResult(TAB, prompt, page as never, "refused");
		assert.deepEqual(page.posted, [{ type: "omp:chat-send-result", epoch: w.state.epoch, requestId: REQUEST, status: "refused" }]);
	});
});

describe("a tab without a live conversation", () => {
	it("shows the saved history read-only with the reason and then sends it to every page of the tab", async () => {
		const w = world();
		w.dispatcher.presentUnavailable(index, TAB, "The host is gone");
		w.dispatcher.presentUnavailable(index, TAB, "Another process holds it", "blocked");
		await nextTurn();
		assert.deepEqual(w.viewOnly.map(call => [call.input.reason, call.input.phase, call.input.file]), [
			["The host is gone", "view-only", "/work/s.jsonl"],
			["Another process holds it", "blocked", "/work/s.jsonl"],
		]);
		assert.deepEqual(w.routesAttached, [[TAB, true], [TAB, true]]);
	});

	it("presents nothing for a tab the index no longer knows", async () => {
		const w = world();
		w.dispatcher.presentUnavailable(indexOf({}), TAB, "gone");
		await nextTurn();
		assert.deepEqual([w.viewOnly, w.routesAttached], [[], []]);
	});
});

describe("stale host-control facts", () => {
	it("tells the panel that holds the tab to read them again", () => {
		const w = world();
		const live = w.editor();
		w.dispatcher.invalidateControls(TAB);
		assert.deepEqual(live.posted, [{ type: "omp:control-invalidate" }]);
	});

	it("tells an orphan over the route it has, and an editor that is gone nothing", () => {
		const invalidations: unknown[][] = [];
		const w = world();
		w.state.route = { routeGeneration: "route-1" };
		w.editor(SLOT, { panel: null, bridge: { documentId: "doc-1", endpoint: { invalidateRoute: (...args: unknown[]) => { invalidations.push(args); } } } });
		w.dispatcher.invalidateControls(TAB);
		assert.deepEqual(invalidations, [["doc-1", "route-1"]]);
		const bare = world();
		bare.state.route = { routeGeneration: "route-1" };
		bare.dispatcher.invalidateControls(TAB);
		const unrouted = world();
		const orphan = unrouted.editor(SLOT, { panel: null, bridge: { documentId: "doc-1", endpoint: { invalidateRoute: () => assert.fail("no route") } } });
		unrouted.dispatcher.invalidateControls(TAB);
		assert.equal(orphan.posted.length, 0);
	});
});

describe("the detail tabs of a previous host lifetime", () => {
	it("closes every detail and diagram tab, whether it carries its own view type, the one of the release before ADR-0068 or the bridge's prefix, and no other", async () => {
		const closed: unknown[][] = [];
		const close = stub.window.tabGroups.close;
		stub.window.tabGroups.close = async (...args: unknown[]) => { closed.push(args); return true; };
		const all = stub.window.tabGroups.all;
		try {
			const detail = { label: "detail", input: new stub.TabInputWebview(DETAIL_VIEW_TYPE) };
			const prefixed = { label: "bridged", input: new stub.TabInputWebview(`${TAB_INPUT_VIEW_TYPE_PREFIX}${DETAIL_VIEW_TYPE}`) };
			const legacy = { label: "legacy", input: new stub.TabInputWebview(LEGACY_DETAIL_VIEW_TYPE) };
			const legacyPrefixed = { label: "legacy bridged", input: new stub.TabInputWebview(`${TAB_INPUT_VIEW_TYPE_PREFIX}${LEGACY_DETAIL_VIEW_TYPE}`) };
			const diagram = { label: "diagram", input: new stub.TabInputWebview("ompDesk.mermaidPreview") };
			const diagramPrefixed = { label: "diagram bridged", input: new stub.TabInputWebview(`${TAB_INPUT_VIEW_TYPE_PREFIX}ompDesk.mermaidPreview`) };
			const session = { label: "session", input: new stub.TabInputWebview("omp.session") };
			const text = { label: "text", input: new stub.TabInputText(stub.Uri.file("/a")) };
			stub.window.tabGroups.all = [{ viewColumn: 1, tabs: [detail, legacy, diagram, session, text], activeTab: undefined }, { viewColumn: 2, tabs: [prefixed, legacyPrefixed, diagramPrefixed], activeTab: undefined }] as never;
			await registerGuestDispatcher(world().deps).closeLeftoverDetailTabs();
			assert.deepEqual(closed, [[[detail, legacy, diagram, prefixed, legacyPrefixed, diagramPrefixed], true]]);
			closed.length = 0;
			stub.window.tabGroups.all = [{ viewColumn: 1, tabs: [session, text], activeTab: undefined }] as never;
			await registerGuestDispatcher(world().deps).closeLeftoverDetailTabs();
			assert.deepEqual(closed, []);
		} finally {
			stub.window.tabGroups.close = close;
			stub.window.tabGroups.all = all;
		}
	});
});

describe("omp:served-models-request", () => {
	const pairs = [
		{ provider: "anthropic", requested: "claude-haiku-4-5", served: "claude-haiku-4-5-20251001" },
		{ provider: "anthropic", requested: "claude-opus-5", served: "claude-haiku-4-5" },
	];
	const ask = (requestId = 6) => ({ type: "omp:served-models-request" as const, requestId, pairs });

	it("answers the panel that serves the slot with the window's verdicts, in the pairs' order, and nobody else", async () => {
		const asked: unknown[] = [];
		const w = world({ servedModels: async asking => { asked.push(asking); return ["same", "mismatch"]; } });
		const live = w.editor();
		await w.dispatcher.handleMessage(index, SLOT, live.panel, ask());
		assert.deepEqual(asked, [pairs]);
		assert.deepEqual(live.posted.map(message => parseGuestHostMessage(message)), [{ type: "omp:served-models", requestId: 6, verdicts: ["same", "mismatch"] }]);
		const stale = fakePanel();
		await w.dispatcher.handleMessage(index, SLOT, stale.panel, ask(7));
		assert.deepEqual([stale.posted, live.posted.length, asked.length], [[], 1, 1], "a panel that no longer serves the slot reads nothing and hears nothing");
	});

	it("does not answer a panel that stopped serving the slot while the verdicts were read", async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const w = world({ servedModels: async () => { await gate; return ["same", "same"]; } });
		const first = w.editor();
		const pending = w.dispatcher.handleMessage(index, SLOT, first.panel, ask());
		const second = w.editor();
		release();
		await pending;
		assert.deepEqual([first.posted, second.posted], [[], []]);
	});

	it("answers every pair unknown when the window's check throws or answers a different count", async () => {
		for (const servedModels of [async () => { throw new Error("helper failed"); }, async () => ["mismatch"] as const, async () => [] as const]) {
			const w = world({ servedModels: servedModels as never });
			const live = w.editor();
			await w.dispatcher.handleMessage(index, SLOT, live.panel, ask(9));
			assert.deepEqual(live.posted.map(message => parseGuestHostMessage(message)), [{ type: "omp:served-models", requestId: 9, verdicts: ["unknown", "unknown"] }]);
		}
	});
});
