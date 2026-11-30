/**
 * The host-owned chat runtime: one conversation per tab, attached whether or not an editor
 * is open ([ADR-0038](../../docs/decisions/0038-host-chat-over-rpc-ui-on-a-broker-pipe-child.md)).
 *
 * A conversation is one of three things:
 *
 * - **live** — a host-owned `RpcSession` over the conversation's broker channel. Its frames
 *   are folded into the shared chat model by the session itself; this module fans every
 *   output out to the pages showing the conversation and reports activity, identity and
 *   `open_url` to the extension;
 * - **view-only** — a stopped session's history read from its JSONL file, composer disabled.
 *   Nothing here claims, launches or writes for it, so it never appends `session_exit`;
 * - **legacy** — a row an earlier build's Collab host owns: a host-built page with a banner
 *   and nothing else. No transport exists.
 *
 * Pages are a separate axis: a page is one route (an editor's `postMessage` channel or its
 * authenticated bridge) that receives the conversation's `omp:chat-*` messages. Pages come
 * and go without touching the conversation, and survive a conversation being replaced
 * (view-only to live on Resume, a relaunch after Reload) — every replacement uses a fresh
 * epoch nonce, so the page accepts the new snapshot instead of discarding it as stale.
 *
 * Nothing here imports `vscode`.
 */
import { randomBytes } from "node:crypto";
import type {
	ChatEpoch,
	ChatEventFrame,
	ChatModel,
	ChatOlderPayload,
	ChatSnapshotPayload,
	ChatStatePayload,
} from "../chat/model.ts";
import { prefixedLogger, type Logger } from "../shared/logger.ts";
import { chatTurnInProgress, createChatModel, sameEpoch, setChatPhase, snapshotOf } from "../chat/model.ts";
import { MAX_ATTACH_ITEMS } from "../shared/attach-limits.ts";
import { MAX_CHAT_TEXT_LENGTH, splitChatSnapshot } from "../protocol/chat-messages.ts";
import type { ChatHostMessage, ChatWebviewMessage, ChatSubagentRequestMessage, ChatDisplayPreferences, ChatQueueRemoveMessage, ChatQueueResultEntry, ChatAbortResultMessage, ChatNavigateResultMessage, ChatOperationMessage } from "../protocol/chat-messages.ts";
import { FORM_IMAGE_TOO_LARGE_REASON, type ChatFormImageMessage, type ChatFormImageReadMessage, type ChatFormImageReason } from "../protocol/form-image-messages.ts";
import type { ChatBtwHostMessage, ChatBtwMessage, ChatBtwRequestMessage } from "../protocol/btw-messages.ts";
import type { PendingOperation, PendingOperations, PendingChange } from "./pending-operations.ts";
import type { PendingKind } from "../shared/pending-operation.ts";
import { SUBAGENT_CHUNK_CHARS, type SubagentTranscriptPage } from "../chat/subagent-transcript.ts";
import type { HistoryReader } from "./rpc/history-reader.ts";
import type { ContinuationProof } from "./session-chain.ts";
import { SLASH_DENIED_SENTENCE, classifySlashInput } from "../protocol/rpc.ts";
import type { InputReclaim, RpcChannel } from "../protocol/rpc.ts";
import { RpcSession, readViewOnlySnapshot } from "./rpc/session.ts";
import type { AbortRestoreOutcome, ClearOutcome, NavigateOutcome, NavigateRequest, RpcRecoveryReason, RpcSessionOptions, RpcSessionOutput, SendOutcome } from "./rpc/session.ts";
import type { HostToolProvider } from "./tools/host-tool.ts";
import { SettingsRefusal } from "../wire/omp-settings-core.ts";
import { OmpUnavailableError } from "../shared/omp-unavailable.ts";
import { nativeSettingsCommand, type NativeSettingsTarget } from "../chat/settings-command.ts";
import { CLEAR_DEFERRED_SENTENCES, CLEAR_DONE_SENTENCE, CLEAR_REFUSAL_SENTENCES, type ClearDeferrable } from "../chat/clear.ts";
import { FORK_ARGUMENTS_SENTENCE, FORK_FAILED_SENTENCE, FORK_REFUSAL_SENTENCES, type ForkSource } from "../chat/fork.ts";
import { awaitForkDisk } from "./fork-source.ts";
import { DESK_COMMAND_ARGUMENTS_SENTENCE, DESK_COMMAND_UNAVAILABLE_SENTENCE, NEW_BUSY_SENTENCE, deskSessionCommand, type DeskSessionCommand } from "../chat/desk-commands.ts";
import { BTW_REFUSALS, MAX_BTW_QUESTION_CHARS, btwCommand, type BtwRefusal } from "../chat/btw.ts";
import { tuiCommandGuidance, tuiOnlyCommand, type BuiltinSlashEntry, type DeskSlashAction } from "./slash-registry.ts";
import { turnActivity } from "../protocol/activity.ts";
import type { TurnActivityReport } from "../protocol/activity.ts";
import { sessionPrompts } from "../chat/prompt-history.ts";
import { rewindBlockedReason } from "../chat/rewind-mode.ts";
import { NAVIGATE_REFUSAL_SENTENCES, rewindPreview, rewindTargets } from "../chat/rewind.ts";
import type { CodeTheme } from "../chat/code-theme.ts";
import type { ChatKeyHint } from "../shared/key-hints.ts";
import type { LinkRuleEntry } from "../shared/link-rules.ts";
import type { MagicKeywordId } from "../shared/magic-keywords.ts";
import { createFormImageLoader, formImageSources, type FormImageLoader, type FormImageLoaderOptions, type FormImageResult } from "./form-images.ts";

/** How long an answer to `omp:chat-magic-keywords-read` is reused for the same tab before OMP's CLI is asked again. */
const MAGIC_KEYWORDS_REUSE_MS = 5_000;

/** One route that shows a conversation. */
export interface ChatPage {
	/** Identity of the route, for detaching it. */
	readonly id: string;
	/**
	 * Deliver one host→page message. `too-large` means the route refused the message's size
	 * (the bridge's plaintext frame ceiling); the runtime then re-sends an authoritative snapshot
	 * in chunks that fit. `dropped` means the route is gone or not ready.
	 */
	post(message: ChatHostMessage): "sent" | "too-large" | "dropped";
	/** A bridge streams snapshots with backpressure rather than admitting a synchronous burst. */
	postSnapshot?(messages: Iterable<ChatHostMessage>): "sent" | "dropped";
	/** Largest JSON size of one snapshot chunk this route carries; the default suits `postMessage`. */
	readonly maxChunkBytes?: number;
	/**
	 * Why this route may not write, or `null` when it may. Read on every delivery and command, so a
	 * role change takes effect on the next message; the reason is shown as the page's `readOnlyReason`.
	 */
	readonly readOnlyReason?: () => string | null;
}

/**
 * What a live conversation's model says, as values: the turn activity the notifier and the Stop context key read
 * (`null` while the conversation is not live) and the model the session runs. The `ChatModel` itself never leaves the runtime.
 */
export interface ConversationActivity {
	readonly observed: TurnActivityReport | null;
	readonly model: { readonly id: string; readonly provider: string } | null;
}

/** One prompt Rewind can go back to, with what leaves the branch if it is chosen (`null` when the target is unknown). */
export interface RewindChoice {
	readonly id: string;
	readonly preview: string;
	readonly timestamp: string;
	readonly leaving: { readonly messages: number; readonly files: readonly string[] } | null;
}

/** The loaded prompts of a live conversation, newest first, pinned to the leaf they were read from; `blocked` carries the sentence the user reads. */
export type RewindRead =
	| { readonly status: "blocked"; readonly reason: string }
	| { readonly status: "ready"; readonly leafId: string | null; readonly choices: readonly RewindChoice[] };

/** What the extension is told about a conversation. */
export type ChatRuntimeEvent =
	/**
	 * The live conversation's turn activity (a projection of the model the runtime keeps, which never leaves it) or its
	 * chosen model changed. `baseline` marks attach/resync hydration, never an ordinary live history reconcile.
	 */
	| { readonly type: "activity"; readonly activity: ConversationActivity; readonly baseline: boolean }
	/** The phase, code, identity or bounded autonomous child-exit diagnostic changed. */
	| { readonly type: "state"; readonly payload: ChatStatePayload }
	/** OMP announced the session's name (`session_info_update`: `/rename`, or Desk's own rename); the extension records it for the row and the editor title. */
	| { readonly type: "title"; readonly sessionId: string | null; readonly title: string }
	/** The identity the process serves: learned for a new session, verified for a resumed one. `continuation` asks the catalog to accept the conversation's move to a newer file. */
	| { readonly type: "identity"; readonly sessionFile: string; readonly sessionId: string; readonly previousSessionId?: string; readonly continuation?: ContinuationProof }
	/** `open_url`: the extension shows an extension-owned confirm naming the URL. */
	| { readonly type: "open-url"; readonly url: string; readonly launchUrl?: string; readonly instructions?: string }
	/** The page asked to resume a view-only conversation. */
	| { readonly type: "resume-requested"; readonly requestId: string }
	| { readonly type: "restart-requested"; readonly nativeNonce: string; readonly requestId: string }
	| { readonly type: "turn-ended" }
	/** The live command catalogue changed, independently of token/model updates. */
	| { readonly type: "catalogue" }
	/** The session healed its own connection (or the page asked it to); a bounded reason for the diagnostics log. */
	| { readonly type: "recovery"; readonly reason: RpcRecoveryReason }
	/** An OMP extension reported an error (`notify` with `notifyType: "error"`); bounded, untrusted text. */
	| { readonly type: "extension-error"; readonly message: string };

/** What the caller supplies to attach a live conversation. */
export interface LiveConversationInput {
	readonly channel: RpcChannel;
	/** The exact file the process must serve; `null` for a new conversation. */
	readonly sessionFile: string | null;
	readonly expectedProviderSessionId?: string;
	readonly cwd: string;
	readonly title: string | null;
	/** Last broker line seq already folded (0 after a host restart). */
	readonly initialSeq?: number;
	/** Adopting a host another window may have just given up: repeat a refused input claim a bounded number of times (never a takeover). */
	readonly reclaimInput?: InputReclaim;
	/** Told once when the process reports `ready` (the start timeline's step); never decides anything. */
	readonly onReady?: () => void;
}

export interface ChatRuntimeOptions {
	/** Identifies this extension-host instance in every epoch. */
	readonly hostNonce: string;
	readonly onEvent: (tabId: string, event: ChatRuntimeEvent) => void | Promise<void>;
	/** Test seam: builds the session; defaults to {@link RpcSession}. */
	readonly createSession?: (options: RpcSessionOptions) => RpcSession;
	/** Test seam: reads the view-only snapshot; defaults to {@link readViewOnlySnapshot}. */
	readonly readViewOnly?: typeof readViewOnlySnapshot;
	/** Mints a snapshot id; defaults to 8 random bytes. */
	readonly newSnapshotId?: () => string;
	readonly readDisplayPreferences?: () => ChatDisplayPreferences;
	/** The colour themes that may be active (the page picks by its theme id); empty while unknown, which shows plain code. */
	readonly readCodeThemes?: () => readonly CodeTheme[];
	/** The effective keys of the empty state's commands (`src/host/key-hints-source.ts`); empty while they are unknown, which sends nothing and leaves the page its defaults. */
	readonly readKeyHints?: () => readonly ChatKeyHint[];
	/** The user's link rules (`src/host/link-rules.ts`), an empty list when there are none; sent to a page on every announcement and when the setting changes. Without a reader nothing is sent. */
	readonly readLinkRules?: () => readonly LinkRuleEntry[];
	/** Opens native profile settings, not an OMP prompt or a hosted dashboard. */
	readonly openSettings?: (kind: NativeSettingsTarget, tabId: string) => Promise<void>;
	/** The installed OMP's builtin slash registry, or `null` while it is unknown (nothing is refused as TUI-only then). */
	readonly slashRegistry?: () => readonly BuiltinSlashEntry[] | null;
	/**
	 * The pending-operation registry of the window. When given, the tab's operation (Resume, Open, Restart, a view switch, Close) is
	 * posted to every page of the tab as `omp:chat-operation` (and re-posted when a page attaches): presentation only.
	 */
	readonly pending?: PendingOperations;
	/** Runs the Desk equivalent of a terminal-UI slash command. */
	readonly runDeskAction?: (action: DeskSlashAction, tabId: string) => Promise<void>;
	/** Desk's host tools for every live session (ADR-0055); absent: sessions register none. */
	readonly hostTools?: HostToolProvider;
	/** Diagnostics sink handed to every live session. */
	readonly log?: Logger;
	/**
	 * OMP's effective `tasks.todoClearDelay` in seconds for the tab's profile and the folder its session runs in, as OMP's own CLI reports
	 * it; `undefined` when it cannot be read. Called when a fully closed TODO list needs its timer.
	 */
	readonly readTodoClearDelay?: (tabId: string, cwd: string) => Promise<unknown>;
	/**
	 * The magic keywords OMP currently acts on for the tab's profile and folder (`omp:chat-magic-keywords-read`), as OMP's own CLI reports
	 * its settings; `null` when they cannot be read. `cwd` is the tab's conversation folder, `undefined` for a tab with no conversation;
	 * `profile` is what {@link ChatRuntimeOptions.profileOf} answered when the read was asked for, and is the profile the read MUST use.
	 */
	readonly readMagicKeywords?: (tabId: string, cwd: string | undefined, profile: string | null) => Promise<readonly MagicKeywordId[] | null>;
	/**
	 * The OMP profile the tab currently runs under, `null` for the default one. Asked once per magic-keywords query: it keys the reuse and
	 * the in-flight sharing of the answer, and is handed to the read, because a tab entry can be rebound to another profile.
	 */
	readonly profileOf?: (tabId: string) => string | null;
	/** Test seam: the clock of the 5 s reuse of a magic-keywords answer, in milliseconds; defaults to `Date.now`. */
	readonly now?: () => number;
	/** Test seam: the loader's own seams (name resolution, volume query, transport, clock, `realpath`) for the pictures of an `ask` form. */
	readonly formImages?: Omit<FormImageLoaderOptions, "sources" | "workingDirectory">;
}

/**
 * The outcome of one page command, for a route that answers its own request ledger. `explained` is a refusal
 * the asking route was already told about in one line, so it shows no second, generic refusal. `handled` is a
 * prompt OMP ran as a command of its own (`/rename`, `/memory`, a builtin: its acknowledgement says
 * `agentInvoked: false`): it was accepted and no turn follows, so the page starts no turn state for it.
 */
export type ChatCommandOutcome = "accepted" | "handled" | "refused" | "explained" | "unconfirmed" | "ignored";

/** Bounded sentences the page is told when the host refuses or cannot confirm a command. */
export const CHAT_NOT_LIVE_SENTENCE = "This conversation is not accepting input right now.";
export const CHAT_ALREADY_RUNNING_SENTENCE = "This session is already running or starting; there is nothing to resume.";
export const CHAT_BUSY_SENTENCE = "OMP is busy with another request; try again in a moment.";
export const CHAT_REJECTED_SENTENCE = "OMP did not accept that.";
export const CHAT_UNCONFIRMED_SENTENCE =
	"The message may not have been delivered; check the transcript before sending it again.";
export const CHAT_CHOICE_FAILED_SENTENCE = "Your model or thinking change could not be applied, so the message was not sent. Check the footer, then send it again.";
export const CHAT_PROMPT_LOST_SENTENCE = "The last message was not delivered — send it again manually.";

/** The pending-operation kinds a Chat page shows in its own banner: the launch family, the view switch and Close. The rest belong to rows and the status bar. */
const PAGE_KINDS: Partial<Record<PendingKind, true>> = { open: true, resume: true, "new-session": true, restart: true, "view-switch": true, close: true };

interface Conversation {
	readonly tabId: string;
	readonly nonce: string;
	readonly kind: "live" | "view-only" | "legacy";
	readonly session: RpcSession | null;
	unsubscribe: (() => void) | null;
	/** The static conversation's own epoch counter and snapshot. */
	counter: number;
	snapshot: ChatSnapshotPayload | null;
	state: ChatStatePayload | null;
	reader: HistoryReader | null;
	/** Attach/resync requested a silent notification baseline; the next model consumes it. */
	baselinePending: boolean;
	readonly cwd: string;
	title: string | null;
	disposed: boolean;
}

export class ChatRuntime {
	readonly #options: ChatRuntimeOptions;
	readonly #conversations = new Map<string, Conversation>();
	readonly #pages = new Map<string, Map<string, ChatPage>>();
	#generation = 0;
	readonly #settingsRequests = new Map<string, Promise<ChatCommandOutcome>>();
	/**
	 * The magic-keywords read of each tab in flight, and the last answer of each tab (see {@link ChatRuntime.#serveMagicKeywords}). Both are
	 * valid for one folder and one profile only (a different one never reuses or joins them) and are forgotten by {@link ChatRuntime.#drop}.
	 */
	readonly #magicKeywordReads = new Map<string, { readonly cwd: string | undefined; readonly profile: string | null; readonly read: Promise<readonly MagicKeywordId[] | null> }>();
	readonly #magicKeywordAnswers = new Map<string, { readonly cwd: string | undefined; readonly profile: string | null; readonly at: number; readonly keywords: readonly MagicKeywordId[] }>();
	/**
	 * The pictures of each pending `form` dialog of a tab, by the form's request id (see {@link ChatRuntime.#serveFormImage}). Host-side
	 * only: never part of a `ChatUiRequest`, a snapshot or a replay. An entry is made when the form is seen, its loader on the first read,
	 * and both are freed when the form is answered or withdrawn, when the tab's conversation is dropped, or when a read finds it no longer pending.
	 */
	readonly #formImages = new Map<string, Map<string, { readonly html: string; readonly sources: readonly string[]; loader: FormImageLoader | null }>>();

	readonly #unlistenPending: (() => void) | null;

	constructor(options: ChatRuntimeOptions) {
		this.#options = options;
		this.#unlistenPending = options.pending?.onDidChange(change => this.#onPendingChange(change)) ?? null;
	}

	/** Whether a conversation of any kind exists for the tab. */
	has(tabId: string): boolean {
		return this.#conversations.has(tabId);
	}

	kindOf(tabId: string): "live" | "view-only" | "legacy" | null {
		return this.#conversations.get(tabId)?.kind ?? null;
	}

	/** The live session of a tab, or `null` for a view-only, legacy or unknown conversation. */
	sessionOf(tabId: string): RpcSession | null {
		return this.#conversations.get(tabId)?.session ?? null;
	}

	/**
	 * What the live model of a tab says (its turn activity and chosen model), or `null` when it has no live session.
	 * The model itself never leaves the runtime.
	 */
	activityOf(tabId: string): ConversationActivity | null {
		const model = this.#conversations.get(tabId)?.session?.model;
		return model === undefined ? null : activityOfModel(model);
	}

	/** The prompts the live conversation has loaded, oldest first; empty without a live session. */
	promptsOf(tabId: string): string[] {
		return sessionPrompts(this.#conversations.get(tabId)?.session?.model.entries ?? []);
	}

	/** The prompts Rewind can go back to (newest first), or the sentence that says why it cannot. */
	rewindOf(tabId: string): RewindRead {
		const model = this.#conversations.get(tabId)?.session?.model;
		if (model === undefined) return { status: "blocked", reason: NAVIGATE_REFUSAL_SENTENCES["not-live"] };
		const blocked = rewindBlockedReason(model);
		if (blocked !== null) return { status: "blocked", reason: blocked };
		const durable = model.entries.slice(0, model.durableCount);
		const cwd = model.header?.cwd;
		const choices = rewindTargets(durable).reverse().map((target): RewindChoice => {
			const preview = rewindPreview(durable, target.id, cwd);
			return {
				id: target.id,
				preview: target.preview,
				timestamp: target.timestamp,
				leaving: preview === null ? null : { messages: preview.messages, files: preview.files },
			};
		});
		return { status: "ready", leafId: model.leafId, choices };
	}

	/** The current state payload of a conversation (any kind), or `null` when none exists. */
	stateOf(tabId: string): ChatStatePayload | null {
		const conversation = this.#conversations.get(tabId);
		if (conversation === undefined) return null;
		return conversation.session === null ? conversation.state : statePayloadOf(conversation.session);
	}

	/**
	 * Attach a live conversation over one broker channel.
	 *
	 * Any previous conversation of the tab is dropped first (its process is untouched); the
	 * pages showing the tab stay attached and receive the new conversation's epoch.
	 */
	startLive(tabId: string, input: LiveConversationInput): RpcSession {
		this.#drop(tabId);
		const nonce = this.#nextNonce();
		const create = this.#options.createSession ?? ((options: RpcSessionOptions) => new RpcSession(options));
		const session = create({
			channel: input.channel,
			sessionFile: input.sessionFile,
			...(input.expectedProviderSessionId === undefined ? {} : { expectedProviderSessionId: input.expectedProviderSessionId }),
			acceptProviderIdentity: async (sessionFile, sessionId, previousSessionId) => {
				await this.#options.onEvent(tabId, { type: "identity", sessionFile, sessionId, previousSessionId });
			},
			acceptContinuation: async proof => {
				await this.#options.onEvent(tabId, { type: "identity", sessionFile: proof.toFile, sessionId: proof.toId, continuation: proof });
			},
			cwd: input.cwd,
			hostNonce: nonce,
			...(input.initialSeq === undefined ? {} : { initialSeq: input.initialSeq }),
			...(input.reclaimInput === undefined ? {} : { reclaimInput: input.reclaimInput }),
			...(input.onReady === undefined ? {} : { onReady: input.onReady }),
			...(this.#options.hostTools === undefined ? {} : { hostTools: this.#options.hostTools }),
			...(this.#options.log === undefined ? {} : { log: prefixedLogger(this.#options.log, `tab ${tabId}: `) }),
			...(this.#options.readTodoClearDelay === undefined ? {} : { readTodoClearDelay: () => this.#options.readTodoClearDelay!(tabId, input.cwd) }),
		});
		const conversation: Conversation = {
			tabId,
			nonce,
			kind: "live",
			session,
			unsubscribe: null,
			counter: 0,
			snapshot: null,
			state: null,
			reader: null,
			baselinePending: false,
			cwd: input.cwd,
			title: input.title,
			disposed: false,
		};
		conversation.unsubscribe = session.subscribe(output => this.#onOutput(conversation, output));
		this.#conversations.set(tabId, conversation);
		void session.start();
		return session;
	}

	/**
	 * Show a stopped session's history read-only. Never claims, launches or writes.
	 *
	 * A history that cannot be read is a visible failed state, never a shortened transcript.
	 */
	async showViewOnly(
		tabId: string,
		input: { readonly file: string | null; readonly cwd: string; readonly title: string | null; readonly reason: string; readonly phase?: "view-only" | "blocked" | "resyncing" },
	): Promise<void> {
		this.#drop(tabId);
		const nonce = this.#nextNonce();
		const epoch: ChatEpoch = { nonce, counter: 1 };
		const conversation = this.#staticConversation(tabId, "view-only", nonce, input.cwd, input.title);
		this.#conversations.set(tabId, conversation);
		if (input.file === null) {
			this.#setStaticModel(conversation, epoch, setChatPhase(createChatModel(), input.phase ?? "view-only", null, input.reason));
			this.#broadcastStatic(conversation);
			return;
		}
		const read = this.#options.readViewOnly ?? readViewOnlySnapshot;
		try {
			const { snapshot, reader } = await read(input.file, epoch, input.reason);
			if (conversation.disposed) return;
			conversation.reader = reader;
			const phase = input.phase ?? "view-only";
			conversation.snapshot = { ...snapshot, phase };
			conversation.state = {
				epoch,
				phase,
				code: null,
				sessionId: snapshot.header?.id ?? null,
				cwd: snapshot.header?.cwd ?? input.cwd,
				title: input.title ?? snapshot.header?.title ?? null,
				readOnlyReason: input.reason,
			};
		} catch {
			if (conversation.disposed) return;
			this.#setStaticModel(conversation, epoch, setChatPhase(createChatModel(), "failed", "history-unreadable", "history-unreadable"));
		}
		this.#broadcastStatic(conversation);
	}

	/** Show the banner-only page of a row an earlier build's host owns. */
	showLegacy(tabId: string, input: { readonly cwd: string; readonly title: string | null; readonly reason: string }): void {
		this.#drop(tabId);
		const nonce = this.#nextNonce();
		const epoch: ChatEpoch = { nonce, counter: 1 };
		const conversation = this.#staticConversation(tabId, "legacy", nonce, input.cwd, input.title);
		this.#conversations.set(tabId, conversation);
		this.#setStaticModel(conversation, epoch, setChatPhase(createChatModel(), "legacy", null, input.reason));
		this.#broadcastStatic(conversation);
	}

	/**
	 * Drop a tab's conversation: the session stops reading and its connection closes. The child
	 * process is untouched. Pages stay attached and show nothing until the next conversation.
	 */
	release(tabId: string): void {
		this.#drop(tabId);
	}

	dispose(): void {
		this.#unlistenPending?.();
		for (const tabId of [...this.#conversations.keys()]) this.#drop(tabId);
		this.#pages.clear();
		this.#magicKeywordAnswers.clear();
		this.#magicKeywordReads.clear();
	}

	/**
	 * Attach one route to a tab's conversation and send it the current state and snapshot.
	 * Attaching the same route id again replaces it and re-sends (a reloaded document).
	 */
	attachPage(tabId: string, attached: ChatPage): () => void {
		let pages = this.#pages.get(tabId);
		if (pages === undefined) {
			pages = new Map();
			this.#pages.set(tabId, pages);
		}
		const page = withReadOnlyOverlay(attached);
		pages.set(page.id, page);
		this.resend(tabId, page.id);
		return () => {
			const current = this.#pages.get(tabId);
			if (current?.get(page.id) === page) current.delete(page.id);
			if (current !== undefined && current.size === 0) this.#pages.delete(tabId);
		};
	}

	/** Whether any route is attached to a tab. */
	hasPage(tabId: string): boolean {
		return (this.#pages.get(tabId)?.size ?? 0) > 0;
	}

	/**
	 * Re-send the state and an authoritative snapshot to one route (`omp:ready`, a route ack, a rebind). The code
	 * themes go first and need no conversation: the page colours code from its own theme id, and a page attached
	 * before its conversation exists still needs them.
	 */
	resend(tabId: string, pageId: string): void {
		const page = this.#pages.get(tabId)?.get(pageId);
		if (page === undefined) return;
		this.#postCodeThemes(page);
		this.#postKeyHints(page);
		this.#postLinkRules(page);
		this.#postOperation(tabId, page);
		const conversation = this.#conversations.get(tabId);
		if (conversation === undefined) return;
		const state = this.stateOf(tabId);
		if (state !== null) page.post({ type: "omp:chat-state", ...state });
		const snapshot = conversation.session === null ? conversation.snapshot : conversation.session.snapshot();
		if (snapshot !== null) this.#sendSnapshot(conversation, page, snapshot);
		if (snapshot === null && state !== null) page.post({ type: "omp:chat-display-preferences", epoch: state.epoch, ...this.#displayPreferences() });
	}

	#displayPreferences(): ChatDisplayPreferences {
		return this.#options.readDisplayPreferences?.() ?? { toolCallDetail: "overview", accessibilitySupport: false };
	}

	/** Global configuration changes update every attached route, without replacing chat data. */
	refreshDisplayPreferences(): void {
		const preferences = this.#displayPreferences();
		for (const [tabId, pages] of this.#pages) {
			const state = this.stateOf(tabId);
			if (state !== null) for (const page of pages.values()) page.post({ type: "omp:chat-display-preferences", epoch: state.epoch, ...preferences });
		}
	}

	#postCodeThemes(page: ChatPage): void {
		page.post({ type: "omp:chat-code-theme", themes: [...(this.#options.readCodeThemes?.() ?? [])] });
	}

	#postKeyHints(page: ChatPage): void {
		const keys = this.#options.readKeyHints?.() ?? [];
		if (keys.length > 0) page.post({ type: "omp:chat-keys", keys: [...keys] });
	}

	/** The current rules, an empty list included: a document that outlived a host restart may still hold rules the user has since removed. */
	#postLinkRules(page: ChatPage): void {
		const read = this.#options.readLinkRules;
		if (read !== undefined) page.post({ type: "omp:chat-link-rules", rules: [...read()] });
	}

	/** The latest operation of the tab that a Chat page shows (see {@link PAGE_KINDS}), or `undefined`. */
	#pageOperation(tabId: string): PendingOperation | undefined {
		return this.#options.pending?.get(tabId, kind => PAGE_KINDS[kind] === true);
	}

	/** The tab's page-visible operation (or none) as the message; `ended` says how the last one ended. */
	#operationMessage(tabId: string, ended?: ChatOperationMessage["ended"]): ChatOperationMessage {
		const operation = this.#pageOperation(tabId);
		const shown = operation === undefined ? null
			: { kind: operation.kind, step: operation.step, elapsedMs: this.#options.pending?.elapsedMs(operation) ?? 0, requestId: operation.requestId, still: operation.still };
		return ended === undefined ? { type: "omp:chat-operation", operation: shown } : { type: "omp:chat-operation", operation: shown, ended };
	}

	#postOperation(tabId: string, page: ChatPage): void {
		if (this.#pageOperation(tabId) === undefined) return;
		page.post(this.#operationMessage(tabId));
	}

	#onPendingChange(change: PendingChange): void {
		const pages = this.#pages.get(change.key);
		if (pages === undefined) return;
		const ended = change.ended !== undefined && PAGE_KINDS[change.ended.kind] === true ? change.ended : undefined;
		// An operation no page shows changes nothing a page shows: a rename must not blank the page's pending Resume.
		if (ended === undefined && this.#pageOperation(change.key) === undefined) return;
		const message = this.#operationMessage(change.key, ended);
		for (const page of [...pages.values()]) page.post(message);
	}

	/** A request the host refused on the spot (never started): the page that asked learns it ended, so it does not wait for an answer it already got. */
	#postRefused(tabId: string, origin: ChatPage | null, kind: PendingKind, requestId: string): void {
		origin?.post(this.#operationMessage(tabId, { kind, requestId, status: "refused" }));
	}

	/** The candidate colour themes changed: every attached page of every tab gets them (not epoch-bound). */
	refreshCodeThemes(): void {
		for (const pages of this.#pages.values()) for (const page of pages.values()) this.#postCodeThemes(page);
	}

	/** The effective keys changed: every attached page of every tab gets them (not epoch-bound). */
	refreshKeyHints(): void {
		for (const pages of this.#pages.values()) for (const page of pages.values()) this.#postKeyHints(page);
	}

	/** The link rules changed: every attached page of every tab gets them, an empty list included so the rules of the old setting stop applying (not epoch-bound). */
	refreshLinkRules(): void {
		for (const pages of this.#pages.values()) for (const page of pages.values()) this.#postLinkRules(page);
	}

	/**
	 * Run one page command against the tab's conversation.
	 *
	 * Idempotence is the session's: every mutation carries the page's `requestId` (the rpc
	 * command id is `vsc:<requestId>`), and a repeat returns the first outcome without a second
	 * write on either route. `origin` is the route that asked, which alone is told of a refusal.
	 * Read-only routes may page history or explicitly request admission to Open a view-only
	 * conversation; they may never write to a running session.
	 */
	async handleMessage(tabId: string, message: ChatWebviewMessage, origin: ChatPage | null): Promise<ChatCommandOutcome> {
		// Before every check that refuses a route that cannot write or a tab that has no session: it reads settings and nothing else.
		if (message.type === "omp:chat-magic-keywords-read") return this.#serveMagicKeywords(tabId, origin);
		if (message.type === "omp:chat-form-image-read") return this.#serveFormImage(tabId, message, origin);
		const conversation = this.#conversations.get(tabId);
		if (conversation === undefined) {
			// A stopped session whose conversation was released still shows its Resume button; the
			// request is the extension's to admit (claim checks, one writer), and it reports the outcome.
			if (message.type === "omp:chat-resume") {
				this.#options.onEvent(tabId, { type: "resume-requested", requestId: message.requestId });
				return "accepted";
			}
			if (message.type === "omp:chat-btw-request") this.#answerBtw(origin, message, { status: "refused", reason: "not-live" });
			return "ignored";
		}
		if (message.type === "omp:chat-prompt" || message.type === "omp:chat-steer" || message.type === "omp:chat-follow-up") {
			const kind = nativeSettingsCommand(message.text);
			if (kind !== null) {
				const key = `${tabId}:${message.requestId}`;
				const previous = this.#settingsRequests.get(key);
				if (previous) return previous;
				const operation = (async (): Promise<ChatCommandOutcome> => {
					if (!this.#options.openSettings) { this.#tell(conversation, origin, "Native OMP settings are unavailable in this host."); return "refused"; }
					try { await this.#options.openSettings(kind, tabId); return "accepted"; }
					catch (error) { this.#tell(conversation, origin, error instanceof SettingsRefusal || error instanceof OmpUnavailableError ? error.message : "Could not open native OMP settings."); return "refused"; }
				})();
				this.#settingsRequests.set(key, operation);
				if (this.#settingsRequests.size > 128) this.#settingsRequests.delete(this.#settingsRequests.keys().next().value!);
				return operation;
			}
		}
		// A session that is not running — a view-only history or one whose process stopped — has an
		// explicit Resume that requests the extension's claim-and-launch admission. It grants no
		// authority over a running session, so it is not gated on the route being writable.
		const phase = this.stateOf(tabId)?.phase ?? null;
		const resuming = message.type === "omp:chat-resume" && (phase === "view-only" || phase === "stopped");
		const readOnly = origin?.readOnlyReason?.() ?? null;
		if (readOnly !== null && message.type !== "omp:chat-load-older" && message.type !== "omp:chat-subagent-read" && !resuming) {
			if (message.type === "omp:chat-queue-remove") this.#failQueueRemove(message, origin);
			if (message.type === "omp:chat-btw-request") this.#answerBtw(origin, message, { status: "refused", reason: "not-live" });
			if (message.type === "omp:chat-navigate") this.#answerNavigate(origin, message.requestId, { status: "refused", reason: "not-live" });
			this.#tell(conversation, origin, readOnly);
			return "refused";
		}
		if (message.type === "omp:chat-resume") {
			if (!resuming) {
				// Never silent: a request that cannot resume says why.
				this.#tell(conversation, origin, phase === "live" || phase === "starting" || phase === "attaching" || phase === "resyncing"
					? CHAT_ALREADY_RUNNING_SENTENCE
					: this.stateOf(tabId)?.readOnlyReason ?? CHAT_NOT_LIVE_SENTENCE);
				this.#postRefused(tabId, origin, "resume", message.requestId);
				return "refused";
			}
			this.#options.onEvent(tabId, { type: "resume-requested", requestId: message.requestId });
			return "accepted";
		}
		if (message.type === "omp:chat-load-older") {
			await this.#serveLoadOlder(conversation, message.beforeId, origin);
			return "accepted";
		}
		if (message.type === "omp:chat-subagent-read") {
			await this.#serveSubagent(conversation, message, origin);
			return "accepted";
		}
		const session = conversation.session;
		if (message.type === "omp:chat-restart") {
			if (session === null || !session.restartOffered || session.epoch.nonce !== message.epoch.nonce) {
				this.#tell(conversation, origin, "Restart is offered only while this session's current OMP process does not answer or no longer serves this conversation.");
				this.#postRefused(tabId, origin, "restart", message.requestId);
				return "refused";
			}
			this.#options.onEvent(tabId, { type: "restart-requested", nativeNonce: message.epoch.nonce, requestId: message.requestId });
			return "accepted";
		}
		if (session === null) {
			if (message.type === "omp:chat-queue-remove") this.#failQueueRemove(message, origin);
			if (message.type === "omp:chat-btw-request") this.#answerBtw(origin, message, { status: "refused", reason: "not-live" });
			if (message.type === "omp:chat-navigate") this.#answerNavigate(origin, message.requestId, { status: "refused", reason: "not-live" });
			this.#tell(conversation, origin, CHAT_NOT_LIVE_SENTENCE);
			return "refused";
		}
		if (message.type === "omp:chat-prompt" || message.type === "omp:chat-steer" || message.type === "omp:chat-follow-up") {
			const btw = btwCommand(message.text);
			if (btw !== null) return this.#serveBtwCommand(conversation, session, origin, `${tabId}:${message.requestId}`, btw.question, message.images !== undefined && message.images.length > 0);
			const desk = deskSessionCommand(message.text);
			if (desk !== null) return this.#serveDeskCommand(conversation, session, origin, `${tabId}:${message.requestId}`, desk);
			// An identity-changing builtin keeps its own refusal (the session's); every other TUI-only builtin is answered here.
			const command = classifySlashInput(message.text, session.model.commands).denied ? null : tuiOnlyCommand(message.text, this.#options.slashRegistry?.() ?? null, session.model.commands);
			if (command !== null) return this.#serveTuiCommand(conversation, origin, `${tabId}:${message.requestId}`, command);
		}
		switch (message.type) {
			case "omp:chat-prompt":
				return this.#settle(conversation, origin, await session.prompt({ requestId: message.requestId, text: message.text, ...(message.images === undefined ? {} : { images: message.images }) }));
			case "omp:chat-steer":
				return this.#settle(conversation, origin, await session.steer({ requestId: message.requestId, text: message.text, ...(message.images === undefined ? {} : { images: message.images }) }));
			case "omp:chat-follow-up":
				return this.#settle(conversation, origin, await session.followUp({ requestId: message.requestId, text: message.text, ...(message.images === undefined ? {} : { images: message.images }) }));
			case "omp:chat-abort": {
				const epoch = session.epoch;
				const outcome = await session.abortAndRestore(message.requestId, { takeBack: message.takeBack === true });
				if (conversation.disposed) return "ignored";
				this.#answerAbort(origin, epoch, message.requestId, outcome);
				return this.#settle(conversation, origin, outcome.status === "accepted" ? { status: "accepted", agentInvoked: null } : outcome);
			}
			case "omp:chat-queue-remove":
				return await this.#serveQueueRemove(conversation, session, message, origin);
			case "omp:chat-btw-request":
				return await this.#serveBtwRequest(session, message, origin, `${tabId}:${message.requestId}`);
			case "omp:chat-ui-response":
				return (await session.respondUi(message.response)) ? "accepted" : "refused";
			case "omp:chat-reconnect":
				if (session.reconnect() === "refused") {
					this.#tell(conversation, origin, CHAT_NOT_LIVE_SENTENCE);
					return "refused";
				}
				return "accepted";
			case "omp:chat-navigate": {
				const outcome = await this.navigate(tabId, { requestId: message.requestId, kind: message.kind, targetId: message.targetId, expectedLeafId: message.expectedLeafId, summarize: message.summarize }, origin);
				return outcome.status === "done" ? "accepted" : outcome.status;
			}
		}
	}

	/**
	 * Answer `omp:chat-magic-keywords-read` to the asking page alone. A read-only query about OMP's settings, not about the session: it is
	 * served on every route (a detail tab, a view-only history, a tab with no live conversation) and writes nothing. One read per tab,
	 * folder and profile is in flight at a time and every page that asked meanwhile waits for it; an answer is reused for
	 * {@link MAGIC_KEYWORDS_REUSE_MS}. A read that cannot be made or fails answers nothing, so the page keeps what it has.
	 */
	async #serveMagicKeywords(tabId: string, origin: ChatPage | null): Promise<ChatCommandOutcome> {
		const read = this.#options.readMagicKeywords;
		if (origin === null) return "ignored";
		if (read === undefined) {
			this.#options.log?.debug(`tab ${tabId}: the magic keywords were asked for but this host cannot read them`);
			return "ignored";
		}
		const cwd = this.#conversations.get(tabId)?.cwd;
		const profile = this.#options.profileOf?.(tabId) ?? null;
		const clock = this.#options.now ?? Date.now;
		const now = clock();
		let keywords: readonly MagicKeywordId[] | null;
		const reusable = this.#magicKeywordAnswers.get(tabId);
		const inFlight = this.#magicKeywordReads.get(tabId);
		if (reusable !== undefined && reusable.cwd === cwd && reusable.profile === profile && now - reusable.at < MAGIC_KEYWORDS_REUSE_MS) {
			keywords = reusable.keywords;
		} else if (inFlight !== undefined && inFlight.cwd === cwd && inFlight.profile === profile) {
			keywords = await inFlight.read;
		} else {
			const started = (async (): Promise<readonly MagicKeywordId[] | null> => {
				try {
					return await read(tabId, cwd, profile);
				} catch (error) {
					this.#options.log?.debug(`tab ${tabId}: the magic keywords could not be read (${error instanceof Error ? error.message : "unknown error"})`);
					return null;
				}
			})();
			const entry = { cwd, profile, read: started };
			this.#magicKeywordReads.set(tabId, entry);
			let current: boolean;
			try {
				keywords = await started;
			} finally {
				// Still the tab's read: not replaced by a read of another folder or profile, not dropped with its conversation.
				current = this.#magicKeywordReads.get(tabId) === entry;
				if (current) this.#magicKeywordReads.delete(tabId);
			}
			if (keywords !== null && current) {
				const at = clock();
				for (const [key, answer] of this.#magicKeywordAnswers) if (at - answer.at >= MAGIC_KEYWORDS_REUSE_MS) this.#magicKeywordAnswers.delete(key);
				this.#magicKeywordAnswers.set(tabId, { cwd, profile, at, keywords });
			}
		}
		if (keywords === null) {
			this.#options.log?.debug(`tab ${tabId}: the magic keywords are unknown; the page keeps what it has`);
			return "ignored";
		}
		origin.post({ type: "omp:chat-magic-keywords", keywords: [...keywords] });
		return "accepted";
	}

	/**
	 * Answer `omp:chat-form-image-read` to the asking page alone, always: a read that cannot be served (no conversation, no live session, a form
	 * that is not pending, a source the form does not hold) is answered `not an image of this form`, because an unanswered read would keep one of
	 * the page's four slots for good. Read-only and served on every route; it writes nothing and takes no writer authority. The log names the
	 * fixed reason only, never the source or a path.
	 */
	async #serveFormImage(tabId: string, message: ChatFormImageReadMessage, origin: ChatPage | null): Promise<ChatCommandOutcome> {
		if (origin === null) return "ignored";
		const loader = this.#formLoader(tabId, message.formId);
		const result: FormImageResult = loader === null ? { ok: false, reason: "not an image of this form" } : await loader.read(message.src);
		const { requestId, formId } = message;
		const reply: ChatFormImageMessage = result.ok
			? { type: "omp:chat-form-image", requestId, formId, ok: true, dataUri: result.dataUri }
			: { type: "omp:chat-form-image", requestId, formId, ok: false, reason: result.reason };
		let reason: ChatFormImageReason | null = result.ok ? null : result.reason;
		// The bridge route refuses a reply over its frame ceiling: the page is told so, never sent a fragmented picture.
		if (origin.post(reply) === "too-large") {
			origin.post({ type: "omp:chat-form-image", requestId, formId, ok: false, reason: FORM_IMAGE_TOO_LARGE_REASON });
			reason = FORM_IMAGE_TOO_LARGE_REASON;
		}
		if (reason !== null) this.#options.log?.debug(`tab ${tabId}: a form picture was not served (${reason})`);
		return "accepted";
	}

	/** The loader of the pending `form` dialog `formId` of the tab's live conversation, made on first use; `null` when there is none. */
	#formLoader(tabId: string, formId: string): FormImageLoader | null {
		const conversation = this.#conversations.get(tabId);
		const session = conversation?.session ?? null;
		// A conversation that is not live has no form to read pictures for.
		if (conversation === undefined || session === null || session.phase !== "live") return null;
		// What is no longer pending was answered or withdrawn: its results are freed even when no cancel reached this runtime.
		for (const id of [...(this.#formImages.get(tabId)?.keys() ?? [])]) if (pendingForm(session, id) === null) this.#closeForm(tabId, id);
		const html = pendingForm(session, formId);
		if (html === null) return null;
		const entry = this.#formEntry(tabId, formId, html);
		entry.loader ??= createFormImageLoader({ ...this.#options.formImages, sources: entry.sources, workingDirectory: session.model.header?.cwd ?? conversation.cwd });
		return entry.loader;
	}

	/** The tab's record of a pending form: its picture sources, scanned once from `html` when the form is first seen. */
	#formEntry(tabId: string, formId: string, html: string): { readonly html: string; readonly sources: readonly string[]; loader: FormImageLoader | null } {
		let forms = this.#formImages.get(tabId);
		const known = forms?.get(formId);
		if (known !== undefined && known.html === html) return known;
		if (known !== undefined) this.#closeForm(tabId, formId);
		if (forms === undefined) {
			forms = new Map();
			this.#formImages.set(tabId, forms);
		}
		const entry = { html, sources: formImageSources(html), loader: null as FormImageLoader | null };
		forms.set(formId, entry);
		return entry;
	}

	/** The form was answered or withdrawn: its loader is disposed and its results freed. */
	#closeForm(tabId: string, formId: string): void {
		const forms = this.#formImages.get(tabId);
		forms?.get(formId)?.loader?.dispose();
		forms?.delete(formId);
		if (forms?.size === 0) this.#formImages.delete(tabId);
	}

	#closeForms(tabId: string): void {
		for (const entry of this.#formImages.get(tabId)?.values() ?? []) entry.loader?.dispose();
		this.#formImages.delete(tabId);
	}

	#nextNonce(): string {
		this.#generation += 1;
		return `${this.#options.hostNonce}-${this.#generation}`;
	}

	#staticConversation(
		tabId: string,
		kind: "view-only" | "legacy",
		nonce: string,
		cwd: string,
		title: string | null,
	): Conversation {
		return {
			tabId,
			nonce,
			kind,
			session: null,
			unsubscribe: null,
			counter: 1,
			snapshot: null,
			state: null,
			reader: null,
			baselinePending: false,
			cwd,
			title,
			disposed: false,
		};
	}

	#setStaticModel(conversation: Conversation, epoch: ChatEpoch, model: ChatModel): void {
		conversation.snapshot = snapshotOf(model, epoch);
		conversation.state = {
			epoch,
			phase: model.phase,
			code: model.code,
			sessionId: null,
			cwd: conversation.cwd,
			title: conversation.title,
			readOnlyReason: model.readOnlyReason,
		};
	}

	#broadcastStatic(conversation: Conversation): void {
		const pages = this.#pages.get(conversation.tabId);
		if (pages === undefined) return;
		for (const page of [...pages.values()]) this.resend(conversation.tabId, page.id);
		if (conversation.state !== null) this.#options.onEvent(conversation.tabId, { type: "state", payload: conversation.state });
	}

	#drop(tabId: string): void {
		// A replaced conversation never reuses the answer of the old one, nor joins its read in flight.
		this.#magicKeywordAnswers.delete(tabId);
		this.#magicKeywordReads.delete(tabId);
		this.#closeForms(tabId);
		const existing = this.#conversations.get(tabId);
		if (existing === undefined) return;
		existing.disposed = true;
		existing.unsubscribe?.();
		existing.session?.dispose();
		this.#conversations.delete(tabId);
	}

	#onOutput(conversation: Conversation, output: RpcSessionOutput): void {
		if (conversation.disposed) return;
		const tabId = conversation.tabId;
		switch (output.type) {
			case "state":
				this.#broadcast(conversation, { type: "omp:chat-state", ...output.payload });
				this.#broadcast(conversation, { type: "omp:chat-display-preferences", epoch: output.payload.epoch, ...this.#displayPreferences() });
				this.#options.onEvent(tabId, { type: "state", payload: output.payload });
				return;
			case "snapshot":
				if (output.baseline) conversation.baselinePending = true;
				for (const page of this.#pageList(tabId)) this.#sendSnapshot(conversation, page, output.payload);
				return;
			case "event":
				this.#broadcastEvent(conversation, { type: "omp:chat-event", epoch: output.epoch, frame: output.frame });
				if (output.frame.type === "agent_end") this.#options.onEvent(tabId, { type: "turn-ended" });
				if (output.frame.type === "session_info_update" && typeof output.frame.title === "string") {
					this.#options.onEvent(tabId, { type: "title", sessionId: conversation.session?.sessionId ?? null, title: output.frame.title });
				}
				if (output.frame.type === "available_commands_update") this.#options.onEvent(tabId, { type: "catalogue" });
				return;
			case "entries":
				this.#broadcast(conversation, { type: "omp:chat-entries", ...output.payload });
				return;
			case "btw": {
				const { output: item } = output;
				// Posted directly, never through `#deliver`: a too-large answer there is another snapshot, which carries the same records.
				const message: ChatBtwHostMessage = item.kind === "records"
					? { type: "omp:chat-btw", epoch: output.epoch, records: [...item.records], replace: item.replace, ...(item.omitted > 0 ? { omitted: item.omitted } : {}), ...(item.show === undefined ? {} : { show: item.show }) }
					: { type: "omp:chat-btw-delta", epoch: output.epoch, recordId: item.recordId, at: item.at, delta: item.delta };
				for (const page of this.#pageList(tabId)) page.post(message);
				return;
			}
			case "ui-request":
				// The form's picture sources are scanned once, when it is seen, and kept here beside it, never in the request itself.
				if (output.request.method === "form") this.#formEntry(tabId, output.request.id, output.request.html);
				this.#broadcast(conversation, { type: "omp:chat-ui-request", epoch: output.epoch, request: output.request });
				return;
			case "ui-cancel":
				// Answered by the page or withdrawn by OMP: the form's results are freed.
				this.#closeForm(tabId, output.targetId);
				this.#broadcast(conversation, { type: "omp:chat-ui-cancel", epoch: output.epoch, targetId: output.targetId });
				return;
			case "open-url":
				this.#options.onEvent(tabId, {
					type: "open-url",
					url: output.url,
					...(output.launchUrl === undefined ? {} : { launchUrl: output.launchUrl }),
					...(output.instructions === undefined ? {} : { instructions: output.instructions }),
				});
				return;
			case "identity":
				this.#options.onEvent(tabId, { type: "identity", sessionFile: output.sessionFile, sessionId: output.sessionId, ...(output.previousSessionId === undefined ? {} : { previousSessionId: output.previousSessionId }), ...(output.continuation === undefined ? {} : { continuation: output.continuation }) });
				return;
			case "prompt-lost":
				this.#tellAll(conversation, CHAT_PROMPT_LOST_SENTENCE);
				return;
			case "prompt-failed": {
				// The route that cannot carry the images gets the text and the count of what must be attached again.
				const base = {
					type: "omp:chat-prompt-failed" as const,
					requestId: output.requestId,
					text: output.text.slice(0, MAX_CHAT_TEXT_LENGTH),
					...(output.error === null ? {} : { error: output.error.message, ...(output.error.retryable ? { retryable: true as const } : {}) }),
				};
				const images = output.images.slice(0, MAX_ATTACH_ITEMS).map(image => ({ type: image.type, mimeType: image.mimeType, data: image.data }));
				const unavailable = output.images.length - images.length;
				for (const page of this.#pageList(tabId)) {
					if (page.post({ ...base, ...(images.length > 0 ? { images } : {}), ...(unavailable > 0 ? { unavailableImages: unavailable } : {}) }) !== "too-large") continue;
					page.post({ ...base, ...(output.images.length > 0 ? { unavailableImages: output.images.length } : {}) });
				}
				return;
			}
			case "late-response":
				return;
			case "prompt-result":
				return;
			case "recovery":
				this.#options.onEvent(tabId, { type: "recovery", reason: output.reason });
				return;
			case "extension-error":
				this.#options.onEvent(tabId, { type: "extension-error", message: output.message });
				return;
			case "model": {
				const baseline = conversation.baselinePending;
				conversation.baselinePending = false;
				this.#options.onEvent(tabId, { type: "activity", activity: activityOfModel(output.model), baseline });
				return;
			}
		}
	}

	#pageList(tabId: string): ChatPage[] {
		return [...(this.#pages.get(tabId)?.values() ?? [])];
	}

	#broadcast(conversation: Conversation, message: ChatHostMessage): void {
		for (const page of this.#pageList(conversation.tabId)) this.#deliver(conversation, page, message);
	}

	#broadcastEvent(conversation: Conversation, message: ChatHostMessage): void {
		this.#broadcast(conversation, message);
	}

	#deliver(conversation: Conversation, page: ChatPage, message: ChatHostMessage): void {
		const result = page.post(message);
		if (result !== "too-large") return;
		// A message the route cannot carry is replaced by an authoritative snapshot in chunks
		// that fit: the page never misses the state the message would have changed.
		const snapshot = conversation.session === null ? conversation.snapshot : conversation.session.snapshot();
		if (snapshot !== null) this.#sendSnapshot(conversation, page, snapshot);
	}

	#sendSnapshot(conversation: Conversation, page: ChatPage, payload: ChatSnapshotPayload): void {
		const snapshotId = (this.#options.newSnapshotId ?? defaultSnapshotId)();
		const split =
			page.maxChunkBytes === undefined
				? splitChatSnapshot(payload, snapshotId)
				: splitChatSnapshot(payload, snapshotId, page.maxChunkBytes);
		// The side-question history follows every snapshot (a snapshot resets the page's store), after the messages the page needs first.
		// It is part of this delivery, not a separate post, so a bridge that streams the snapshot keeps its order; it never re-enters
		// `#deliver`, whose too-large answer is another snapshot.
		const btw = this.#btwReplace(conversation, payload.epoch);
		if (page.postSnapshot !== undefined) {
			const preferences = this.#displayPreferences();
			page.postSnapshot((function* () {
				yield split.snapshot;
				yield* split.chunks;
				yield { type: "omp:chat-display-preferences", epoch: payload.epoch, ...preferences };
				if (btw !== null) yield btw;
			})());
			return;
		}
		if (page.post(split.snapshot) !== "sent") return;
		for (const chunk of split.chunks) {
			if (page.post(chunk) !== "sent") return;
		}
		page.post({ type: "omp:chat-display-preferences", epoch: payload.epoch, ...this.#displayPreferences() });
		if (btw !== null) page.post(btw);
	}

	async #serveLoadOlder(conversation: Conversation, beforeId: string, origin: ChatPage | null): Promise<void> {
		let older: ChatOlderPayload | null = null;
		if (conversation.session !== null) {
			older = await conversation.session.loadOlder(beforeId);
		} else if (conversation.reader !== null && conversation.snapshot !== null) {
			try {
				const result = await conversation.reader.loadOlder(beforeId);
				older = {
					epoch: conversation.snapshot.epoch,
					entries: result.entries,
					olderCount: result.olderCount,
				};
			} catch {
				older = null;
			}
		}
		if (conversation.disposed || origin === null) return;
		if (older !== null) {
			this.#deliver(conversation, origin, { type: "omp:chat-older", ...older });
			return;
		}
		// The rows above could not be served: the page's window is out of step with the
		// file, so it is reset to an authoritative snapshot instead of left stuck.
		const snapshot = conversation.session === null ? conversation.snapshot : conversation.session.snapshot();
		if (snapshot !== null) this.#sendSnapshot(conversation, origin, snapshot);
	}

	async #serveSubagent(conversation: Conversation, request: ChatSubagentRequestMessage, origin: ChatPage | null): Promise<void> {
		if (origin === null) return;
		const session = conversation.session;
		const epoch = session?.epoch ?? conversation.snapshot?.epoch ?? null;
		let page: SubagentTranscriptPage = { status: "unavailable", reason: "not-live" };
		if (!sameEpoch(epoch, request.epoch)) page = { status: "unavailable", reason: "changed" };
		else if (session !== null) page = await session.subagentMessages(request.subagentId, request.fromByte, request.beforeId);
		if (conversation.disposed) return;
		const chars = Math.max(1, Math.min(SUBAGENT_CHUNK_CHARS, Math.floor(((origin.maxChunkBytes ?? 256 * 1024) - 2048) / 6)));
		let text = JSON.stringify(page);
		if (Math.ceil(text.length / chars) > 1024) text = JSON.stringify({ status: "unavailable", reason: "read-failed" });
		const chunks = Math.max(1, Math.ceil(text.length / chars));
		for (let index = 0; index < chunks; index += 1) {
			if (origin.post({ type: "omp:chat-subagent-chunk", epoch: request.epoch, requestId: request.requestId, subagentId: request.subagentId, index, chunks, text: text.slice(index * chars, (index + 1) * chars) }) !== "sent") return;
		}
	}

	/**
	 * Take queued messages out of OMP's queues for the page that asked and answer that page — only it — with one
	 * entry per item, by request index (the result repeats no message text, so it stays small on every route).
	 * The answer carries the request's own epoch and the page matches it by request id: an epoch that moved
	 * while the command ran (any reconcile does that) never makes the page discard a removal OMP confirmed.
	 * An oversized answer is resent without its images, flagged; when the asking route cannot take it at all
	 * the command is reported `unconfirmed` (logged by the extension), never `accepted`.
	 */
	async #serveQueueRemove(conversation: Conversation, session: RpcSession, message: ChatQueueRemoveMessage, origin: ChatPage | null): Promise<ChatCommandOutcome> {
		if (!sameEpoch(session.epoch, message.epoch)) {
			this.#failQueueRemove(message, origin);
			return "ignored";
		}
		const outcome = message.purpose === "promote" ? await session.promoteQueued(message.requestId, message.items) : await session.removeQueued(message.requestId, message.items);
		if (conversation.disposed) return "ignored";
		if (outcome.status === "refused") {
			const settled = this.#settle(conversation, origin, { status: "refused", reason: outcome.reason });
			this.#failQueueRemove(message, origin);
			return settled;
		}
		const results = outcome.removals.map((removal): ChatQueueResultEntry => {
			if (removal.status !== "removed") return { status: removal.status };
			if (message.purpose !== "edit") return { status: "removed" };
			return {
				status: "removed",
				...(removal.images.length > 0 ? { images: removal.images.map(image => ({ type: image.type, mimeType: image.mimeType, data: image.data })) } : {}),
				...(removal.imagesDropped ? { imagesDropped: true as const } : {}),
			};
		});
		const delivered = this.#answerQueueRemove(message, origin, results);
		if (!delivered || results.some(result => result.status === "unknown")) return "unconfirmed";
		return "accepted";
	}

	/** Every item of a removal that never reached OMP: still queued, said so to the page that asked. */
	#failQueueRemove(message: ChatQueueRemoveMessage, origin: ChatPage | null): void {
		this.#answerQueueRemove(message, origin, message.items.map((): ChatQueueResultEntry => ({ status: "failed" })));
	}

	/** The answer to one panel request of `/btw`, to the page that asked, by request id: a gate that refused it never leaves the panel waiting. */
	#answerBtw(origin: ChatPage | null, request: ChatBtwRequestMessage, result: { status: "accepted" } | { status: "refused"; reason: BtwRefusal }): void {
		origin?.post({ type: "omp:chat-btw-result", epoch: request.epoch, requestId: request.requestId, ...result });
	}

	/** The side-question history as one `replace` message for a page that got a snapshot, or `null` before OMP's history was read (§6 of the design). */
	#btwReplace(conversation: Conversation, epoch: ChatEpoch): ChatBtwMessage | null {
		const btw = conversation.session?.btw;
		if (btw === undefined || !btw.loaded) return null;
		const { records, omitted } = btw.snapshot();
		return { type: "omp:chat-btw", epoch, records: [...records], replace: true, ...(omitted > 0 ? { omitted } : {}) };
	}

	/**
	 * A `/btw` typed in the composer (the text path of `prompt`, `steer` and `follow_up`): never sent to OMP as a prompt. A question is asked as a
	 * side question and answered `explained` (the panel shows the answer); without one the history opens. A refusal keeps the draft.
	 */
	#serveBtwCommand(conversation: Conversation, session: RpcSession, origin: ChatPage | null, key: string, question: string, hasImages: boolean): Promise<ChatCommandOutcome> {
		const previous = this.#settingsRequests.get(key);
		if (previous) return previous;
		const operation = (async (): Promise<ChatCommandOutcome> => {
			if (question.length === 0) {
				const loaded = await session.btw.history(true);
				if (loaded.status === "refused") {
					this.#tell(conversation, origin, BTW_REFUSALS[loaded.reason]);
					return "refused";
				}
				return "explained";
			}
			const early: BtwRefusal | null = hasImages ? "images" : question.length > MAX_BTW_QUESTION_CHARS ? "too-long" : null;
			const asked = early === null ? await session.btw.ask(question) : { status: "refused" as const, reason: early };
			if (asked.status === "refused") {
				this.#tell(conversation, origin, BTW_REFUSALS[asked.reason]);
				return "refused";
			}
			return "explained";
		})();
		this.#settingsRequests.set(key, operation);
		if (this.#settingsRequests.size > 128) this.#settingsRequests.delete(this.#settingsRequests.keys().next().value!);
		return operation;
	}

	/** A panel request: ask (a follow-up when it names a topic), cancel, or read the history. Answered once per request id, whatever happens. */
	#serveBtwRequest(session: RpcSession, request: ChatBtwRequestMessage, origin: ChatPage | null, key: string): Promise<ChatCommandOutcome> {
		const previous = this.#settingsRequests.get(key);
		if (previous) return previous;
		const operation = (async (): Promise<ChatCommandOutcome> => {
			if (!sameEpoch(session.epoch, request.epoch)) {
				this.#answerBtw(origin, request, { status: "refused", reason: "not-live" });
				return "ignored";
			}
			if (request.op === "cancel") {
				await session.btw.cancel(request.recordId);
				this.#answerBtw(origin, request, { status: "accepted" });
				return "accepted";
			}
			const result = request.op === "ask" ? await session.btw.ask(request.question ?? "", request.recordId) : await session.btw.history();
			if (result.status === "refused") {
				this.#answerBtw(origin, request, { status: "refused", reason: result.reason });
				return "refused";
			}
			this.#answerBtw(origin, request, { status: "accepted" });
			return "accepted";
		})();
		this.#settingsRequests.set(key, operation);
		if (this.#settingsRequests.size > 128) this.#settingsRequests.delete(this.#settingsRequests.keys().next().value!);
		return operation;
	}

	#answerQueueRemove(message: ChatQueueRemoveMessage, origin: ChatPage | null, results: ChatQueueResultEntry[]): boolean {
		if (origin === null) return false;
		const answer = (list: ChatQueueResultEntry[]): ChatHostMessage => ({ type: "omp:chat-queue-result", epoch: message.epoch, requestId: message.requestId, purpose: message.purpose, results: list });
		let sent = origin.post(answer(results));
		if (sent === "too-large") {
			const stripped = results.map((result): ChatQueueResultEntry => (result.status === "removed" && result.images !== undefined ? { status: "removed", imagesDropped: true } : result));
			sent = origin.post(answer(stripped));
		}
		return sent === "sent";
	}

	/**
	 * Run one in-place navigation (ADR-0051) for a page or the command palette. The answer goes to the page that
	 * asked. A navigation without a page (the command palette) needs a writable route showing the tab — the same gate
	 * a page's own request passes in `handleMessage` — and is told to every writable route, so the controlling
	 * editor's composer receives a rewound prompt; read-only routes see the result in the transcript only.
	 */
	async navigate(tabId: string, request: NavigateRequest, origin: ChatPage | null): Promise<NavigateOutcome> {
		const conversation = this.#conversations.get(tabId);
		const session = conversation?.kind === "live" ? conversation.session : null;
		const routes = origin === null ? this.#pageList(tabId).filter(page => (page.readOnlyReason?.() ?? null) === null) : [origin];
		const outcome: NavigateOutcome = session === null || conversation === undefined
			? { status: "refused", reason: "not-live" }
			: routes.length === 0 ? { status: "refused", reason: "not-owner" } : await session.navigate(request);
		if (conversation === undefined || conversation.disposed) return outcome;
		for (const page of routes) this.#answerNavigate(page, request.requestId, outcome);
		return outcome;
	}

	/** The outcome for one route; a draft the route cannot carry is resent without its images, flagged. */
	#answerNavigate(origin: ChatPage | null, requestId: string, outcome: NavigateOutcome): void {
		if (origin === null) return;
		if (outcome.status !== "done") {
			origin.post({ type: "omp:chat-navigate-result", requestId, status: outcome.status, ...(outcome.status === "refused" ? { reason: outcome.reason } : {}) });
			return;
		}
		const base: ChatNavigateResultMessage = { type: "omp:chat-navigate-result", requestId, status: "done", kind: outcome.kind, summarized: outcome.summarized, ...(outcome.raced ? { raced: true as const } : {}) };
		const draft = outcome.draft;
		if (draft === null) { origin.post(base); return; }
		const text = draft.text.slice(0, MAX_CHAT_TEXT_LENGTH);
		const full: ChatNavigateResultMessage = { ...base, draft: { text, images: draft.images.slice(0, MAX_ATTACH_ITEMS).map(image => ({ type: image.type, mimeType: image.mimeType, data: image.data })), unavailableImages: draft.unavailableImages + Math.max(0, draft.images.length - MAX_ATTACH_ITEMS) } };
		if (origin.post(full) !== "too-large") return;
		origin.post({ ...base, draft: { text, images: [], unavailableImages: draft.unavailableImages + draft.images.length } });
	}

	/**
	 * Tell the route that stopped the turn what `abort_and_restore_queue` handed back, so its composer can put the
	 * withdrawn messages into the draft, and the message the Stop took back out of the conversation (ADR-0082). An
	 * answer the route cannot carry is resent without images, then with an oldest-first prefix of the queued texts,
	 * flagged either way: withdrawn text is never dropped silently, and the taken-back message is never dropped at all.
	 */
	#answerAbort(origin: ChatPage | null, epoch: ChatEpoch, requestId: string, outcome: AbortRestoreOutcome): void {
		if (origin === null) return;
		const base = { type: "omp:chat-abort-result" as const, epoch, requestId };
		if (outcome.status !== "accepted") { origin.post({ ...base, status: outcome.status, entries: [] }); return; }
		const { restored, withdrawal } = outcome;
		const draft = (images: boolean): Pick<ChatAbortResultMessage, "withdrawn" | "kept"> => {
			if (withdrawal === undefined) return {};
			if (withdrawal.status === "kept") return { kept: true };
			const carried = images ? withdrawal.images.slice(0, MAX_ATTACH_ITEMS).map(image => ({ type: image.type, mimeType: image.mimeType, data: image.data })) : [];
			const unavailable = withdrawal.images.length - carried.length;
			return { withdrawn: { text: withdrawal.text.slice(0, MAX_CHAT_TEXT_LENGTH), ...(carried.length > 0 ? { images: carried } : {}), ...(unavailable > 0 ? { unavailableImages: unavailable } : {}), ...(withdrawal.unconfirmed ? { unconfirmed: true as const } : {}) } };
		};
		const answer = (entries: ChatAbortResultMessage["entries"], imagesDropped: boolean, truncated: boolean, images: boolean): ChatAbortResultMessage =>
			({ ...base, status: "accepted", entries, ...(imagesDropped ? { imagesDropped: true as const } : {}), ...(truncated ? { truncated: true as const } : {}), ...draft(images) });
		const clipped = restored.entries.some(entry => entry.text.length > MAX_CHAT_TEXT_LENGTH);
		const full = restored.entries.map(entry => ({ text: entry.text.slice(0, MAX_CHAT_TEXT_LENGTH), ...(entry.images.length > 0 ? { images: entry.images.map(image => ({ type: image.type, mimeType: image.mimeType, data: image.data })) } : {}) }));
		if (origin.post(answer(full, restored.imagesDropped, restored.truncated || clipped, true)) !== "too-large") return;
		const texts = full.map(entry => ({ text: entry.text }));
		const imagesDropped = restored.imagesDropped || restored.entries.some(entry => entry.images.length > 0);
		for (let count = texts.length; count >= 0; count = count === 0 ? -1 : Math.floor(count / 2)) {
			if (origin.post(answer(texts.slice(0, count), imagesDropped, restored.truncated || clipped || count < texts.length, false)) !== "too-large") return;
		}
	}

	/**
	 * `/clear`, `/new` and `/delete` typed into Chat (ADR-0059): never sent to OMP. `/clear` runs the in-place reset
	 * through the live session; the other two run their Desk action, `/new` only while no response runs. Once per request.
	 * Every outcome is `explained`: nothing reached OMP as a prompt, so the composer starts no turn state.
	 */
	#serveDeskCommand(conversation: Conversation, session: RpcSession, origin: ChatPage | null, key: string, request: { command: DeskSessionCommand; hasArguments: boolean }): Promise<ChatCommandOutcome> {
		const previous = this.#settingsRequests.get(key);
		if (previous) return previous;
		const operation = (async (): Promise<ChatCommandOutcome> => {
			const { command } = request;
			if (request.hasArguments) {
				this.#tell(conversation, origin, command === "clear" ? CLEAR_REFUSAL_SENTENCES.arguments : command === "fork" ? FORK_ARGUMENTS_SENTENCE : DESK_COMMAND_ARGUMENTS_SENTENCE);
				return "explained";
			}
			// Another Desk command ends a clear that is waiting for OMP; `/clear` itself is answered by the session.
			if (command !== "clear" && command !== "fork") session.cancelDeferredClear();
			if (command === "clear") {
				const started = await this.#startClear(conversation, session);
				if (started.later !== null) {
					// The clear waits for OMP to be ready. The composer is released now; every route is told the outcome when it comes.
					void started.later.then(later => { if (!conversation.disposed) this.#tellAll(conversation, later.text); });
					return "explained";
				}
				this.#tell(conversation, origin, started.text);
				return "explained";
			}
			if (command === "fork") {
				const source = await this.#forkSource(session);
				if (source.status === "refused") {
					this.#tell(conversation, origin, FORK_REFUSAL_SENTENCES[source.reason]);
					return "explained";
				}
				const open = this.#options.runDeskAction;
				if (open === undefined) {
					this.#tell(conversation, origin, DESK_COMMAND_UNAVAILABLE_SENTENCE);
					return "explained";
				}
				try { await open("fork-session", conversation.tabId); }
				catch { this.#tell(conversation, origin, FORK_FAILED_SENTENCE); }
				return "explained";
			}
			if (command === "fresh") {
				const outcome = await session.fresh(randomBytes(16).toString("hex"));
				this.#tell(conversation, origin, outcome.status === "done" ? "Provider state refreshed. Local conversation history is unchanged." : "/fresh did not confirm a provider reset.");
				return "explained";
			}
			const run = this.#options.runDeskAction;
			if (run === undefined) {
				this.#tell(conversation, origin, DESK_COMMAND_UNAVAILABLE_SENTENCE);
				return "explained";
			}
			if (command === "new" && !session.admitReplacement()) {
				this.#tell(conversation, origin, NEW_BUSY_SENTENCE);
				return "explained";
			}
			try { await run(command === "new" ? "new-session" : "delete-session", conversation.tabId); }
			catch { this.#tell(conversation, origin, `/${command} did not complete.`); }
			finally { if (command === "new") session.setMutationFence(null); }
			return "explained";
		})();
		this.#settingsRequests.set(key, operation);
		if (this.#settingsRequests.size > 128) this.#settingsRequests.delete(this.#settingsRequests.keys().next().value!);
		return operation;
	}

	/**
	 * Start a `/clear` and wait for the first thing that decides it: the outcome, or the notice that it waits for OMP to be ready
	 * (told to every route here). `later` is the outcome of a waiting clear; `null` when the answer is final.
	 */
	async #startClear(conversation: Conversation, session: RpcSession): Promise<{ text: string; outcome: "done" | "refused" | "deferred"; later: Promise<{ text: string; outcome: "done" | "refused" }> | null }> {
		const answer = (outcome: ClearOutcome): { text: string; outcome: "done" | "refused" } =>
			outcome.status === "done" ? { text: CLEAR_DONE_SENTENCE, outcome: "done" } : { text: CLEAR_REFUSAL_SENTENCES[outcome.status === "refused" ? outcome.reason : "unconfirmed"], outcome: "refused" };
		const waiting = Promise.withResolvers<ClearDeferrable>();
		const run = session.clear(randomBytes(16).toString("hex"), reason => waiting.resolve(reason));
		const first = await Promise.race([run, waiting.promise]);
		if (typeof first === "string") {
			const text = CLEAR_DEFERRED_SENTENCES[first];
			this.#tellAll(conversation, text);
			return { text, outcome: "deferred", later: run.then(answer) };
		}
		return { ...answer(first), later: null };
	}

	/** A terminal-UI builtin typed into Chat: never sent to OMP. Its Desk equivalent runs when there is one. Once per request. */
	#serveTuiCommand(conversation: Conversation, origin: ChatPage | null, key: string, command: string): Promise<ChatCommandOutcome> {
		const previous = this.#settingsRequests.get(key);
		if (previous) return previous;
		const guidance = tuiCommandGuidance(command);
		const operation = (async (): Promise<ChatCommandOutcome> => {
			const run = this.#options.runDeskAction;
			if (guidance.action === undefined || run === undefined) {
				this.#tell(conversation, origin, guidance.action === undefined ? guidance.line : `/${guidance.command} works only in OMP's terminal UI and was not sent.`);
				return "explained";
			}
			try { await run(guidance.action, conversation.tabId); }
			catch (error) {
				this.#tell(conversation, origin, error instanceof SettingsRefusal || error instanceof OmpUnavailableError ? error.message : `/${guidance.command} was not sent, and its Desk equivalent could not be opened.`);
				return "explained";
			}
			this.#tell(conversation, origin, guidance.line);
			return "explained";
		})();
		this.#settingsRequests.set(key, operation);
		if (this.#settingsRequests.size > 128) this.#settingsRequests.delete(this.#settingsRequests.keys().next().value!);
		return operation;
	}

	#settle(conversation: Conversation, origin: ChatPage | null, outcome: SendOutcome): ChatCommandOutcome {
		if (outcome.status === "accepted") return outcome.agentInvoked === false ? "handled" : "accepted";
		if (outcome.status === "unconfirmed") {
			this.#tell(conversation, origin, CHAT_UNCONFIRMED_SENTENCE);
			return "unconfirmed";
		}
		switch (outcome.reason) {
			case "slash-denied":
				this.#tell(conversation, origin, SLASH_DENIED_SENTENCE);
				break;
			case "not-live":
			case "not-owner":
				this.#tell(conversation, origin, CHAT_NOT_LIVE_SENTENCE);
				break;
			case "busy":
				this.#tell(conversation, origin, CHAT_BUSY_SENTENCE);
				break;
			case "choice-failed":
				this.#tell(conversation, origin, CHAT_CHOICE_FAILED_SENTENCE);
				break;
			case "bad-request-id":
				break;
			default:
				this.#tell(conversation, origin, CHAT_REJECTED_SENTENCE);
		}
		return "refused";
	}

	#epochOf(conversation: Conversation): ChatEpoch | null {
		if (conversation.session !== null) return conversation.session.epoch;
		return conversation.snapshot?.epoch ?? null;
	}

	#feedbackMessage(conversation: Conversation, text: string): ChatHostMessage | null {
		const epoch = this.#epochOf(conversation);
		if (epoch === null) return null;
		const frame: ChatEventFrame = { type: "command_feedback", message: text };
		return { type: "omp:chat-event", epoch, frame };
	}

	/** A fixed sentence for the route that asked. */
	#tell(conversation: Conversation, origin: ChatPage | null, text: string): void {
		if (origin === null) return;
		const message = this.#feedbackMessage(conversation, text);
		if (message !== null) origin.post(message);
	}

	/**
	 * Tell every route showing a tab's conversation one sentence in its footer feedback. Returns
	 * whether there was a conversation to tell: the extension reports the outcome of an action the
	 * page asked for (Resume) this way, so a refusal is never silent.
	 */
	notify(tabId: string, text: string): boolean {
		const conversation = this.#conversations.get(tabId);
		if (conversation === undefined) return false;
		const message = this.#feedbackMessage(conversation, text);
		if (message === null) return false;
		this.#broadcast(conversation, message);
		return true;
	}

	/**
	 * What a fork of the tab's session starts from, or why it cannot start now: the session's own state, then the disk
	 * (`awaitForkDisk`). Typed `/fork` and the extension's Fork both ask here, so a refusal reads the same on every route.
	 */
	async forkSourceOf(tabId: string): Promise<ForkSource> {
		const conversation = this.#conversations.get(tabId);
		const session = conversation?.kind === "live" ? conversation.session : null;
		return session === null ? { status: "refused", reason: "not-live" } : this.#forkSource(session);
	}

	async #forkSource(session: RpcSession): Promise<ForkSource> {
		const source = session.forkSource();
		if (source.status !== "ready") return source;
		const disk = await awaitForkDisk(source.file, session.model.leafId);
		return disk === "holds" ? source : { status: "refused", reason: disk === "missing" ? "empty" : "unsaved" };
	}

	/**
	 * `/clear` for a conversation nobody typed it into (the Sessions menu, the palette, after the extension's own
	 * confirmation): the same flow as the typed command, with the same refusals and the same deferral. Every route showing
	 * the conversation is told in its footer, and `report` gets each sentence too (one now, and one more when a deferred clear ends).
	 */
	async clearConversation(tabId: string, report: (text: string, outcome: "done" | "refused" | "deferred") => void): Promise<void> {
		const conversation = this.#conversations.get(tabId);
		const session = conversation?.kind === "live" ? conversation.session : null;
		if (conversation === undefined || session === null) {
			report(CLEAR_REFUSAL_SENTENCES["not-live"], "refused");
			return;
		}
		const started = await this.#startClear(conversation, session);
		if (started.later === null) {
			this.#tellAll(conversation, started.text);
			report(started.text, started.outcome);
			return;
		}
		report(started.text, "deferred");
		void started.later.then(later => {
			if (conversation.disposed) return;
			this.#tellAll(conversation, later.text);
			report(later.text, later.outcome);
		});
	}

	/** A fixed sentence for every route showing the conversation. */
	#tellAll(conversation: Conversation, text: string): void {
		const message = this.#feedbackMessage(conversation, text);
		if (message !== null) this.#broadcast(conversation, message);
	}
}

/** The HTML of the pending `form` dialog `formId` of a session (current or queued), or `null` when none is pending. */
function pendingForm(session: RpcSession, formId: string): string | null {
	const { uiRequest, uiQueue } = session.model;
	const request = uiRequest?.id === formId ? uiRequest : uiQueue.find(queued => queued.id === formId);
	return request?.method === "form" ? request.html : null;
}

function activityOfModel(model: ChatModel): ConversationActivity {
	const chosen = model.state?.model;
	return { observed: turnActivity(model), model: chosen === undefined || chosen === null ? null : { id: chosen.id, provider: chosen.provider } };
}

function statePayloadOf(session: RpcSession): ChatStatePayload {
	const model = session.model;
	return {
		epoch: session.epoch,
		phase: model.phase,
		code: model.code,
		sessionId: session.sessionId,
		cwd: model.header?.cwd ?? null,
		title: model.state?.sessionName ?? model.header?.title ?? null,
		readOnlyReason: model.readOnlyReason,
	};
}

function defaultSnapshotId(): string {
	return randomBytes(8).toString("hex");
}

/**
 * A route the extension may mark read-only shows the conversation's state and snapshot with the
 * route's own reason as `readOnlyReason`, so its composer is disabled and says why, while the
 * conversation itself (and every other route showing it) is unchanged.
 */
function withReadOnlyOverlay(page: ChatPage): ChatPage {
	const reasonOf = page.readOnlyReason;
	if (reasonOf === undefined) return page;
	return {
		...page,
		...(page.postSnapshot === undefined ? {} : {
			postSnapshot: (messages: Iterable<ChatHostMessage>) => page.postSnapshot!((function* () {
				for (const message of messages) {
					const reason = reasonOf();
					yield reason !== null && message.type === "omp:chat-snapshot"
						? { ...message, head: { ...message.head, readOnlyReason: reason } }
						: message;
				}
			})()),
		}),
		post: message => {
			const reason = reasonOf();
			if (reason !== null && message.type === "omp:chat-state") return page.post({ ...message, readOnlyReason: reason });
			if (reason !== null && message.type === "omp:chat-snapshot") {
				return page.post({ ...message, head: { ...message.head, readOnlyReason: reason } });
			}
			return page.post(message);
		},
	};
}
