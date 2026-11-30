/**
 * `RpcSession`: the extension host's runtime for one conversation served by one `omp --mode rpc-ui` child.
 *
 * A state machine over an {@link RpcChannel} port: `starting → attaching → resyncing → live`, then `stopped`
 * (child exited / closed) or `failed` (bounded code, fixed sentence at the render site). Phase names are a fixed
 * vocabulary; the session never forwards arbitrary child text.
 *
 * Attach sequence (identical for the first attach after launch, an extension-host restart and a full restart):
 * 1. disk paint — `history-reader.ts` reads the JSONL (in parallel with the rest) and the tail window is published
 *    at once, so history shows independent of `ready`;
 * 2. broker attach with a replay cursor; replayed and live lines fold into the *shadow* model only (nothing reaches
 *    a page) until the resync completes;
 * 3. `get_state` (identity bound here, before any `set_model`) then `get_entries { since: cursor }`;
 * 4. one authoritative snapshot (phase `live`, epoch counter + 1); afterwards every frame is forwarded as an event.
 *
 * Commands are correlated by id (`vsc:<requestId>` for user mutations, `int:<n>` internally). `message_update`
 * frames are coalesced per `messageId` within one synchronous burst of lines, so the parse cost is linear in the
 * reply length. A message that ended live before its entry is durable is a pending row in the model; the session
 * reconciles at `agent_end`, `prompt_result`, `session_settled` and on every reattach, and flags rows still
 * unmatched after three attempts and one settle as *not yet saved* — never dropping or duplicating them.
 */
import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { CHAT_EXIT_STDERR_BYTES, parseChatExitReason, type ChatExitReason } from "../../chat/exit-reason.ts";
import { stripAnsi } from "../../chat/ansi.ts";
import {
	applyChatEntries,
	applyChatLiteState,
	applyChatOlder,
	applyChatRewrite,
	askAnswersMatch,
	MAX_FORM_DATA_BYTES,
	applyChatUiCancel,
	applyChatUiRequest,
	compactionReportOf,
	createChatModel,
	dropPendingSavedElsewhere,
	markPendingUnsaved,
	normalizeUiRequest,
	finalizeDroppedStream,
	reduceChatFrame,
	samePendingControl,
	setChatPhase,
	snapshotOf,
	type ChatCode,
	type ChatEntriesPayload,
	type ChatEpoch,
	type ChatEventFrame,
	type ChatModel,
	type ChatLiteState,
	type ChatOlderPayload,
	type ChatPhase,
	type ChatPromptResult,
	type ChatSnapshotPayload,
	type ChatStatePayload,
	type ChatUiRequest,
	type ChatUiResponse,
	type ChatLiteModel,
	type ChatPendingControl,
	type ChatPendingModel,
} from "../../chat/model.ts";
import { entryMessage, isUserSkillInvocation, parseChatEntry, skillPromptText, type ChatEntry } from "../../chat/messages.ts";
import {
	CLEAR_COMMAND,
	CLEAR_DEFER_MS,
	CLEAR_ERROR_PATH,
	clearErrorCode,
	clearMarker,
	encodeClearCommand,
	type ClearDeferrable,
	type ClearRefusal,
} from "../../chat/clear.ts";
import type { ForkSource } from "../../chat/fork.ts";
import type { ChatPromptError } from "../../chat/host-signals.ts";
import { routesAsPrompt } from "../../chat/prompt-routing.ts";
import { anchorKind, mayStillWithdraw, withdrawVerdict, type AnchorKind, type AnchorResult } from "../../chat/stop-withdraw.ts";
import {
	NAVIGATE_COMMAND,
	NAVIGATE_ERROR_PATH,
	branchNodesOf,
	computeBranchPoints,
	encodeNavigateCommand,
	navigateErrorCode,
	navigationMarker,
	rewindDraft,
	rewindTargets,
	undoOffer,
	leafReaches,
	type NavigateRefusal,
	type NavigationKind,
	type RewindDraft,
} from "../../chat/rewind.ts";
import { rendersTranscriptEntry } from "../../chat/transcript.ts";
import { transcriptWindow } from "../../chat/transcript-window.ts";
import { blobsDirectoryFor, resolveBlobImages } from "./history-blobs.ts";
import { BtwChannel, type BtwChannelDeps, type BtwOutput, type BtwReply } from "./btw.ts";
import { TodoHudClock } from "./todo-hud.ts";
import type { TodoHudHistory } from "../../chat/todo-hud.ts";
import { parseAgentRoster } from "../../chat/agents.ts";
import { childPageFromNative, type SubagentTranscriptPage } from "../../chat/subagent-transcript.ts";
import { MAX_ATTACH_ITEMS } from "../../shared/attach-limits.ts";
import { isRecord } from "../../shared/guards.ts";
import { silentLogger, type Logger } from "../../shared/logger.ts";
import { readJournalCost, readJournalFacts, type JournalFacts } from "../session-cost.ts";
import { extractContextFiles, isContextReportText, parseContextReport, parseSessionStats } from "../context/context-parse.ts";
import type { ContextRead, ContextReportRead } from "../context/context-parse.ts";
import { RpcFrameReader, type RpcFrameCounters } from "./frames.ts";
import {
	DENIED_SLASH_COMMANDS,
	INTERNAL_ID_PREFIX,
	VSC_ID_PREFIX,
	classifySlashInput,
	encodeCommand,
	encodeUiResponse,
	formDataBytes,
	isIdentityRpcFailure,
	isRecoverableRpcFailure,
	isResponseFrame,
	parseLiteModel,
	parseCommands,
	parseStateData,
	STATE_UNCONFIRMED_REASON,
	toChatEventFrame,
	writeErrorCode,
	type ParsedState,
	type InputReclaim,
	type RpcAttachResult,
	type RpcChannel,
	type RpcChannelEvent,
	type RpcChannelTraffic,
	type RpcCommand,
	type RpcErrorCode,
	type RpcImage,
	type RpcHostToolDefinition,
	type RpcResponseFrame,
	type RpcWriteErrorCode,
	type RpcToolDescriptor,
} from "../../protocol/rpc.ts";
import { droppedFrameAffectsState, droppedFrameNotice, droppedFrameType } from "../../protocol/frame-notices.ts";
import { AGENT_LIVENESS_STATUS_KEY, AgentLivenessGuard } from "../../chat/agent-liveness.ts";
import { HostToolCalls } from "../tools/host-tool-calls.ts";
import { HostToolRegistration, toolNamesOf, type HostToolSendOutcome } from "../tools/host-tool-registration.ts";
import type { HostToolProvider } from "../tools/host-tool.ts";
import {
	DEFAULT_TAIL_ROWS,
	HistoryReader,
	chatSnapshotFromHistory,
	type HistoryOlder,
	type HistoryRefresh,
	type HistorySnapshot,
} from "./history-reader.ts";
import { proveContinuation, type ContinuationProof } from "../session-chain.ts";
import { meterWork } from "../../wire/loop-lag.ts";

/** Time and timers; injectable so the state machine is deterministic in tests. */
export interface RpcSessionTimers {
	now(): number;
	setTimeout(handler: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

export const SYSTEM_TIMERS: RpcSessionTimers = {
	now: () => Date.now(),
	setTimeout: (handler, ms) => setTimeout(handler, ms),
	clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
};

/** The part of {@link HistoryReader} the session uses. */
export interface HistoryPort {
	snapshot(rows?: number, leafId?: string | null): Promise<HistorySnapshot>;
	loadOlder(beforeId: string, rows?: number): Promise<HistoryOlder>;
	refresh(): Promise<HistoryRefresh>;
	/** Bytes of the session file the index covers. */
	readonly indexedBytes: number;
	/** The newest entries OMP saved to branches off the active path ending at `leafId`. */
	recentOffPath(leafId: string | null, limit?: number): Promise<ChatEntry[]>;
}

/** Why a session adopted with {@link RpcSessionOptions.reclaimInput} is read-only when the claim could not be won. */
const INPUT_HELD_ELSEWHERE = "Input is held elsewhere; reload this window to take it over.";

export interface RpcSessionOptions {
	channel: RpcChannel;
	/** The exact session file the process must serve; `null` for a new conversation (learned from `get_state`). */
	sessionFile: string | null;
	/** Recorded provider identity when reattaching an existing child; distinct from the durable journal header. */
	expectedProviderSessionId?: string;
	/** Persist an accepted provider-only identity before releasing the operation's admission fence. */
	acceptProviderIdentity?: (sessionFile: string, sessionId: string, previousSessionId: string) => Promise<void>;
	/**
	 * Persist the catalog's acceptance of a proven continuation (the conversation went on in a newer file; see
	 * {@link RpcSession.sessionFile}) before the session goes on; a rejection ends the tab with `identity-diverged`, the way
	 * {@link acceptProviderIdentity} does. Absent: the session emits an `identity` output carrying the proof.
	 */
	acceptContinuation?: (proof: ContinuationProof) => Promise<void>;
	/** Proves that the file OMP reports continues the one this tab is bound to; defaults to {@link proveContinuation}. A test seam. */
	proveContinuation?: (fromFile: string, toFile: string) => Promise<ContinuationProof | null>;
	/** How long a session that moved while attached waits for the new file to appear before judging it (default 2 s). */
	continuationWaitMs?: number;
	/** How often that wait looks for the file (default 200 ms). */
	continuationPollMs?: number;
	/** Working directory shown for a new conversation (an existing file's header cwd wins). */
	cwd: string;
	/** Identifies this host instance in every {@link ChatEpoch}; differs per extension-host start. */
	hostNonce: string;
	timers?: RpcSessionTimers;
	/** Opens the history reader; defaults to {@link HistoryReader.open}. */
	openHistory?: (file: string) => Promise<HistoryPort>;
	/** Whether a file exists; defaults to `fs.stat`. */
	fileExists?: (file: string) => Promise<boolean>;
	/** Last broker line seq already folded (0 after a host restart). */
	initialSeq?: number;
	tailRows?: number;
	readyTimeoutMs?: number;
	commandTimeoutMs?: number;
	reconcileIntervalMs?: number;
	reconcileAttempts?: number;
	/** Delays between reattach attempts after a broker link drop; the list length is the attempt budget. */
	reattachDelaysMs?: readonly number[];
	/** How long one attach may take before the attempt is abandoned and retried (default 45 s); a channel that never answers must not hold the session. */
	attachTimeoutMs?: number;
	/** How long a reattach may keep trying before the tab shows the failure and its Reconnect (default 120 s). */
	reattachBudgetMs?: number;
	/** How long a reattach whose state answer is still out, with lines arriving, waits before it shows the conversation live and read-only (default 2 s). */
	resyncLiveAfterMs?: number;
	/** How long the reads of a reattach keep waiting while lines keep arriving, however slow OMP is to answer (default 5 min; one attempt of a reattach may last this long); a link that delivers nothing fails them at `commandTimeoutMs`. A first attach and a heal resync keep the plain deadline. */
	starvedReadMs?: number;
	/** Delays between background retries of a failed (recoverable) session; the list length is the retry budget. */
	autoRecoveryDelaysMs?: readonly number[];
	/** How often the liveness watchdog looks at the silence of a live connection. */
	watchdogIntervalMs?: number;
	/** Silence tolerated while a turn (or background work) is in flight before the connection is probed. */
	workingSilenceMs?: number;
	/** Silence tolerated by an idle live session before the connection is probed. */
	idleSilenceMs?: number;
	/** How long a watchdog probe (`get_state`) may stay unanswered before the connection is dropped and reattached. */
	probeTimeoutMs?: number;
	/** How long a command may stay unanswered, or a working session silent, before the link is called stalled and probed (default 5 s). */
	stallAfterMs?: number;
	/** How often the stall monitor looks (default 1 s). */
	stallCheckIntervalMs?: number;
	/** A session file of at least this many bytes is not asked for whole by the check of rows saved on another branch: the file serves instead (default 8 MiB). */
	largeSessionBytes?: number;
	/** Desk's host tools (ADR-0055). Absent: the session registers none and ignores host tool frames. */
	hostTools?: HostToolProvider;
	/**
	 * Set by the attach that adopts a host another window may have just given up (a handover): its first attach repeats an input
	 * claim the broker refused, a bounded number of times, never as a takeover. A session that still does not hold input after
	 * that shows why it is read-only.
	 */
	reclaimInput?: InputReclaim;
	/** Told once, when the process's `ready` frame is first seen (diagnostic timing only). */
	onReady?: () => void;
	/** Diagnostics sink for soft-limit and registration notes. */
	log?: Logger;
	/**
	 * OMP's effective `tasks.todoClearDelay` in seconds for this session's profile and folder, read when a fully closed TODO list needs its
	 * timer (`undefined`, or a rejection, when it cannot be read: OMP's default of 60 applies). Absent: the default applies.
	 */
	readTodoClearDelay?: () => Promise<unknown>;
}

export type RpcSessionOutput =
	| { type: "state"; payload: ChatStatePayload }
	| { type: "snapshot"; payload: ChatSnapshotPayload; baseline: boolean }
	| { type: "event"; epoch: ChatEpoch; frame: ChatEventFrame }
	| { type: "entries"; payload: ChatEntriesPayload }
	| { type: "ui-request"; epoch: ChatEpoch; request: ChatUiRequest }
	| { type: "ui-cancel"; epoch: ChatEpoch; targetId: string }
	/** `open_url`: the host shows an extension-owned confirm naming the URL. */
	| { type: "open-url"; url: string; launchUrl?: string; instructions?: string }
	/** The bound identity: learned for a new session, verified for a resumed one. */
	| { type: "identity"; sessionFile: string; sessionId: string; previousSessionId?: string; continuation?: ContinuationProof }
	| { type: "prompt-result"; requestId: string | null; result: ChatPromptResult }
	/** A prompt sent, unconfirmed across a disconnect, never showed up: *not delivered — send again manually*. */
	| { type: "prompt-lost"; requestId: string }
	/**
	 * A prompt OMP acknowledged and then failed on (`prompt_result` with `status: "error"`, e.g. no API key, a refresh that could
	 * not reach the network) before its text reached the conversation: nothing in the transcript shows it, so the page keeps the
	 * message for a retry. `error` is OMP's own reason, when it gave one.
	 */
	| { type: "prompt-failed"; requestId: string; text: string; images: readonly RpcImage[]; error: ChatPromptError | null }
	/** A retained `vsc:` response no pending command claims (learned after a host restart). */
	| { type: "late-response"; requestId: string; success: boolean; code?: string }
	/** Fires after every applied frame or reconciliation while live; consumers read the model for activity. */
	| { type: "model"; model: ChatModel }
	/** The session healed itself (or was asked to): a bounded reason for the diagnostics log, never child text. */
	| { type: "recovery"; reason: RpcRecoveryReason }
	/** An OMP extension's error `notify`; the host shows it as an error message rather than in the transcript. */
	| { type: "extension-error"; message: string }
	/** A side-question change (`/btw`): records or streamed text, for every page of the conversation. */
	| { type: "btw"; epoch: ChatEpoch; output: BtwOutput };

export type RpcRecoveryReason = "probe-timeout" | "stale-working" | "frame-failure" | "manual-reconnect" | "auto-retry";

export type SendRefusal =
	| "slash-denied"
	| "not-live"
	| "not-owner"
	| "busy"
	| "bad-request-id"
	| "write-failed"
	| "rejected"
	/** A model or thinking choice held for OMP could not be applied, so the message that waited for it was not sent. */
	| "choice-failed";

/** Fresh process facts used at a fenced lifecycle boundary, not screen activity. */
export interface RpcSettlementState {
	readonly sessionFile: string | null;
	readonly sessionId: string | null;
	readonly settled: boolean;
	readonly hasContent: boolean | null;
}

export type SendOutcome =
	| { status: "accepted"; agentInvoked: boolean | null }
	| { status: "refused"; reason: SendRefusal; command?: string; code?: string }
	/** The line may or may not have reached the child (the link dropped first). Never resent automatically. */
	| { status: "unconfirmed" };

/** A model or thinking choice the host holds, and applies as soon as OMP can take it. */
export interface PendingResult {
	status: "pending";
}

export type ChoiceOutcome = SendOutcome | PendingResult;

/** `cycle_model`: the model and thinking level OMP moved to, `null` when it had nothing to cycle to, or a held request. */
export type CycleModelResult = CommandResult<{ model: ChatLiteModel; thinkingLevel: string | null } | null> | PendingResult;

/** `cycle_thinking_level`: the level OMP moved to, `null` when the model has none, or a held request. */
export type CycleThinkingResult = CommandResult<string | null> | PendingResult;

/** What the host holds between a model/thinking choice and OMP being able to take it (see `RpcSession#choiceBlock`). */
interface HeldChoices {
	model: ChatPendingModel | null;
	/** "Next model" requests that named no target. */
	modelCycles: number;
	thinking: string | null;
	thinkingCycles: number;
}

/** `blocked`: OMP could not take it yet (a hook retries); `stalled`: a command was refused as "not now" (no automatic retry loop). */
type HeldFlush = "done" | "blocked" | "stalled" | "failed";
type HeldStepResult = "applied" | "nothing" | "blocked" | "rejected" | "unconfirmed";

interface ChoicePlan<T> {
	/** The held choices after this one is held. */
	hold(held: HeldChoices): HeldChoices;
	/** The held choices after this one replaced its kind; null for a cycle, which is relative to the current value. */
	replace: ((held: HeldChoices) => HeldChoices) | null;
	/** What held earlier must reach OMP before this one is sent. */
	first: "none" | "model" | "all";
	send(): Promise<T>;
}

/** How one held command ended: a "not now" refusal keeps the choice held, anything else settles it. */
function heldStepResult(outcome: { status: "accepted" } | { status: "unconfirmed" } | { status: "refused"; reason: SendRefusal }): HeldStepResult {
	if (outcome.status === "accepted") return "applied";
	if (outcome.status === "unconfirmed") return "unconfirmed";
	return outcome.reason === "busy" || outcome.reason === "not-live" ? "blocked" : "rejected";
}

export interface PromptRequest {
	requestId: string;
	text: string;
	images?: readonly RpcImage[];
	/** How a prompt that races a running turn is queued. Default `steer`. */
	streamingBehavior?: "steer" | "followUp";
}

export interface MessageRequest {
	requestId: string;
	text: string;
	images?: readonly RpcImage[];
}

/** One pending user message, named by the queue it waits in and its exact queue-chip text. */
export interface QueuedRef {
	queue: "steering" | "followUp";
	text: string;
}

/**
 * What happened to one {@link QueuedRef}:
 * - `removed`: OMP took it out of its queue; `images` are its attachments (`imagesDropped` when OMP or this host
 *   could not carry some of them);
 * - `gone`: OMP found no such message — it had already been delivered (or removed) before the command ran;
 * - `unknown`: the answer was lost, so the message may or may not have been removed;
 * - `failed`: OMP refused the command or it was never sent; the message is still queued as far as the host knows.
 */
export type QueueRemoval = QueuedRef &
	(
		| { status: "removed"; images: readonly RpcImage[]; imagesDropped: boolean }
		| { status: "gone" }
		| { status: "unknown" }
		| { status: "failed" }
	);

export type RemoveQueuedOutcome = { status: "done"; removals: readonly QueueRemoval[] } | { status: "refused"; reason: SendRefusal };

/**
 * The removal answer, validated. Images are bounded only by the structural guard of the wire grammar: the per-prompt
 * byte budget is judged where the set reaches the page (`parseRestoredImages`), which reports an over-budget set as dropped.
 */
function parseRemoval(item: QueuedRef, data: unknown): QueueRemoval {
	if (!isRecord(data) || typeof data.removed !== "boolean") return { queue: item.queue, text: item.text, status: "unknown" };
	if (!data.removed) return { queue: item.queue, text: item.text, status: "gone" };
	const images: RpcImage[] = [];
	let imagesDropped = data.imagesDropped === true;
	for (const image of Array.isArray(data.images) ? data.images : []) {
		if (images.length < MAX_ATTACH_ITEMS && isRecord(image) && image.type === "image" && typeof image.data === "string" && typeof image.mimeType === "string") {
			images.push({ type: "image", data: image.data, mimeType: image.mimeType });
		} else {
			imagesDropped = true;
		}
	}
	return { queue: item.queue, text: item.text, status: "removed", images, imagesDropped };
}

export type ModelsResult =
	| { status: "ok"; models: ChatLiteModel[] }
	| { status: "refused"; reason: SendRefusal }
	| { status: "failed" };

export type ThinkingLevelsResult =
	| { status: "ok"; levels: string[] }
	| { status: "refused"; reason: SendRefusal }
	| { status: "failed" };

/** What `abort_and_restore_queue` handed back: the user's withdrawn messages, steering then follow-ups, oldest first. */
export interface RestoredQueue {
	readonly entries: readonly { readonly text: string; readonly images: readonly RpcImage[] }[];
	/** OMP withheld the images to fit its response; the texts are complete. */
	readonly imagesDropped: boolean;
	/** OMP kept only an oldest-first prefix of the texts to fit its response. */
	readonly truncated: boolean;
}

/**
 * What a Stop did about the message that started the turn (ADR-0082). `withdrawn`: the message left the conversation
 * (or never reached it) and its typed text and images return to the composer; `unconfirmed`: OMP did not answer the
 * move, so the message may still be on the branch. `kept`: the move was eligible but failed, nothing was taken.
 */
export type StopWithdrawal =
	| { status: "withdrawn"; text: string; images: readonly RpcImage[]; unconfirmed: boolean }
	| { status: "kept" };

export type AbortRestoreOutcome =
	| { status: "accepted"; restored: RestoredQueue; withdrawal?: StopWithdrawal }
	| { status: "refused"; reason: SendRefusal }
	| { status: "unconfirmed" };

/** One in-place navigation (ADR-0051): rewind to a prompt, Undo to the previous tip, or switch to a branch tip. */
export interface NavigateRequest {
	/** 32 lowercase hex: it also names the marker OMP appends. */
	requestId: string;
	kind: NavigationKind;
	targetId: string;
	/** The leaf the request was made against (compare-and-swap, checked here and again inside OMP). */
	expectedLeafId: string | null;
	summarize: boolean;
}

export type NavigateOutcome =
	/** `raced`: OMP reported a leaf other than the one checked (the session moved meanwhile); the move is still real. */
	| { status: "done"; kind: NavigationKind; summarized: boolean; raced: boolean; draft: RewindDraft | null }
	| { status: "refused"; reason: NavigateRefusal }
	/** The command may or may not have run (lost answer or result). Never retried; the re-read shows the outcome. */
	| { status: "unconfirmed" };

/** The outcome of `/clear` (ADR-0059): the reset is proven by its marker, or refused with a fixed reason, or unknown. */
export type ClearOutcome =
	| { status: "done" }
	| { status: "refused"; reason: ClearRefusal }
	/** The command may or may not have reloaded (lost answer, or a boundary without its marker). Never retried; the transcript shows what happened. */
	| { status: "unconfirmed" };

/** A `/clear` waiting for OMP to finish an interrupted turn (ADR-0059 amendment): at most one per session. */
interface DeferredClear {
	requestId: string;
	/** Durable and provider identity when it began: another one means the session under it changed. */
	header: string | null;
	bound: string | null;
	timer: unknown;
	resolve(outcome: ClearOutcome): void;
}

/** Why a clear cannot start now; a deferrable reason passes without the user stopping anything. */
type ClearBlock = { reason: ClearRefusal; deferrable: false } | { reason: ClearDeferrable; deferrable: true };

const NAVIGATE_REQUEST_ID = /^[0-9a-f]{32}$/;
/** How long the command's `prompt_result` may take; a summary is a model call. */
const NAVIGATE_RESULT_MS = 30_000;
const NAVIGATE_SUMMARY_RESULT_MS = 180_000;
/** A disk that trails the live process gets one more look after this long before the re-sync reads `get_entries`. */
const REBUILD_RETRY_MS = 150;
/** How long a clear phase's final correlated acknowledgement may take while OMP reloads its session file. */
const CLEAR_RESULT_MS = 30_000;

/**
 * How the wait for a navigation command ended (ADR-0051). `result`: its `prompt_result`; `local`: OMP answered the
 * prompt itself (an input hook) and owes no result; `rejected`: an error acknowledgement; `fell-through`: the text
 * reached the model as a prompt; `timeout`/`lost`: no answer, so the command may still be running.
 */
type NavigationWait = "result" | "local" | "rejected" | "fell-through" | "timeout" | "lost";

interface ResetPhase {
	id: string;
	kind: "prepare" | "fresh" | "confirm";
	response?: RpcResponseFrame;
	result?: boolean;
	fellThrough: boolean;
	wake?: () => void;
}

/** A one-shot child command whose answer carries data (`cycle_*`, `promote`, `export_html`, a maintenance report). */
export type CommandResult<T> =
	| { status: "ok"; value: T }
	| { status: "refused"; reason: SendRefusal; code?: string }
	| { status: "unconfirmed" };

/** The `/compact` modes of installed OMP (`session/compact-modes.ts`). */
export type CompactMode = "snapcompact" | "soft" | "remote";
/** The `/shake` modes of installed OMP (`slash-commands/builtin-lifecycle.ts`). */
export type ShakeMode = "elide" | "images" | "thinking";
/** A manual context-maintenance pass: `/compact <mode> [focus]` or `/shake <mode>`. */
export type MaintenanceRequest =
	| { readonly kind: "compact"; readonly mode: CompactMode; readonly instructions?: string }
	| { readonly kind: "shake"; readonly mode: ShakeMode };

/** A manual compaction can run a model summary: its report is awaited far longer than an ordinary command. */
const MAINTENANCE_REPORT_TIMEOUT_MS = 15 * 60_000;
/** What a manual pass's wait resolves with when OMP answered a Stop that closed it: that pass prints no report. */
const PASS_STOPPED: unique symbol = Symbol("pass-stopped");
/** HTML export renders the whole session. */
const EXPORT_TIMEOUT_MS = 2 * 60_000;
/** `/context` is a builtin that answers before anything else runs. */
const CONTEXT_REPORT_TIMEOUT_MS = 10_000;

/** What the frame handler saw when the report arrived: the text, the time and the usage the Chat state showed then. */
interface ContextCapture { readonly text: string; readonly at: number; readonly usageTokens: number | null }
interface ContextRequest { readonly capture: (capture: ContextCapture | null) => void; captured: boolean }
/** How long after the acknowledgement a report that has not arrived is still awaited. */
const CONTEXT_REPORT_GRACE_MS = 500;
/**
 * Stop queues behind whatever serial command the child is running (a manual shake at worst) and then waits
 * for the turn to go idle. OMP has already withdrawn the queue when it answers, so the answer must not be given up early.
 */
const ABORT_RESTORE_TIMEOUT_MS = MAINTENANCE_REPORT_TIMEOUT_MS + 2 * 60_000;
const MAX_RESTORED_ENTRIES = 64;

/** The `abort_and_restore_queue` answer, validated; anything malformed restores nothing rather than guessing. */
export function parseRestoredQueue(data: unknown): RestoredQueue {
	const entries: { text: string; images: RpcImage[] }[] = [];
	// OMP has already withdrawn these messages: whatever is not handed back is flagged, never dropped silently.
	let imagesDropped = isRecord(data) && data.imagesDropped === true;
	let truncated = isRecord(data) && data.truncated === true;
	if (isRecord(data)) {
		for (const queue of [data.steering, data.followUp]) {
			if (!Array.isArray(queue)) continue;
			for (const entry of queue) {
				if (!isRecord(entry) || typeof entry.text !== "string") continue;
				if (entries.length >= MAX_RESTORED_ENTRIES) { truncated = true; continue; }
				const offered = Array.isArray(entry.images) ? entry.images : [];
				const images = offered.slice(0, MAX_ATTACH_ITEMS).flatMap(image => isRecord(image) && image.type === "image" && typeof image.mimeType === "string" && typeof image.data === "string"
					? [{ type: "image" as const, mimeType: image.mimeType, data: image.data }] : []);
				if (images.length < offered.length) imagesDropped = true;
				entries.push({ text: entry.text, images });
			}
		}
	}
	return { entries, imagesDropped, truncated };
}

export interface RpcSessionDiagnostics {
	frames: Readonly<RpcFrameCounters>;
	protocolErrors: number;
	resyncs: number;
	historyFallbacks: number;
	unrenderableDialogs: number;
	/** Frames that could not be applied and were healed by a rebuild instead of stalling the stream. */
	frameFailures: number;
	watchdogProbes: number;
	recoveries: number;
	stderrTail: string;
	lastSeq: number;
}

const DEFAULT_READY_TIMEOUT_MS = 120_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
/**
 * OMP answers a command in the order of its output, so the answer to a read made while it streams heavily is queued behind the flood
 * and comes when the flood has been written, however long that takes (a stream of 7-20 MB a minute held it back for tens of minutes).
 * A link that keeps delivering lines is not a lost child: the reads of a reattach keep waiting while lines arrive, up to this long.
 */
const DEFAULT_STARVED_READ_MS = 300_000;
/** A reattach whose state answer is still out after this long, with lines still arriving, shows the conversation live and read-only instead of "Connecting". */
const DEFAULT_RESYNC_LIVE_AFTER_MS = 2_000;
/** What `#stateOrStalled` resolves instead of the state when the answer is out while lines keep arriving. */
const STATE_STALLED = Symbol("state-stalled");
const DEFAULT_RECONCILE_INTERVAL_MS = 500;
const DEFAULT_RECONCILE_ATTEMPTS = 3;
const DEFAULT_REATTACH_DELAYS_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000, 5_000, 5_000, 5_000, 5_000, 5_000];
/**
 * The channel's attach (its own dial is bounded at 10 s, its reconnect at 30 s and each request at 15 s) is abandoned after this long, so
 * a channel that never answers ends the attempt into a retry instead of leaving the tab on "Connecting" with no line in the log.
 */
const DEFAULT_ATTACH_TIMEOUT_MS = 45_000;
/** A reattach whose attempts have taken this long ends in the failed state (with Reconnect) whatever the attempt list still holds. */
const DEFAULT_REATTACH_BUDGET_MS = 120_000;
/** After the reattach budget is spent: slower background retries of a recoverable failure, then the page's Reconnect is the only way. */
const DEFAULT_AUTO_RECOVERY_DELAYS_MS: readonly number[] = [3_000, 10_000, 30_000, 60_000, 60_000, 60_000];
const DEFAULT_WATCHDOG_INTERVAL_MS = 15_000;
const DEFAULT_WORKING_SILENCE_MS = 45_000;
const DEFAULT_IDLE_SILENCE_MS = 90_000;
const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
/** The link is called stalled when a command waits this long for its answer with no frame arriving, or a working session sends none. */
const DEFAULT_STALL_AFTER_MS = 5_000;
const DEFAULT_STALL_CHECK_MS = 1_000;
/** OMP publishes a moved session's new file with the move's first flush; a state read that names it earlier waits this long for it. */
const DEFAULT_CONTINUATION_WAIT_MS = 2_000;
const DEFAULT_CONTINUATION_POLL_MS = 200;
/** A broker status request outstanding this long tells the page the link is stalled. */
const LINK_PROBE_GRACE_MS = 2_000;
/** A full `get_entries` of a session file this large is tens of MiB of chunks; the file answers instead. */
const DEFAULT_LARGE_SESSION_BYTES = 8 * 1024 * 1024;
/** While the link is stalled, the transcript is re-read from the session file this often. */
const FILE_FOLLOW_MS = 2_000;
/** The monitor writes one debug line of traffic rates this often. */
const TRAFFIC_DEBUG_MS = 5_000;
/** A frame that cannot be applied triggers at most one rebuild per this interval. */
const FRAME_FAILURE_RESYNC_GAP_MS = 2_000;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;
/** The line OMP's builtin `/fresh` prints (formatFreshSessionResult, OMP 18.8.5 to 18.13.3). */
const FRESH_REPORT = /^Fresh provider session started \(\d+ provider states? pruned\)\.$/;
const MAX_REMEMBERED_REQUESTS = 256;
const MAX_LEDGER = 64;
/** How long a Stop that may take its message back waits for OMP to settle and report the prompt's result. */
const WITHDRAW_SETTLE_MS = 5_000;
/** Reads of the branch a Stop that may take its message back makes while rows stay unreconciled. */
const WITHDRAW_READ_PASSES = 4;
const NO_HELD: HeldChoices = { model: null, modelCycles: 0, thinking: null, thinkingCycles: 0 };
const MAX_HELD_CYCLES = 16;
const STDERR_TAIL_BYTES = CHAT_EXIT_STDERR_BYTES;
/** OMP's own notice while a start is slow ("Still starting after 16s — phase: createAgentSession > discoverSkills > …"), written to stderr every few seconds until it is ready. */
const OMP_SLOW_START_NOTICE = /^Still starting after \d+s\b/;
/** A stderr line longer than this is not a startup notice: its start is dropped instead of being buffered without bound. */
const STDERR_LINE_CHARS = 4096;
const MESSAGE_ID_TAIL = /,"messageId":"([^"\\]{1,64})"\}$/;
/**
 * How often live `message_update` frames are passed on while a reply streams. OMP writes one per
 * token chunk and each carries the whole partial message, which the page then validates, reduces
 * and renders whole; one frame per message every {@link MESSAGE_UPDATE_PACE_MS} bounds that work
 * at any token rate. The latest frame per message wins, a pending frame is delivered before any
 * other line so order is kept, and the first frame after a pause goes out on the next timer turn.
 */
export const MESSAGE_UPDATE_PACE_MS = 33;

/** A failure that ends the establish sequence with a bounded code; `detail` is for the log only, never for a page. */
class SessionFailure extends Error {
	readonly code: RpcErrorCode;
	readonly detail: string | undefined;
	constructor(code: RpcErrorCode, detail?: string) {
		super(code);
		this.name = "SessionFailure";
		this.code = code;
		this.detail = detail;
	}
}

class CommandFailure extends Error {
	readonly reason: "timeout" | "write" | "closed" | "unconfirmed";
	readonly writeCode: RpcWriteErrorCode | null;
	constructor(reason: CommandFailure["reason"], writeCode: RpcWriteErrorCode | null = null) {
		super(reason);
		this.name = "CommandFailure";
		this.reason = reason;
		this.writeCode = writeCode;
	}
}

interface PendingCommand {
	command: RpcCommand;
	resolve(response: RpcResponseFrame): void;
	reject(error: CommandFailure): void;
	timer: unknown;
	/** Starts the deadline over: a dialog opened or settled, so the child's silence is explained by a user it waits for. */
	restart(): void;
	/** `#queueRevision` when the command was written: a `get_state` answer is no newer than a later `queue_update`. */
	queueRevision: number;
	/** The command's `#timers.now()` at the write; a stall is an answer that has not come for too long. */
	sentAt: number;
	/** An answer this command may take longer than the stall limit to give (an explicit deadline, a slash prompt, a maintenance command). */
	slow: boolean;
}

/** The prompt that started a turn, kept so a Stop right after the send can take it back (ADR-0082). */
interface Anchor {
	kind: AnchorKind;
	images: readonly RpcImage[];
	/** The newest durable entry the host held at the send (`null`: an empty conversation). */
	baselineId: string | null;
	/** OMP acknowledged this very prompt without saying the agent stays out of it; until then nothing is proven. */
	armed: boolean;
}

interface LedgerEntry {
	requestId: string;
	text: string;
	sentAt: number;
	unconfirmed: boolean;
	/** OMP answered this prompt as one it handled itself, or refused it: no `prompt_result` is owed, so the entry no longer counts as an open prompt. */
	quiet?: boolean;
	/** The images sent with the text, kept while the prompt is open so a failure can hand them back with it; emptied once the entry is quiet. */
	images: readonly RpcImage[];
	/** The text lands in the transcript as typed (plain input or a skill invocation), so a prompt that failed without such a row never reached the conversation. A template is stored as its expansion, a command acts without a row. */
	verbatim: boolean;
	anchor: Anchor | null;
}

/** A Stop that took the anchor and has not decided yet: every other mutation is refused until it has. */
interface Withdrawal {
	anchor: Anchor;
	/** The ledger request id of the anchor's own `prompt`, and the text sent. */
	promptRequestId: string;
	text: string;
	/** The host's clock at the Stop request minus the send time. */
	elapsedMs: number;
	/** The anchor's `prompt_result`, once seen. */
	result: AnchorResult | null;
	/** Re-checks what the settle wait is waiting for; called after every model change. */
	wake: (() => void) | null;
}

/** Whether two file paths name the same file (Windows: case- and separator-insensitive). */
export function samePath(a: string, b: string): boolean {
	const left = path.resolve(a);
	const right = path.resolve(b);
	return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** The raw entries of a `get_entries` response that are on the branch ending at `leafId`, oldest first. */
function branchOf(
	entries: readonly Record<string, unknown>[],
	leafId: string | null,
): { rows: Record<string, unknown>[]; rootParent: string | null; found: boolean } {
	if (entries.length === 0) return { rows: [], rootParent: null, found: true };
	if (leafId === null) return { rows: [...entries], rootParent: null, found: true };
	const byId = new Map<string, Record<string, unknown>>();
	for (const entry of entries) byId.set(entry.id as string, entry);
	const chain: Record<string, unknown>[] = [];
	const seen = new Set<string>();
	let current = byId.get(leafId);
	if (current === undefined) return { rows: [], rootParent: null, found: false };
	while (current !== undefined && !seen.has(current.id as string)) {
		seen.add(current.id as string);
		chain.push(current);
		const parentId: unknown = current.parentId;
		current = typeof parentId === "string" ? byId.get(parentId) : undefined;
	}
	chain.reverse();
	const first = chain[0]!;
	return { rows: chain, rootParent: typeof first.parentId === "string" ? first.parentId : null, found: true };
}

function isEntryRecord(value: unknown): value is Record<string, unknown> {
	return isRecord(value) && typeof value.id === "string" && typeof value.type === "string";
}

async function defaultFileExists(file: string): Promise<boolean> {
	try {
		await stat(file);
		return true;
	} catch {
		return false;
	}
}

/** Both ends of a send read the same clock; a message written a second before it is another send of the same words. */
const SEND_ROW_TOLERANCE_MS = 1_000;

/** Whether `row` is the user message of `send`: the same text, written at or after the send. */
function isSendRow(row: ChatEntry, send: { readonly text: string; readonly sentAt: number }): boolean {
	const text = userMessageText(row);
	return text !== null && text === send.text && (entryMessage(row)?.timestamp ?? 0) >= send.sentAt - SEND_ROW_TOLERANCE_MS;
}

function userMessageText(entry: ChatEntry): string | null {
	if (isUserSkillInvocation(entry)) return skillPromptText(entry.type === "custom_message" ? entry.details : entry.type === "message" && "details" in entry.message ? entry.message.details : undefined);
	if (entry.type !== "message" || entry.message.role !== "user") return null;
	const content = entry.message.content;
	if (typeof content === "string") return content;
	const first = content.find(block => block.type === "text");
	return first !== undefined && first.type === "text" ? first.text : "";
}

/** A slash prompt may legitimately wait for its answer longer than the stall limit (a command that runs OMP for a while). */
function isSlowCommand(command: RpcCommand): boolean {
	return command.type === "prompt" && command.message.trimStart().startsWith("/");
}

export class RpcSession {
	readonly #channel: RpcChannel;
	readonly #timers: RpcSessionTimers;
	readonly #options: RpcSessionOptions;
	readonly #listeners = new Set<(output: RpcSessionOutput) => void>();
	readonly #frames = new RpcFrameReader();
	readonly #btw: BtwChannel;
	readonly #pendingCommands = new Map<string, PendingCommand>();
	readonly #subagentReferences = new Set<string>();
	/** Session-bound, sequence-checked acceptance of the Desk liveness signal (ADR-0053). */
	readonly #agentLiveness = new AgentLivenessGuard();
	readonly #requests = new Map<string, Promise<SendOutcome>>();
	readonly #queueRequests = new Map<string, Promise<RemoveQueuedOutcome>>();
	readonly #abortRequests = new Map<string, Promise<AbortRestoreOutcome>>();
	readonly #ledger: LedgerEntry[] = [];
	/** Prompts whose `prompt_result` said `error`, until the next reconcile pass tells whether their text reached the conversation. */
	readonly #failedPrompts: { entry: LedgerEntry; error: ChatPromptError | null }[] = [];
	/** The Stop that holds the anchor of the turn and has not decided (ADR-0082); its fence refuses every other mutation. */
	#withdrawal: Withdrawal | null = null;
	/** Clears the TODO row of a fully closed list after OMP's delay (`src/host/rpc/todo-hud.ts`). */
	readonly #todoHud: TodoHudClock;
	/** What the session file last said about the latest durable todo list and its row. */
	#todoHudHistory: TodoHudHistory | null = null;

	#model: ChatModel;
	#epochCounter = 0;
	#commandRevision = 0;
	#reader: HistoryPort | null = null;
	#tailRows: number;
	#lastSeq: number;
	/** Last raw entry id known durable (the `get_entries { since }` cursor); null = a full read is needed. */
	#cursor: string | null = null;
	#boundFile: string | null;
	#boundId: string | null = null;
	#identityVerified = false;
	#nativeStateUnanswered = false;
	#stateAnswerRevision = 0;
	/**
	 * Counts the child's `queue_update` frames. OMP can cut a `get_state` queue before a dequeue it then reports in a
	 * `queue_update`, yet write the answer after that frame (a read sent while an abort runs is answered behind it);
	 * folding that answer would bring back a message already delivered, and OMP coalesces, so nothing would remove it.
	 */
	#queueRevision = 0;
	#fileMaterialized: boolean;
	#slashArmed = false;
	#internalSeq = 0;
	/** Takes the next `command_output` line while a manual maintenance pass waits for its report. */
	#maintenanceReport: ((outcome: string | null | typeof PASS_STOPPED) => void) | null = null;
	/**
	 * A manual `/compact` that OMP acknowledged is waiting for its report: a Stop OMP answers ends it, because
	 * `AgentSession.abort` awaits the pass's cleanup (`isCompacting` released) before the answer and a pass
	 * interrupted by the user prints nothing. `/shake` is not stoppable: it has no pass to wait for.
	 */
	#maintenanceStoppable = false;
	/**
	 * The explicit `/context` request in flight, from admission until its result is returned (ADR-0063). It fences every
	 * mutation like a navigation does (`#controlRefusal`), is bound to the native identity it started under, and
	 * takes the first `command_output` that is a report while it waits; the frame itself still renders.
	 */
	#contextRequest: ContextRequest | null = null;
	/** Prompts, steers and follow-ups written and not yet acknowledged. */
	#userInputInFlight = 0;
	#unsubscribe: (() => void) | null = null;
	#startPromise: Promise<void> | null = null;
	#paint: Promise<void> = Promise.resolve();
	#readySeen = false;
	#readyWaiters: Array<(ok: boolean) => void> = [];
	#supportsV2 = false;
	#rpcProtocol: 1 | 2 | null = null;
	#updates = new Map<string, string>();
	#updateTimer: unknown = null;
	#updatesFlushedAt = Number.NEGATIVE_INFINITY;
	#reconcileRunning = false;
	#reconcileAgain = false;
	#reconcileAttempts = 0;
	/** A full read checking pending rows against the file's other branches is in flight. */
	#offPathCheck = false;
	#reconcileTimer: unknown = null;
	/** The timer, in-flight read and queued re-read of the `get_state` readback that ends a state OMP cannot announce (async work, a compaction). */
	#stateReadbackTimer: unknown = null;
	#stateReadbackPending = false;
	#stateReadbackAgain = false;
	#needFull = false;
	#resyncScheduled = false;
	#reattaching = false;
	#establishing = false;
	#dropDuringEstablish = false;
	/** A reattached session is shown live and read-only while its state read is out; identity is proved only by the answer. */
	#awaitingProof = false;
	/** One `#resync` is running: a scheduled one must not start a second. */
	#resyncRunning = false;
	#disposed = false;
	#ended = false;
	#stderr = "";
	/** The unfinished last line of stderr, kept only to find OMP's slow-start notices. */
	#stderrLine = "";
	/** Slow-start notices seen while an attach waits for its answer; null when no attach is pending. */
	#heldStartNotices: string[] | null = null;
	/** The slow-start notices already logged. OMP stops writing them once it is ready, so this stays small. */
	readonly #loggedStartNotices = new Set<string>();
	#protocolErrors = 0;
	#resyncs = 0;
	#historyFallbacks = 0;
	#unrenderableDialogs = 0;
	#frameFailures = 0;
	#watchdogProbes = 0;
	#recoveries = 0;
	#lastActivityAt = 0;
	#watchdogTimer: unknown = null;
	#watchdogRunning = false;
	#lastFrameResyncAt = Number.NEGATIVE_INFINITY;
	/** The stall monitor's timer, the stall in progress (the link delivered no frame), and whether its probe is out. */
	#stallTimer: unknown = null;
	#stall: { at: number; lastFrameAt: number } | null = null;
	#linkProbe: { startedAt: number; state: "pending" | "ok" | "failed" } | null = null;
	/** The oldest command already reported as unanswered while frames were still arriving (reported once). */
	#starvedReported: PendingCommand | null = null;
	#quietReportedAt: number | null = null;
	#trafficMark: { at: number; traffic: RpcChannelTraffic } | null = null;
	/** Lines received since the last attach began. */
	#linesSinceAttach = 0;
	/** The broker connection ended on its own: the reattach log says so. */
	#lossyAttach = false;
	/** The attach being established found the broker's ring past this window's cursor: lines between the two are gone. */
	#ringGap = false;
	/** While the link is stalled: the timer that re-reads the session file so the reply shows. */
	#fileFollowTimer: unknown = null;
	#offPathFromFileLogged = false;
	#autoRecoveryAttempt = 0;
	#autoRecoveryTimer: unknown = null;
	#mutationFence: string | null = null;
	#rotationAllowed = false;
	#identityAcceptance: Promise<void> | null = null;
	/** The continuation being adopted; every other identity judgement waits for it, so one move is accepted once. */
	#continuation: Promise<boolean> | null = null;
	#freshFence = false;
	#resetPhase: ResetPhase | null = null;
	/** Model and thinking choices OMP could not take when they were made; sent in order as soon as it can. */
	#held: HeldChoices = NO_HELD;
	#heldFlush: Promise<HeldFlush> | null = null;
	readonly #navigateRequests = new Map<string, Promise<NavigateOutcome>>();
	readonly #clearRequests = new Map<string, Promise<ClearOutcome>>();
	#deferredClear: DeferredClear | null = null;
	/** The navigation command in flight: its internal id, its request id, the coded errors OMP reported, its waiter. */
	#navigation: { id: string; requestId: string; errorPath: string; errors: string[]; finish?(how: NavigationWait): void; waitEnded: boolean } | null = null;
	/**
	 * A navigation whose answer never came: its handler may still move the leaf, so every mutation stays refused
	 * until its late `prompt_result`, its marker on the active path, or the end of the process.
	 */
	#navigationFence: { id: string; requestId: string; clear?: true } | null = null;
	#reconcileIdleWaiters: (() => void)[] = [];
	/** Reads that replaced or extended the model with what the process holds; a navigation compares it across its re-sync. */
	#authoritativeReads = 0;
	/** The reader's file re-ids at load (version < 3): its ids are not the process's, so older rows cannot load by id. */
	#readerLegacyIds = false;
	/** Desk's host tools (ADR-0055); `null` when the session was started without a provider. */
	readonly #hostCalls: HostToolCalls | null;
	readonly #hostRegistration: HostToolRegistration | null;
	#hostToolsListener: { dispose(): void } | null = null;
	/** The broker of the current attachment pins unanswered host calls (`hostToolRetention`). */
	#hostRetention = false;
	/** Counts attachments; a registration is sent once per attachment. */
	#hostAttach = 0;
	#hostRegisteredAttach = -1;
	/** The tool set changed while commands could not be sent: the live transition registers it again. */
	#hostToolsDirty = false;
	#hostNoticePending = false;
	#hostNoticeShown = false;
	/** The broker line `seq` of the frame being folded (host calls compare it with the attach boundary). */
	#lineSeq = 0;

	constructor(options: RpcSessionOptions) {
		this.#options = options;
		this.#channel = options.channel;
		this.#timers = options.timers ?? SYSTEM_TIMERS;
		this.#tailRows = options.tailRows ?? DEFAULT_TAIL_ROWS;
		this.#lastSeq = options.initialSeq ?? 0;
		this.#boundFile = options.sessionFile;
		this.#fileMaterialized = options.sessionFile !== null;
		this.#model = { ...createChatModel(), epoch: { nonce: options.hostNonce, counter: 0 } };
		this.#todoHud = new TodoHudClock({
			timers: this.#timers,
			current: () => this.#model.todo,
			history: () => this.#todoHudHistory,
			readDelay: options.readTodoClearDelay,
			hide: () => this.#applyLocal({ type: "todo_hud_hide" }),
		});
		this.#btw = new BtwChannel({
			send: command => this.#sendBtw(command),
			emit: output => { if (this.#live) this.#emit({ type: "btw", epoch: this.epoch, output }); },
		});
		const provider = options.hostTools;
		if (provider === undefined) {
			this.#hostCalls = null;
			this.#hostRegistration = null;
		} else {
			const calls = new HostToolCalls({
				conversationId: () => this.#boundFile ?? this.#boundId ?? "",
				writeLine: line => this.#channel.writeLine(line),
				inputOwned: () => this.#channel.inputOwned,
				ownerGeneration: () => this.#channel.ownerGeneration,
				tools: () => provider.tools(),
				timers: this.#timers,
				log: this.#options.log ?? silentLogger,
			});
			this.#hostCalls = calls;
			this.#hostRegistration = new HostToolRegistration({
				provider,
				calls,
				send: tools => this.#sendHostTools(tools),
				canSend: () => !this.#disposed && !this.#ended && this.#hostRetention,
				log: this.#options.log ?? silentLogger,
			});
		}
	}

	get model(): ChatModel {
		return this.#model;
	}

	/** A fresh, identity-checked provider-facing inventory for host-only views. */
	async readToolDescriptors(): Promise<readonly RpcToolDescriptor[] | null> {
		if (this.#disposed || this.#ended || !this.#live || !this.#identityVerified) return null;
		const epoch = this.#epochCounter;
		const state = await this.#fetchState();
		if (state === null || this.#disposed || this.#ended || !this.#live ||
			epoch !== this.#epochCounter || this.#identityMismatch(state, false) !== null) return null;
		return state.dumpTools;
	}

	get phase(): ChatPhase {
		return this.#model.phase;
	}

	get epoch(): ChatEpoch {
		return { nonce: this.#options.hostNonce, counter: this.#epochCounter };
	}

	/** The side questions of this session (`/btw`), outside the conversation model. */
	get btw(): BtwChannel {
		return this.#btw;
	}

	/** The exact file the process serves: the binding, or the path learned for a new conversation. */
	get sessionFile(): string | null {
		return this.#boundFile;
	}

	get sessionId(): string | null {
		return this.#boundId;
	}

	/** Same-native evidence; reattaching or transcript events cannot establish command responsiveness. */
	get nativeStateUnanswered(): boolean {
		return this.#nativeStateUnanswered && !this.#disposed && !this.#ended;
	}

	/** Whether an explicit Restart (stop this process, reopen the saved file) may be offered: an unanswered state request or a process that no longer serves this conversation. */
	get restartOffered(): boolean {
		if (this.#disposed || this.#ended) return false;
		return this.#nativeStateUnanswered || (this.#model.phase === "failed" && isIdentityRpcFailure(this.#model.code));
	}

	/** The last broker line seq folded; a restarted host may resume from it. */
	get lastSeq(): number {
		return this.#lastSeq;
	}

	diagnostics(): RpcSessionDiagnostics {
		return {
			frames: this.#frames.counters,
			protocolErrors: this.#protocolErrors,
			resyncs: this.#resyncs,
			historyFallbacks: this.#historyFallbacks,
			unrenderableDialogs: this.#unrenderableDialogs,
			frameFailures: this.#frameFailures,
			watchdogProbes: this.#watchdogProbes,
			recoveries: this.#recoveries,
			stderrTail: this.#stderr,
			lastSeq: this.#lastSeq,
		};
	}

	subscribe(listener: (output: RpcSessionOutput) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	/** The authoritative snapshot of the current state, for a page that attaches now. */
	snapshot(): ChatSnapshotPayload {
		return snapshotOf(this.#model, this.epoch);
	}

	setMutationFence(reason: string | null): void {
		this.#mutationFence = reason;
		this.#syncHeld();
	}

	/** Shared admission for Desk lifecycle mutations; acquired synchronously before their first await. */
	admitReplacement(): boolean {
		this.cancelDeferredClear();
		if (this.#clearRefusal(false) !== null) return false;
		this.setMutationFence("replacement");
		return true;
	}

	async readSettlement(): Promise<RpcSettlementState | null> {
		if (this.#disposed || this.#ended || !this.#live) return null;
		const state = await this.#fetchState();
		if (state === null || this.#disposed || this.#ended || !this.#live || this.#identityMismatch(state, false) !== null) return null;
		return {
			sessionFile: state.sessionFile,
			sessionId: state.sessionId,
			settled: state.isSettled && !state.lite.isCompacting,
			hasContent: state.messageCount === null ? null : state.messageCount > 0,
		};
	}

	/** Only the owning lifecycle calls this after consent while ordinary input is fenced. */
	async abortForShutdown(): Promise<SendOutcome> {
		const outcome = await this.#sendInternal({ type: "abort" });
		return outcome.status === "accepted" ? { status: "accepted", agentInvoked: null } : outcome;
	}

	/**
	 * Run the attach sequence. Resolves when the session reached `live`, `stopped` or `failed` for the first time;
	 * never rejects (a failure is a `failed` phase with a bounded code).
	 */
	start(): Promise<void> {
		this.#startPromise ??= this.#run();
		return this.#startPromise;
	}

	/** Stop reading and drop the connection. The child is untouched. Idempotent. */
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#unsubscribe?.();
		this.#unsubscribe = null;
		this.#dropUpdates();
		this.#clearReconcileTimer();
		this.#clearStateReadbackTimer();
		this.#disarmWatchdog();
		this.#clearAutoRecovery();
		this.#todoHud.dispose();
		this.#endDeferredClear({ status: "refused", reason: "not-live" });
		this.#failAllCommands("closed");
		this.#maintenanceReport?.(null);
		this.#maintenanceReport = null;
		this.#maintenanceStoppable = false;
		this.#contextRequest?.capture(null);
		this.#contextRequest = null;
		for (const waiter of this.#readyWaiters.splice(0)) waiter(false);
		this.#hostToolsListener?.dispose();
		this.#hostToolsListener = null;
		this.#hostCalls?.dispose();
		this.#channel.disconnect();
		this.#listeners.clear();
	}

	/** Send a prompt. Exactly-once per `requestId`: a repeat returns the first outcome. */
	prompt(request: PromptRequest): Promise<SendOutcome> {
		return this.#once(request.requestId, async () => {
			const verdict = classifySlashInput(request.text, this.#model.commands);
			if (verdict.denied) return { status: "refused", reason: "slash-denied", command: verdict.command };
			if (/^\s*\/fresh\s*$/i.test(request.text)) {
				const outcome = await this.fresh(request.requestId);
				return outcome.status === "done" ? { status: "accepted", agentInvoked: false }
					: outcome.status === "unconfirmed" ? { status: "unconfirmed" }
					: { status: "refused", reason: outcome.reason === "busy" || outcome.reason === "jobs" ? "busy" : "rejected" };
			}
			const refusal = this.#controlRefusal() ?? await this.#applyHeldBeforeSend() ?? this.#controlRefusal();
			if (refusal !== null) return { status: "refused", reason: refusal };
			return this.#sendPrompt(request, request.streamingBehavior ?? "steer");
		});
	}

	/** The `prompt` command itself: accounted like any prompt (ledger entry until its `prompt_result`, slash identity re-check). */
	#sendPrompt(request: PromptRequest, streamingBehavior: "steer" | "followUp"): Promise<SendOutcome> {
		this.cancelDeferredClear();
		this.#slashArmed = request.text.trimStart().startsWith("/");
		const kind = anchorKind(request.text, this.#model.commands);
		this.#remember({ requestId: request.requestId, text: request.text, sentAt: this.#timers.now(), unconfirmed: false, images: request.images ?? [], verbatim: kind === "plain" || kind === "skill", anchor: this.#newAnchor(request) });
		return this.#sendUser(request.requestId, {
			type: "prompt",
			message: request.text,
			...(request.images !== undefined && request.images.length > 0 ? { images: request.images } : {}),
			streamingBehavior,
		}).then(outcome => {
			// OMP 18.12.2 acknowledges a prompt that starts the agent bare (`agentInvoked` comes with the `prompt_result`); only an
			// acknowledgement that says the agent is not invoked (a command OMP ran itself), a refusal or an unknown fate disarms.
			const entry = this.#ledger.find(item => item.requestId === request.requestId);
			if (entry !== undefined && (outcome.status === "refused" || (outcome.status === "accepted" && outcome.agentInvoked === false))) {
				entry.quiet = true;
				entry.images = [];
			}
			if (entry !== undefined && entry.anchor !== null) entry.anchor = outcome.status === "accepted" && outcome.agentInvoked !== false ? { ...entry.anchor, armed: true } : null;
			return outcome;
		});
	}

	/**
	 * The anchor of a prompt that starts a turn (ADR-0082): none unless nothing runs, nothing waits (no queue, no dialog,
	 * no unreconciled row, no other prompt in the ledger) and OMP takes the text as plain input, a template or a skill.
	 */
	#newAnchor(request: PromptRequest): Anchor | null {
		const model = this.#model;
		if (this.#ledger.some(entry => entry.quiet !== true) || model.working || model.state?.isStreaming === true || !model.settled || model.asyncPaused || model.uiRequest !== null || (model.state?.queuedMessageCount ?? 0) > 0) return null;
		if (model.state?.isCompacting === true || model.maintenance?.status === "working") return null;
		if ([...model.pending.values()].some(row => !row.unsaved && row.hidden !== true)) return null;
		const kind = anchorKind(request.text, model.commands);
		return kind === null ? null : { kind, images: request.images ?? [], baselineId: model.durableCount > 0 ? model.entries[model.durableCount - 1]!.id : null, armed: false };
	}

	/**
	 * OMP's `steer` and `follow_up` queue the text as it is (and refuse an extension command's), and only `prompt` acts on a
	 * `/skill:<name>` invocation (`dispatchRpcSkillPrompt`, which queues the expanded skill under the same `streamingBehavior`) or a
	 * leading slash command (`executeAcpBuiltinSlashCommand` runs a builtin at once, `session.prompt` runs an extension command at once
	 * and queues a custom or file command's expansion). OMP's terminal UI sends everything typed during a turn through
	 * `session.prompt(text, {streamingBehavior: "steer"})`, so a message that invokes a listed skill or starts with a listed command goes
	 * as a `prompt` with the queue the user chose, refused like a prompt when its command is denied, and OMP decides what it does
	 * mid-turn. Everything else keeps its own command.
	 */
	steer(request: MessageRequest): Promise<SendOutcome> {
		return this.#once(request.requestId, async () => {
			const refusal = this.#controlRefusal() ?? await this.#applyHeldBeforeSend() ?? this.#controlRefusal();
			if (refusal !== null) return { status: "refused", reason: refusal };
			if (routesAsPrompt(request.text, this.#model.commands)) {
				const verdict = classifySlashInput(request.text, this.#model.commands);
				return verdict.denied ? { status: "refused", reason: "slash-denied", command: verdict.command } : this.#sendPrompt(request, "steer");
			}
			this.cancelDeferredClear();
			return this.#sendUser(request.requestId, {
				type: "steer",
				message: request.text,
				...(request.images !== undefined && request.images.length > 0 ? { images: request.images } : {}),
			});
		});
	}

	followUp(request: MessageRequest): Promise<SendOutcome> {
		return this.#once(request.requestId, async () => {
			const refusal = this.#controlRefusal() ?? await this.#applyHeldBeforeSend() ?? this.#controlRefusal();
			if (refusal !== null) return { status: "refused", reason: refusal };
			if (routesAsPrompt(request.text, this.#model.commands)) {
				const verdict = classifySlashInput(request.text, this.#model.commands);
				return verdict.denied ? { status: "refused", reason: "slash-denied", command: verdict.command } : this.#sendPrompt(request, "followUp");
			}
			this.cancelDeferredClear();
			return this.#sendUser(request.requestId, {
				type: "follow_up",
				message: request.text,
				...(request.images !== undefined && request.images.length > 0 ? { images: request.images } : {}),
			});
		});
	}

	/**
	 * Take pending user messages out of OMP's queues, one `remove_queued_message` per item, in the order given.
	 * OMP matches the exact queue-chip text and removes the first match, so a message it delivered before the
	 * command ran answers `gone` — never dropped and never removed twice. A command whose answer was lost is
	 * `unknown` and is never resent; the queue readback that follows shows what is left. Exactly-once per `requestId`.
	 */
	removeQueued(requestId: string, items: readonly QueuedRef[]): Promise<RemoveQueuedOutcome> {
		if (!REQUEST_ID_PATTERN.test(requestId)) return Promise.resolve({ status: "refused", reason: "bad-request-id" });
		const known = this.#queueRequests.get(requestId);
		if (known !== undefined) return known;
		const promise = this.#removeQueued(items);
		this.#queueRequests.set(requestId, promise);
		if (this.#queueRequests.size > MAX_REMEMBERED_REQUESTS) {
			const oldest = this.#queueRequests.keys().next();
			if (oldest.done !== true) this.#queueRequests.delete(oldest.value);
		}
		return promise;
	}

	async #removeQueued(items: readonly QueuedRef[]): Promise<RemoveQueuedOutcome> {
		const refusal = this.#controlRefusal();
		if (refusal !== null) return { status: "refused", reason: refusal };
		const removals: QueueRemoval[] = [];
		// After an unconfirmed command the link or the child is suspect and its serial queue may still hold that
		// command: later items are not sent (still queued as far as this host knows), which also bounds how long
		// one request can take to one command timeout.
		let halted = false;
		for (const item of items) {
			if (halted || this.#controlRefusal() !== null) {
				removals.push({ queue: item.queue, text: item.text, status: "failed" });
				continue;
			}
			const outcome = await this.#sendInternal({ type: "remove_queued_message", message: item.text, queue: item.queue });
			const removal: QueueRemoval =
				outcome.status === "unconfirmed"
					? { queue: item.queue, text: item.text, status: "unknown" }
					: outcome.status === "refused"
						? { queue: item.queue, text: item.text, status: "failed" }
						: parseRemoval(item, outcome.response.data);
			if (removal.status === "unknown") halted = true;
			removals.push(removal);
		}
		return { status: "done", removals };
	}

	/**
	 * Stop the running turn the way the TUI's Escape does: `abort_and_restore_queue` withdraws the user's queued
	 * messages before aborting, so neither the aborted turn nor OMP's stranded-queue drain can run them, and hands
	 * them back for the draft. Queues behind any command the child is already running (serial FIFO), so the answer is
	 * awaited past the longest serial command. An OMP without the command (before 18.8.5) gets a plain `abort`: the
	 * turn still stops, and its queue stays in OMP, where the dock keeps showing it. Exactly-once per `requestId`.
	 *
	 * With `takeBack` (ADR-0082) a Stop right after the send also takes the message that started the turn out of the
	 * conversation when the turn has done nothing the user would count as an answer or an action: see {@link #withdraw}.
	 * The plain `abort` fallback never does, because OMP's drain starts the next turn from a queue that is still there.
	 */
	abortAndRestore(requestId: string, options: { takeBack?: boolean } = {}): Promise<AbortRestoreOutcome> {
		if (!REQUEST_ID_PATTERN.test(requestId)) return Promise.resolve({ status: "refused", reason: "bad-request-id" });
		const known = this.#abortRequests.get(requestId);
		if (known !== undefined) return known;
		const promise = (async (): Promise<AbortRestoreOutcome> => {
			const refusal = this.#controlRefusal(true);
			if (refusal !== null) return { status: "refused", reason: refusal };
			// Taken before the first await: a second Stop finds no anchor.
			const withdrawal = options.takeBack === true ? this.#takeAnchor() : null;
			this.#applyLocal({ type: "abort_requested" });
			try {
				const response = await this.#send(`${VSC_ID_PREFIX}${requestId}`, { type: "abort_and_restore_queue" }, ABORT_RESTORE_TIMEOUT_MS);
				if (response.success) {
					this.#endStoppedPass();
					const restored = parseRestoredQueue(response.data);
					if (withdrawal === null) return { status: "accepted", restored };
					// The queue has already left OMP: whatever goes wrong deciding about the message, the Stop still hands it back.
					try {
						return await this.#withdraw(withdrawal, restored);
					} catch {
						return { status: "accepted", restored };
					}
				}
				if (response.error !== "Unknown command: abort_and_restore_queue") return { status: "refused", reason: "rejected" };
				const fallback = await this.#sendInternal({ type: "abort" });
				if (fallback.status === "accepted") this.#endStoppedPass();
				return fallback.status === "accepted" ? { status: "accepted", restored: { entries: [], imagesDropped: false, truncated: false } } : fallback;
			} catch (error) {
				return this.#failureOutcome(error, requestId);
			} finally {
				if (withdrawal !== null && this.#withdrawal === withdrawal) {
					this.#withdrawal = null;
					this.#syncHeld();
				}
			}
		})();
		this.#abortRequests.set(requestId, promise);
		if (this.#abortRequests.size > MAX_REMEMBERED_REQUESTS) {
			const oldest = this.#abortRequests.keys().next();
			if (oldest.done !== true) this.#abortRequests.delete(oldest.value);
		}
		return promise;
	}

	/**
	 * Take the anchor of the turn out of its ledger entry for this Stop, or none: no armed anchor, one a Stop already
	 * took, or a turn that can no longer qualify (a tool call, a second request, text older than the grace). In that last
	 * case the Stop is today's Stop with no extra wait. Otherwise the Stop holds every other mutation until it decides.
	 */
	#takeAnchor(): Withdrawal | null {
		if (this.#withdrawal !== null) return null;
		const entry = this.#ledger.find(item => item.anchor?.armed === true);
		const anchor = entry?.anchor ?? null;
		if (entry === undefined || anchor === null) return null;
		entry.anchor = null;
		const elapsedMs = this.#timers.now() - entry.sentAt;
		const model = this.#model;
		if (!mayStillWithdraw(model.entries, anchor.baselineId, { stream: model.stream, activeTools: model.activeTools.size }, elapsedMs)) return null;
		this.#withdrawal = { anchor, promptRequestId: entry.requestId, text: entry.text, elapsedMs, result: null, wake: null };
		return this.#withdrawal;
	}

	/**
	 * The decision after OMP answered the Stop: wait (bounded) until the turn has settled and the anchor's own
	 * `prompt_result` is in, re-read the branch until every row is reconciled, then decide with `withdrawVerdict`:
	 * `remove` moves the leaf past the message through the Rewind path, `dropped` (OMP never wrote the prompt) needs no
	 * move, anything else leaves the Stop as it was. A move that failed says `kept`; one OMP did not answer says
	 * `unconfirmed`, and the draft returns either way it may have happened.
	 */
	async #withdraw(withdrawal: Withdrawal, restored: RestoredQueue): Promise<AbortRestoreOutcome> {
		const unchanged: AbortRestoreOutcome = { status: "accepted", restored };
		if (!await this.#awaitWithdrawalSettled(withdrawal)) return unchanged;
		for (let pass = 1; ; pass += 1) {
			await this.#reconcileSettled();
			if (!this.#hasUnreconciledRows()) break;
			if (pass >= WITHDRAW_READ_PASSES) return unchanged;
			await new Promise<void>(resolve => this.#timers.setTimeout(resolve, REBUILD_RETRY_MS));
		}
		if (!this.#live) return unchanged;
		const model = this.#model;
		const { anchor } = withdrawal;
		const verdict = withdrawVerdict({ entries: model.entries.slice(0, model.durableCount), baselineId: anchor.baselineId, kind: anchor.kind, text: withdrawal.text, elapsedMs: withdrawal.elapsedMs, result: withdrawal.result });
		const draft = (unconfirmed: boolean): StopWithdrawal => ({ status: "withdrawn", text: withdrawal.text, images: anchor.images, unconfirmed });
		switch (verdict.action) {
			case "keep":
				return unchanged;
			case "dropped": {
				// The same prompt may also have come back in the queue; the composer gets it once.
				const duplicate = restored.entries.findIndex(entry => entry.text === withdrawal.text);
				return { status: "accepted", restored: duplicate < 0 ? restored : { ...restored, entries: restored.entries.filter((_, index) => index !== duplicate) }, withdrawal: draft(false) };
			}
			case "remove": {
				const moved = await this.#navigateOnce({ requestId: randomBytes(16).toString("hex"), kind: "rewind", targetId: verdict.targetId, expectedLeafId: model.leafId, summarize: false }, true);
				return { status: "accepted", restored, withdrawal: moved.status === "done" ? draft(false) : moved.status === "unconfirmed" ? draft(true) : { status: "kept" } };
			}
		}
	}

	/** Waits for what `#withdraw` needs before it reads the branch; false when the time ran out or the session is gone. */
	#awaitWithdrawalSettled(withdrawal: Withdrawal): Promise<boolean> {
		const ready = (): boolean => {
			const model = this.#model;
			return !this.#live || (withdrawal.result !== null && !model.working && model.state?.isStreaming !== true && model.settled && !model.asyncPaused);
		};
		if (ready()) return Promise.resolve(this.#live);
		return new Promise<boolean>(resolve => {
			const timer = this.#timers.setTimeout(() => {
				withdrawal.wake = null;
				resolve(false);
			}, WITHDRAW_SETTLE_MS);
			withdrawal.wake = () => {
				if (!ready()) return;
				this.#timers.clearTimeout(timer);
				withdrawal.wake = null;
				resolve(this.#live);
			};
		});
	}

	/** A row the host showed that the branch read does not hold yet: whether it is the message or its answer is unknown. */
	#hasUnreconciledRows(): boolean {
		return [...this.#model.pending.values()].some(row => !row.unsaved && row.hidden !== true);
	}

	/**
	 * Move queued follow-ups to the end of the steering queue (`promote_queued_message`), one per item, in order.
	 * OMP matches like a removal, so a follow-up it already delivered answers `gone`. Exactly-once per `requestId`.
	 */
	promoteQueued(requestId: string, items: readonly QueuedRef[]): Promise<RemoveQueuedOutcome> {
		if (!REQUEST_ID_PATTERN.test(requestId)) return Promise.resolve({ status: "refused", reason: "bad-request-id" });
		const known = this.#queueRequests.get(requestId);
		if (known !== undefined) return known;
		const promise = (async (): Promise<RemoveQueuedOutcome> => {
			const refusal = this.#controlRefusal();
			if (refusal !== null) return { status: "refused", reason: refusal };
			const removals: QueueRemoval[] = [];
			let halted = false;
			for (const item of items) {
				if (halted || item.queue !== "followUp" || this.#controlRefusal() !== null) {
					removals.push({ queue: item.queue, text: item.text, status: "failed" });
					continue;
				}
				const outcome = await this.#sendInternal({ type: "promote_queued_message", message: item.text });
				if (outcome.status === "unconfirmed") halted = true;
				removals.push(outcome.status === "unconfirmed" ? { queue: item.queue, text: item.text, status: "unknown" }
					: outcome.status === "refused" ? { queue: item.queue, text: item.text, status: "failed" }
						: isRecord(outcome.response.data) && outcome.response.data.promoted === true
							? { queue: item.queue, text: item.text, status: "removed", images: [], imagesDropped: false }
							: { queue: item.queue, text: item.text, status: "gone" });
			}
			return { status: "done", removals };
		})();
		this.#queueRequests.set(requestId, promise);
		if (this.#queueRequests.size > MAX_REMEMBERED_REQUESTS) {
			const oldest = this.#queueRequests.keys().next();
			if (oldest.done !== true) this.#queueRequests.delete(oldest.value);
		}
		return promise;
	}

	/**
	 * Move the active branch in place (ADR-0051): `/omp-desk-navigate` through `prompt`, then one re-sync through the
	 * ordinary reconcile serializer. Success is proven only by the marker carrying this `requestId` on the active path
	 * (the leaf or an ancestor of it); acknowledgements, results and errors only decide what to say otherwise. Never
	 * written to the prompt ledger, never a pending user row. Exactly-once per `requestId`.
	 */
	navigate(request: NavigateRequest): Promise<NavigateOutcome> {
		return this.#navigateOnce(request, false);
	}

	/**
	 * One navigation per request id. `own`: a Stop that took its message back makes it (ADR-0082): it passes the
	 * Stop's withdrawal fence, may target the user's skill invocation as well as a user message, and needs no draft
	 * (the Stop returns what was sent from its ledger entry).
	 */
	#navigateOnce(request: NavigateRequest, own: boolean): Promise<NavigateOutcome> {
		if (!NAVIGATE_REQUEST_ID.test(request.requestId)) return Promise.resolve({ status: "refused", reason: "bad-request-id" });
		const known = this.#navigateRequests.get(request.requestId);
		if (known !== undefined) return known;
		this.cancelDeferredClear();
		const promise = this.#navigate(request, own);
		this.#navigateRequests.set(request.requestId, promise);
		if (this.#navigateRequests.size > MAX_REMEMBERED_REQUESTS) {
			const oldest = this.#navigateRequests.keys().next();
			if (oldest.done !== true) this.#navigateRequests.delete(oldest.value);
		}
		return promise;
	}

	/** Why a navigation cannot start now, or null. Every check is on host-known state; OMP re-checks its own. */
	#navigationRefusal(request: NavigateRequest, own: boolean): NavigateRefusal | null {
		const control = this.#controlRefusal(own);
		if (control !== null) return control === "busy" ? "busy" : "not-live";
		const model = this.#model;
		if (model.state?.isCompacting === true || model.maintenance?.status === "working") return "compacting";
		// Anything that could still append to the branch or wake a turn: a turn, a dialog, queued input, async work.
		if (model.working || model.state?.isStreaming === true || model.uiRequest !== null || (model.state?.queuedMessageCount ?? 0) > 0 || !model.settled || model.asyncPaused) return "busy";
		// A prompt whose fate is unknown, or a row not reconciled yet that a rewrite would re-anchor onto the new branch.
		if (this.#ledger.some(entry => entry.unconfirmed) || [...model.pending.values()].some(row => !row.unsaved && row.hidden !== true)) return "busy";
		// Only the command this module registered: a same-named prompt template or skill would reach the model.
		if (!model.commands.some(command => command.name === NAVIGATE_COMMAND && command.source === "extension")) return "restart-needed";
		const durable = model.entries.slice(0, model.durableCount);
		if (model.leafId !== request.expectedLeafId && !leafReaches(durable, request.expectedLeafId)) return "stale";
		switch (request.kind) {
			case "rewind":
				return rewindTargets(durable).some(candidate => candidate.id === request.targetId) ? null : "target";
			case "undo":
				return undoOffer(durable, model.leafId)?.from === request.targetId ? null : "stale";
			case "switch":
				return model.branches.some(point => point.branches.some(branch => branch.tipId === request.targetId)) ? null : "target";
		}
	}

	async #navigate(request: NavigateRequest, own: boolean): Promise<NavigateOutcome> {
		let refusal = this.#navigationRefusal(request, own);
		if (refusal !== null) return { status: "refused", reason: refusal };
		// The model the request was checked against must be the one the command runs on.
		while (this.#reconcileRunning) await new Promise<void>(resolve => this.#reconcileIdleWaiters.push(resolve));
		refusal = this.#navigationRefusal(request, own);
		if (refusal !== null) return { status: "refused", reason: refusal };
		const sessionId = this.#model.header?.id ?? this.#boundId;
		if (sessionId === null) return { status: "refused", reason: "not-live" };
		// The draft comes from the entry the host holds: OMP's extension wrapper drops `editorText`/`editorImages`.
		const target = request.kind === "rewind" && !own ? this.#model.entries.find(entry => entry.id === request.targetId) : undefined;
		const id = `${INTERNAL_ID_PREFIX}${++this.#internalSeq}`;
		const wait = Promise.withResolvers<NavigationWait>();
		const navigation = { id, requestId: request.requestId, errorPath: NAVIGATE_ERROR_PATH, errors: [] as string[], finish: (how: NavigationWait) => wait.resolve(how), waitEnded: false };
		this.#navigation = navigation;
		const timer = this.#timers.setTimeout(() => wait.resolve("timeout"), request.summarize ? NAVIGATE_SUMMARY_RESULT_MS : NAVIGATE_RESULT_MS);
		// Set from the send's callback when nothing was written; `as` keeps it from narrowing to `null`.
		let notSent = null as NavigateRefusal | null;
		const message = encodeNavigateCommand({ v: 1, requestId: request.requestId, kind: request.kind, sessionId, expectedLeafId: request.expectedLeafId, targetId: request.targetId, summarize: request.summarize });
		// No `streamingBehavior`: if the text ever reached the model during a race, OMP refuses it as busy instead of
		// queueing it as a steer. The acknowledgement comes when OMP routed the command, before its handler ran.
		this.#send(id, { type: "prompt", message }).then(
			ack => {
				if (!ack.success) navigation.finish("rejected");
				else if (isRecord(ack.data) && ack.data.agentInvoked === false) navigation.finish("local");
				else if (isRecord(ack.data) && ack.data.agentInvoked === true) navigation.finish("fell-through");
			},
			(error: unknown) => {
				const failure = this.#failureOutcome(error, null);
				if (failure.status === "refused") notSent = failure.reason === "not-owner" ? "not-owner" : failure.reason === "not-live" ? "not-live" : "failed";
				navigation.finish(failure.status === "refused" ? "rejected" : "lost");
			},
		);
		const how = await wait.promise;
		this.#timers.clearTimeout(timer);
		this.#navigation = null;
		this.#syncHeld();
		if (notSent !== null) return { status: "refused", reason: notSent };
		// The command reached the model as text: stop that turn before it does anything.
		if (how === "fell-through") void this.#sendInternal({ type: "abort" });
		if (how === "timeout" || how === "lost") this.#navigationFence = { id, requestId: request.requestId };
		const reads = this.#authoritativeReads;
		await this.#reconcileSettled();
		const read = this.#authoritativeReads !== reads;
		const durable = this.#model.entries.slice(0, this.#model.durableCount);
		const marker = durable.map(entry => navigationMarker(entry)).find(found => found?.requestId === request.requestId) ?? null;
		if (marker !== null) {
			if (this.#navigationFence?.requestId === request.requestId) this.#navigationFence = null;
			this.#syncHeld();
			let draft: RewindDraft | null = null;
			if (target !== undefined) {
				const copy = structuredClone(target);
				const file = this.#boundFile ?? this.#options.sessionFile;
				await resolveBlobImages(copy, file === null ? null : blobsDirectoryFor(file), { bytes: 0 });
				draft = rewindDraft(copy);
			}
			return { status: "done", kind: marker.kind, summarized: marker.summarized, raced: marker.raced === true, draft };
		}
		if (how === "fell-through") return { status: "refused", reason: "failed" };
		// A coded refusal is thrown before anything moved, so it stands without the re-read.
		if (navigation.errors.length > 0) return { status: "refused", reason: this.#navigateRefusalOf(navigation.errors) };
		return read && (how === "result" || how === "local" || how === "rejected") ? { status: "refused", reason: "failed" } : { status: "unconfirmed" };
	}

	#navigateRefusalOf(errors: readonly string[]): NavigateRefusal {
		const code = navigateErrorCode(errors[0]);
		return code === "bad-request" || code === "mode" ? "failed" : code;
	}

	/**
	 * Clear model context and rotate provider state (ADR-0059): boundary/reload, supported `/fresh`, then confirmation.
	 * Success requires the marker carrying this request id and a reset boundary on the reconciled active path.
	 * Detach-induced results never prove handler completion. Exactly once per request id; no prompt-ledger row.
	 * Shares navigation's in-flight slot and fence, including uncertain acknowledgements.
	 */
	clear(requestId: string, onDeferred?: (reason: ClearDeferrable) => void): Promise<ClearOutcome> {
		if (!NAVIGATE_REQUEST_ID.test(requestId)) return Promise.resolve({ status: "refused", reason: "bad-request-id" });
		const known = this.#clearRequests.get(requestId);
		if (known !== undefined) return known;
		const promise = this.#clearOrDefer(requestId, onDeferred);
		this.#clearRequests.set(requestId, promise);
		if (this.#clearRequests.size > MAX_REMEMBERED_REQUESTS) {
			const oldest = this.#clearRequests.keys().next();
			if (oldest.done !== true) this.#clearRequests.delete(oldest.value);
		}
		return promise;
	}

	/**
	 * A clear OMP is not ready for yet runs when it is, if the only thing in the way passes by itself (an interrupted
	 * turn not settled yet, a message waiting in OMP's queue, a sent message not confirmed yet) and the caller can show
	 * the wait (`onDeferred`). It then goes through `#clear` unchanged, with all its fencing and confirmation. Without
	 * a caller that shows it, or for any other reason, the clear is refused as before.
	 */
	#clearOrDefer(requestId: string, onDeferred: ((reason: ClearDeferrable) => void) | undefined): Promise<ClearOutcome> {
		if (this.#deferredClear !== null) return Promise.resolve({ status: "refused", reason: "clear-pending" });
		const block = this.#clearBlock();
		if (onDeferred === undefined || block === null || !block.deferrable || !this.#hasClearCommand()) return this.#clear(requestId);
		return new Promise<ClearOutcome>(resolve => {
			const timer = this.#timers.setTimeout(() => this.#expireDeferredClear(), CLEAR_DEFER_MS);
			this.#deferredClear = { requestId, header: this.#model.header?.id ?? null, bound: this.#boundId, timer, resolve };
			this.#setClearPending(block.reason);
			onDeferred(block.reason);
		});
	}

	/** Drop a waiting clear because the user sent a message or started another command. Nothing was written to OMP. */
	cancelDeferredClear(): void {
		this.#endDeferredClear({ status: "refused", reason: "cancelled" });
	}

	#endDeferredClear(outcome: ClearOutcome): void {
		const pending = this.#deferredClear;
		if (pending === null) return;
		this.#deferredClear = null;
		this.#timers.clearTimeout(pending.timer);
		this.#setClearPending(null);
		pending.resolve(outcome);
	}

	#setClearPending(pending: ClearDeferrable | null): void {
		if (this.#model.clearPending === pending) return;
		if (this.#live && !this.#disposed) this.#applyLocal({ type: "clear_pending", pending });
		else this.#model = { ...this.#model, clearPending: pending };
	}

	/** Run the waiting clear once nothing blocks it; end it when its session stopped or changed. Called after every model change. */
	#syncDeferredClear(): void {
		const pending = this.#deferredClear;
		if (pending === null) return;
		if (this.#disposed || this.#ended) { this.#endDeferredClear({ status: "refused", reason: "not-live" }); return; }
		if ((this.#model.header?.id ?? null) !== pending.header || this.#boundId !== pending.bound) { this.#endDeferredClear({ status: "refused", reason: "session" }); return; }
		const block = this.#clearBlock();
		if (block !== null) {
			// What the page says it waits for follows what is in the way now, while that is still something that passes.
			if (block.deferrable) this.#setClearPending(block.reason);
			return;
		}
		this.#deferredClear = null;
		this.#timers.clearTimeout(pending.timer);
		// Same path as an immediate clear: its synchronous prefix takes the shared mutation slot before anything else can.
		const run = this.#clear(pending.requestId);
		this.#setClearPending(null);
		void run.then(pending.resolve);
	}

	/** The wait ran out: the precise reason the clear still cannot run. */
	#expireDeferredClear(): void {
		this.#syncDeferredClear();
		if (this.#deferredClear === null) return;
		this.#endDeferredClear({ status: "refused", reason: this.#clearBlock()?.reason ?? "failed" });
	}

	#hasClearCommand(): boolean {
		return this.#model.commands.some(command => command.name === CLEAR_COMMAND && command.source === "extension");
	}

	/** Why a clear cannot start now, or null. Every check is on host-known state; OMP re-checks its own. */
	#clearRefusal(requireCommand = true): ClearRefusal | null {
		return this.#clearBlock(requireCommand)?.reason ?? null;
	}

	/**
	 * What a fork of this session starts from, or why it cannot start now. Only what the host knows: a response, a compaction,
	 * a dialog, a queued or unconfirmed message or an unsettled turn is `busy` (OMP's own `/fork` refuses a streaming
	 * response the same way), and a conversation with no saved entry has nothing to fork. The file's existence and that the
	 * disk holds the live leaf are checked by the caller, which reads the file. Nothing is written and the session is not fenced.
	 */
	forkSource(): ForkSource {
		const control = this.#controlRefusal();
		if (control !== null) return { status: "refused", reason: control === "busy" ? "busy" : "not-live" };
		const model = this.#model;
		if (model.state?.isCompacting === true || model.maintenance?.status === "working" || model.working || model.state?.isStreaming === true || model.asyncPaused ||
			model.uiRequest !== null || (model.state?.queuedMessageCount ?? 0) > 0 || !model.settled ||
			this.#ledger.some(entry => entry.unconfirmed) || [...model.pending.values()].some(row => !row.unsaved && row.hidden !== true)) return { status: "refused", reason: "busy" };
		const file = this.#boundFile;
		const sessionId = this.#model.header?.id ?? this.#boundId;
		if (file === null || sessionId === null) return { status: "refused", reason: "not-live" };
		if (model.durableCount === 0) return { status: "refused", reason: "empty" };
		return { status: "ready", file, sessionId, cwd: this.#options.cwd };
	}

	/** The first thing in the way of a clear, named for the user, and whether it passes by itself. */
	#clearBlock(requireCommand = true): ClearBlock | null {
		const control = this.#controlRefusal();
		if (control !== null) return { reason: control === "busy" ? "busy" : "not-live", deferrable: false };
		const model = this.#model;
		if (model.state?.isCompacting === true || model.maintenance?.status === "working" || model.working || model.state?.isStreaming === true) return { reason: "busy", deferrable: false };
		if (model.uiRequest !== null) return { reason: "dialog", deferrable: false };
		if ((model.state?.queuedMessageCount ?? 0) > 0) return { reason: "queued", deferrable: true };
		// The reload does not cancel the session's async jobs as the TUI does; their results would land in the new context.
		if (model.asyncPaused || model.state?.hasPendingAsyncWork === true || model.agents.size > 0 || (this.#agentLiveness.last?.length ?? 0) > 0) return { reason: "jobs", deferrable: false };
		if (!model.settled) return { reason: "unsettled", deferrable: true };
		if (this.#ledger.some(entry => entry.unconfirmed) || [...model.pending.values()].some(row => !row.unsaved && row.hidden !== true)) return { reason: "unconfirmed-send", deferrable: true };
		// Only the command this module registered: a same-named prompt template or skill would reach the model.
		return !requireCommand || this.#hasClearCommand() ? null : { reason: "restart-needed", deferrable: false };
	}

	async #clear(requestId: string): Promise<ClearOutcome> {
		const refusal = this.#clearRefusal();
		if (refusal !== null) return { status: "refused", reason: refusal };
		const id = `${INTERNAL_ID_PREFIX}${++this.#internalSeq}`;
		const command = { id, requestId, errorPath: CLEAR_ERROR_PATH, errors: [] as string[], waitEnded: true };
		this.#navigation = command;
		let completed = false;
		const before = new Set(this.#model.entries.filter(entry => entry.type === "reset_boundary").map(entry => entry.id));
		try {
			while (this.#reconcileRunning) await new Promise<void>(resolve => this.#reconcileIdleWaiters.push(resolve));
			const sessionId = this.#model.header?.id ?? this.#boundId;
			if (sessionId === null) return { status: "refused", reason: "not-live" };
			this.#resetPhase = { id: command.id, kind: "prepare", fellThrough: false };
			const prepare = await this.#sendInternal({ type: "prompt", message: encodeClearCommand({ v: 1, requestId, sessionId }) }, CLEAR_RESULT_MS, command.id);
			if (prepare.status !== "accepted") {
				completed = prepare.status === "refused";
				if (prepare.status === "unconfirmed") this.#navigationFence = { id: command.id, requestId, clear: true };
				await this.#reconcileSettled();
				return prepare.status === "unconfirmed" ? { status: "unconfirmed" } : { status: "refused", reason: command.errors.length > 0 ? this.#clearRefusalOf(command.errors) : "failed" };
			}
			completed = await this.#awaitResetCompletion(this.#resetPhase, prepare.response);
			if (!completed) {
				if (!this.#phaseFinished(this.#resetPhase)) this.#navigationFence = { id: command.id, requestId, clear: true };
				await this.#reconcileSettled();
				return this.#resetPhase.fellThrough ? { status: "refused", reason: "failed" } : { status: "unconfirmed" };
			}
			await this.#reconcileSettled();
			if (command.errors.length > 0) return { status: "refused", reason: this.#clearRefusalOf(command.errors) };
			if (!this.#live) return { status: "unconfirmed" };
			if (!this.#model.entries.some(entry => entry.type === "reset_boundary" && !before.has(entry.id))) return { status: "refused", reason: "failed" };
			completed = false;
			const fresh = await this.#freshProvider();
			if (fresh.status !== "done") { completed = !this.#freshFence; return { status: "unconfirmed" }; }
			command.id = `${INTERNAL_ID_PREFIX}${++this.#internalSeq}`;
			this.#resetPhase = { id: command.id, kind: "confirm", fellThrough: false };
			const confirm = await this.#sendInternal({ type: "prompt", message: encodeClearCommand({ v: 1, requestId, sessionId, phase: "confirm" }) }, CLEAR_RESULT_MS, command.id);
			completed = confirm.status === "accepted" ? await this.#awaitResetCompletion(this.#resetPhase, confirm.response) : confirm.status === "refused";
			if (!completed && !this.#phaseFinished(this.#resetPhase)) this.#navigationFence = { id: command.id, requestId, clear: true };
			await this.#reconcileSettled();
			if (this.#resetPhase.fellThrough) return { status: "unconfirmed" };
			const durable = this.#model.entries.slice(0, this.#model.durableCount);
			const marker = durable.map(entry => clearMarker(entry)).find(found => found?.requestId === requestId);
			if (marker != null && durable.some(entry => entry.id === marker.boundaryId && entry.type === "reset_boundary")) {
				completed = true;
				await this.#refreshState();
				return { status: "done" };
			}
			return { status: "unconfirmed" };
		} finally {
			if (!completed && !this.#phaseFinished(this.#resetPhase) && !this.#ended) this.#navigationFence = { id: command.id, requestId, clear: true };
			else if (this.#navigationFence?.requestId === requestId && !this.#freshFence) this.#navigationFence = null;
			if (this.#navigationFence === null) this.#resetPhase = null;
			if (this.#navigation === command) this.#navigation = null;
			const boundary = this.#model.entries.findLast(entry => entry.type === "reset_boundary" && !before.has(entry.id));
			if (boundary !== undefined) {
				const confirmed = this.#model.entries.some(entry => clearMarker(entry)?.boundaryId === boundary.id);
				this.#model = { ...this.#model, unconfirmedClearBoundaryId: confirmed ? null : boundary.id };
				this.#emitSnapshot();
			}
			this.#syncHeld();
		}
	}

	/** Plain /fresh shares clear's exclusive mutation slot, but preserves local model history. */
	async fresh(requestId: string): Promise<ClearOutcome> {
		this.cancelDeferredClear();
		const refusal = this.#clearRefusal(false);
		if (refusal !== null) return { status: "refused", reason: refusal };
		const id = `${INTERNAL_ID_PREFIX}${++this.#internalSeq}`;
		const command = { id, requestId, errorPath: "", errors: [] as string[], waitEnded: true };
		this.#navigation = command;
		try {
			const outcome = await this.#freshProvider();
			if (this.#freshFence) this.#navigationFence = { id: command.id, requestId, clear: true };
			return outcome;
		}
		finally {
			if (this.#navigation === command) this.#navigation = null;
			if (this.#navigationFence === null) this.#resetPhase = null;
			this.#syncHeld();
		}
	}

	async #freshProvider(): Promise<ClearOutcome> {
		const previous = this.#boundId;
		this.#rotationAllowed = true;
		try {
			const id = `${INTERNAL_ID_PREFIX}${++this.#internalSeq}`;
			if (this.#navigation !== null) this.#navigation.id = id;
			const phase: ResetPhase = { id, kind: "fresh", fellThrough: false };
			this.#resetPhase = phase;
			const ack = await this.#sendInternal({ type: "prompt", message: "/fresh" }, CLEAR_RESULT_MS, id);
			if (ack.status !== "accepted") {
				this.#freshFence = ack.status === "unconfirmed";
				if (this.#freshFence && this.#navigation !== null) this.#navigationFence = { id, requestId: this.#navigation.requestId, clear: true };
				return { status: "unconfirmed" };
			}
			const local = isRecord(ack.response.data) && ack.response.data.agentInvoked === false;
			// Native fresh changes isCurrent's captured identity: cancelled admission owes a settled result.
			if (!local && ack.response.data === undefined && phase.result === undefined) {
				await new Promise<void>(resolve => {
					const timer = this.#timers.setTimeout(resolve, CLEAR_RESULT_MS);
					phase.wake = () => { this.#timers.clearTimeout(timer); resolve(); };
				});
			}
			if (!local && phase.result === undefined && !phase.fellThrough) {
				this.#freshFence = true;
				if (this.#navigation !== null) this.#navigationFence = { id, requestId: this.#navigation.requestId, clear: true };
				return { status: "unconfirmed" };
			}
			if (phase.fellThrough || (!local && (ack.response.data !== undefined || phase.result !== true))) {
				this.#resetFellThrough();
				return { status: "unconfirmed" };
			}
			await this.#refreshState();
			return this.#live && this.#boundId !== null && this.#boundId !== previous ? { status: "done" } : { status: "unconfirmed" };
		} finally { if (!this.#freshFence) this.#rotationAllowed = false; }
	}

	#resetFellThrough(): void {
		const phase = this.#resetPhase;
		if (phase === null || phase.fellThrough) return;
		phase.fellThrough = true;
		phase.wake?.();
		void this.#sendInternal({ type: "abort" });
	}

	#phaseFinished(phase: ResetPhase | null): boolean {
		const response = phase?.response;
		return response !== undefined && (!response.success ||
			(isRecord(response.data) && response.data.agentInvoked === false) ||
			(response.data === undefined && phase?.result !== undefined));
	}

	async #awaitResetCompletion(phase: ResetPhase, response: RpcResponseFrame): Promise<boolean> {
		const local = isRecord(response.data) && response.data.agentInvoked === false;
		if (!local && response.data !== undefined) this.#resetFellThrough();
		if (!local && !phase.fellThrough && phase.result === undefined) {
			await new Promise<void>(resolve => {
				const timer = this.#timers.setTimeout(resolve, CLEAR_RESULT_MS);
				phase.wake = () => { this.#timers.clearTimeout(timer); resolve(); };
			});
		}
		return !phase.fellThrough && (local || phase.result === true);
	}

	async #finishFreshFence(): Promise<void> {
		const phase = this.#resetPhase;
		const fence = this.#navigationFence;
		if (!this.#freshFence || phase?.kind !== "fresh" || fence?.id !== phase.id || phase.response === undefined) return;
		const response = phase.response;
		const local = isRecord(response.data) && response.data.agentInvoked === false;
		if (response.success && !phase.fellThrough && !local && !(response.data === undefined && phase.result === true)) return;
		const revision = this.#stateAnswerRevision;
		await this.#refreshState();
		if (response.success && !phase.fellThrough && this.#live && revision === this.#stateAnswerRevision) return;
		if (this.#navigationFence !== fence) return;
		this.#freshFence = false;
		this.#rotationAllowed = false;
		this.#navigationFence = null;
		if (this.#navigation === null) this.#resetPhase = null;
		this.#syncHeld();
	}

	#clearRefusalOf(errors: readonly string[]): ClearRefusal {
		const code = clearErrorCode(errors[0]);
		return code === "bad-request" || code === "mode" ? "failed" : code;
	}

	/** Run (or join) the one reconcile serializer and wait until it is idle. */
	async #reconcileSettled(): Promise<void> {
		this.#requestReconcile();
		while (this.#reconcileRunning) await new Promise<void>(resolve => this.#reconcileIdleWaiters.push(resolve));
	}

	/**
	 * Manual compaction or shake, sent as the slash command the TUI runs: OMP's RPC `compact` takes no mode and there
	 * is no RPC `shake`. The `prompt` carries no `streamingBehavior`: OMP runs a builtin before any turn logic, so it
	 * also works during a turn (a compaction aborts the turn, compacts, then resumes it), and text that ever reached
	 * the model would be refused as busy instead of queued. Refused while a pass is already running. OMP emits no
	 * maintenance event for a manual pass and reports its outcome only as one `command_output` line (`/shake` before
	 * its acknowledgement, `/compact` after it, from the background), so the session shows its own progress until
	 * that line arrives; the line still renders as the notice it always is.
	 */
	async maintain(request: MaintenanceRequest): Promise<CommandResult<string>> {
		this.cancelDeferredClear();
		const refusal = this.#controlRefusal() ?? (this.#model.maintenance?.status === "working" ? "busy" : null);
		if (refusal !== null) return { status: "refused", reason: refusal };
		const action = request.kind === "shake" ? "shake" : request.mode === "soft" ? "compact" : request.mode;
		const focus = request.kind === "compact" && request.instructions !== undefined && request.instructions.trim() !== "" ? ` ${request.instructions.trim()}` : "";
		const report = Promise.withResolvers<string | null | typeof PASS_STOPPED>();
		this.#maintenanceReport = report.resolve;
		this.#applyLocal({ type: "auto_compaction_start", action, reason: "manual" });
		let result: CommandResult<string>;
		let stopped = false;
		// `/shake` answers only after it rewrote the branch, so its acknowledgement gets the report's patience too.
		const ack = await this.#sendInternal({ type: "prompt", message: `/${request.kind} ${request.mode}${focus}` }, MAINTENANCE_REPORT_TIMEOUT_MS);
		if (ack.status !== "accepted") result = ack;
		// The text became a turn instead of a command: an input hook rewrote it, or this OMP does not have the builtin.
		else if (!isRecord(ack.response.data) || ack.response.data.agentInvoked !== false) result = { status: "refused", reason: "rejected" };
		else {
			this.#maintenanceStoppable = request.kind === "compact";
			const timer = this.#timers.setTimeout(() => report.resolve(null), MAINTENANCE_REPORT_TIMEOUT_MS);
			const text = await report.promise;
			this.#timers.clearTimeout(timer);
			stopped = text === PASS_STOPPED;
			result = text === PASS_STOPPED ? { status: "ok", value: "The compaction was stopped." } : text === null ? { status: "unconfirmed" } : { status: "ok", value: text };
		}
		this.#maintenanceStoppable = false;
		if (this.#maintenanceReport === report.resolve) this.#maintenanceReport = null;
		// OMP's own failure report is already in the transcript as command output; the pass ends as skipped so the
		// progress line does not repeat it. Only a missing report or command leaves a failure line of its own.
		const reportedFailure = !stopped && result.status === "ok" && /^\w+ failed\b/i.test(result.value);
		const errorMessage = result.status === "ok" ? undefined
			: result.status === "unconfirmed" ? "OMP did not report the outcome." : "OMP did not run the command.";
		if (this.#live) this.#applyLocal({ type: "auto_compaction_end", action, aborted: stopped, willRetry: false, ...(reportedFailure ? { skipped: true } : {}), ...(errorMessage === undefined ? {} : { errorMessage }) });
		this.#requestReconcile();
		return result;
	}

	/** OMP answered a Stop: a manual `/compact` it was running is closed (see {@link RpcSession.#maintenanceStoppable}). */
	#endStoppedPass(): void {
		if (!this.#maintenanceStoppable) return;
		this.#maintenanceStoppable = false;
		const report = this.#maintenanceReport;
		this.#maintenanceReport = null;
		report?.(PASS_STOPPED);
	}

	/**
	 * `cycle_model`: the next role or scoped model. `null` when OMP had nothing to cycle to. While OMP cannot take
	 * it (see {@link RpcSession.chooseModel}) the request is held and answers `pending`.
	 */
	cycleModel(): Promise<CycleModelResult> {
		return this.#admitChoice({
			hold: held => ({ ...held, modelCycles: Math.min(held.modelCycles + 1, MAX_HELD_CYCLES) }),
			replace: null,
			first: "all",
			send: () => this.#cycleModelNow(),
		});
	}

	async #cycleModelNow(): Promise<CommandResult<{ model: ChatLiteModel; thinkingLevel: string | null } | null>> {
		const refusal = this.#controlRefusal();
		if (refusal !== null) return { status: "refused", reason: refusal };
		const outcome = await this.#sendInternal({ type: "cycle_model" });
		if (outcome.status !== "accepted") return outcome;
		const data = outcome.response.data;
		if (data === null || data === undefined) return { status: "ok", value: null };
		const model = isRecord(data) ? parseLiteModel(data.model) : null;
		if (model === null) return { status: "unconfirmed" };
		const thinkingLevel = isRecord(data) && typeof data.thinkingLevel === "string" ? data.thinkingLevel : null;
		this.#applyLocal({ type: "config_update", model, ...(thinkingLevel === null ? {} : { thinkingLevel }) });
		return { status: "ok", value: { model, thinkingLevel } };
	}

	/** `cycle_thinking_level`: the next selector of the live model. `null` when the model has none. Held like {@link RpcSession.cycleModel}. */
	cycleThinkingLevel(): Promise<CycleThinkingResult> {
		return this.#admitChoice({
			hold: held => ({ ...held, thinkingCycles: Math.min(held.thinkingCycles + 1, MAX_HELD_CYCLES) }),
			replace: null,
			first: "all",
			send: () => this.#cycleThinkingNow(),
		});
	}

	async #cycleThinkingNow(): Promise<CommandResult<string | null>> {
		const refusal = this.#controlRefusal();
		if (refusal !== null) return { status: "refused", reason: refusal };
		const outcome = await this.#sendInternal({ type: "cycle_thinking_level" });
		if (outcome.status !== "accepted") return outcome;
		const data = outcome.response.data;
		const level = isRecord(data) && typeof data.level === "string" ? data.level : null;
		if (level !== null) this.#applyLocal({ type: "thinking_level_changed", thinkingLevel: level });
		return { status: "ok", value: level };
	}

	/** `export_html` to `outputPath`; the value is the path OMP wrote. */
	async exportHtml(outputPath: string): Promise<CommandResult<string>> {
		const refusal = this.#controlRefusal();
		if (refusal !== null) return { status: "refused", reason: refusal };
		const outcome = await this.#sendInternal({ type: "export_html", outputPath }, EXPORT_TIMEOUT_MS);
		if (outcome.status !== "accepted") return outcome;
		const data = outcome.response.data;
		return isRecord(data) && typeof data.path === "string" && data.path.length > 0 ? { status: "ok", value: data.path } : { status: "unconfirmed" };
	}

	/** Answer the dialog `response.id`. Returns false when no such dialog is pending or the write failed. */
	async respondUi(response: ChatUiResponse): Promise<boolean> {
		const request = this.#model.uiRequest?.id === response.id ? this.#model.uiRequest : this.#model.uiQueue.find(queued => queued.id === response.id);
		if (this.#mutationFence !== null || request === undefined || this.#model.phase !== "live" || !this.#identityVerified) return false;
		// An `ask` answer the child would refuse (the child throws on a mismatch) never reaches it.
		if ("answers" in response && !(request.method === "ask" && askAnswersMatch(request, response.answers))) return false;
		// A form is answered with `data` or cancelled, and `data` settles nothing else. The host does not parse the form, so it cannot check the names; it checks the transport size only.
		if ("data" in response && !(request.method === "form" && formDataBytes(response.data) <= MAX_FORM_DATA_BYTES)) return false;
		if (request.method === "form" && !("data" in response) && !("cancelled" in response)) return false;
		const answer =
			"value" in response
				? { value: response.value }
				: "confirmed" in response
					? { confirmed: response.confirmed }
					: "answers" in response
						? { answers: response.answers }
						: "data" in response
							? { data: response.data }
							: ({ cancelled: true } as const);
		try {
			await this.#channel.writeLine(encodeUiResponse(response.id, answer));
		} catch (error) {
			this.#onWriteFailure(writeErrorCode(error));
			return false;
		}
		this.#dropDialog(response.id);
		return true;
	}

	/** Guarded get_state readback for native settings application; never changes session identity. */
	async readSettingsState(): Promise<ChatLiteState | null> {
		if (this.#controlRefusal() !== null || this.#model.working || this.#model.asyncPaused) return null;
		const epoch = this.#epochCounter;
		const state = await this.#fetchState();
		if (state === null || this.#epochCounter !== epoch || this.#controlRefusal() !== null || this.#identityMismatch(state, false) !== null) return null;
		return state.lite;
	}

	/** `set_model`. Requires a bound identity (verified by `get_state`) and phase `live`. */
	async setModel(provider: string, modelId: string): Promise<SendOutcome> {
		const refusal = this.#controlRefusal();
		if (refusal !== null) return { status: "refused", reason: refusal };
		const outcome = await this.#sendInternal({ type: "set_model", provider, modelId });
		if (outcome.status === "accepted") {
			const response = outcome.response;
			const model = parseLiteModel(response.data);
			if (model === null) return { status: "unconfirmed" };
			this.#applyLocal({ type: "config_update", model });
		}
		return outcome.status === "accepted" ? { status: "accepted", agentInvoked: null } : outcome;
	}

	async setThinkingLevel(level: string): Promise<SendOutcome> {
		const refusal = this.#controlRefusal();
		if (refusal !== null) return { status: "refused", reason: refusal };
		const outcome = await this.#sendInternal({ type: "set_thinking_level", level });
		return outcome.status === "accepted" ? { status: "accepted", agentInvoked: null } : outcome;
	}

	/**
	 * The user's model choice. OMP accepts `set_model` at any time (during a turn the next model request uses the
	 * new model), so it is sent at once; only while the host must not write (a compaction pass, a rewind, a
	 * reconnect) is it held and sent as soon as OMP can take it. The newest choice replaces an older one.
	 */
	async chooseModel(provider: string, modelId: string, name?: string): Promise<ChoiceOutcome> {
		const current = this.#model.state?.model;
		const replace = (held: HeldChoices): HeldChoices => ({ ...held, model: null, modelCycles: 0 });
		// Choosing what OMP already uses while a different choice waits cancels the waiting one.
		if (current?.provider === provider && current.id === modelId && this.#choiceBlock() === "wait") {
			this.#setHeld(replace(this.#held));
			return { status: "accepted", agentInvoked: null };
		}
		return this.#admitChoice({
			hold: held => ({ ...held, model: { provider, id: modelId, ...(name === undefined ? {} : { name }) }, modelCycles: 0 }),
			replace,
			first: "none",
			send: () => this.setModel(provider, modelId),
		});
	}

	/** The user's thinking-level choice, held like {@link RpcSession.chooseModel}; a held model change is sent before it. */
	async chooseThinkingLevel(level: string): Promise<ChoiceOutcome> {
		const replace = (held: HeldChoices): HeldChoices => ({ ...held, thinking: null, thinkingCycles: 0 });
		if (this.#model.state?.thinkingLevel === level && this.#held.model === null && this.#held.modelCycles === 0 && this.#choiceBlock() === "wait") {
			this.#setHeld(replace(this.#held));
			return { status: "accepted", agentInvoked: null };
		}
		return this.#admitChoice({
			hold: held => ({ ...held, thinking: level, thinkingCycles: 0 }),
			replace,
			first: "model",
			send: () => this.setThinkingLevel(level),
		});
	}

	async setSessionName(name: string): Promise<SendOutcome> {
		const refusal = this.#controlRefusal();
		if (refusal !== null) return { status: "refused", reason: refusal };
		const outcome = await this.#sendInternal({ type: "set_session_name", name });
		if (outcome.status === "accepted") this.#applyLocal({ type: "session_info_update", title: name });
		return outcome.status === "accepted" ? { status: "accepted", agentInvoked: null } : outcome;
	}

	/**
	 * Spend of the whole session, as OMP's status line counts it: every entry of the session file, compacted history
	 * included. `get_session_stats` only confirms the binding; its `cost` covers just the window after the latest
	 * compaction and answers only for a session without a file.
	 */
	async readSessionCost(): Promise<number | null> {
		if (this.#disposed || this.#ended || !this.#live || !this.#identityVerified) return null;
		const epoch = this.#epochCounter;
		const file = this.#boundFile;
		const id = this.#boundId;
		const outcome = await this.#sendInternal({ type: "get_session_stats" });
		if (outcome.status !== "accepted" || this.#disposed || this.#ended || !this.#live ||
			epoch !== this.#epochCounter || file !== this.#boundFile || id !== this.#boundId) return null;
		const data = outcome.response.data;
		if (!isRecord(data) || id === null || data.sessionId !== id ||
			(file !== null && (typeof data.sessionFile !== "string" || !samePath(data.sessionFile, file)))) return null;
		const cost = file === null ? data.cost : await readJournalCost(file);
		if (this.#disposed || this.#ended || epoch !== this.#epochCounter || file !== this.#boundFile || id !== this.#boundId) return null;
		// OMP initializes cost to zero even for absent/unpriced usage; it has no availability flag.
		return typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : null;
	}

	/**
	 * One identity-checked read of what OMP reports about this session's context through its read-only surfaces
	 * (ADR-0063): `get_state` (the auto-compaction flag and the prompt's context files), `get_session_stats` and the
	 * session file's spend and boundaries. Each part is `null` when its source did not answer; the whole read is
	 * `null` when the session is not live or its identity changed while reading. It writes nothing to the session
	 * and adds nothing to the conversation. OMP's `/context` report is a separate, explicit request
	 * ({@link RpcSession.requestContextReport}).
	 */
	async readContext(): Promise<ContextRead | null> {
		if (this.#disposed || this.#ended || !this.#live || !this.#identityVerified) return null;
		const epoch = this.#epochCounter;
		const file = this.#boundFile;
		const id = this.#boundId;
		const gone = (): boolean => this.#disposed || this.#ended || !this.#live || epoch !== this.#epochCounter || file !== this.#boundFile || id !== this.#boundId;
		const state = await this.#fetchState();
		if (state === null || gone() || this.#identityMismatch(state, false) !== null) return null;
		const statsOutcome = await this.#sendInternal({ type: "get_session_stats" });
		if (gone()) return null;
		const statsData = statsOutcome.status === "accepted" && isRecord(statsOutcome.response.data) && statsOutcome.response.data.sessionId === id &&
			(file === null || (typeof statsOutcome.response.data.sessionFile === "string" && samePath(statsOutcome.response.data.sessionFile, file))) ? statsOutcome.response.data : null;
		const stats = statsData === null ? null : parseSessionStats(statsData);
		let journal: JournalFacts | null = null;
		if (file !== null) journal = await readJournalFacts(file);
		else if (statsData !== null && typeof statsData.cost === "number" && Number.isFinite(statsData.cost)) journal = { cost: statsData.cost, compactionCount: 0, lastCompaction: null, clearCount: 0, lastClear: null };
		if (gone()) return null;
		return { at: this.#timers.now(), autoCompaction: state.autoCompaction, stats, journal, files: state.systemPrompt === null ? null : extractContextFiles(state.systemPrompt) };
	}

	/**
	 * OMP's own `/context` report, on the user's explicit request (ADR-0063). It runs in the conversation exactly as if
	 * the user typed it: the report also appears there as the notice OMP's command output always is, so nothing is
	 * hidden and nothing is replayed differently after a reload. The report is taken from the one `command_output` that
	 * is a report while this request waits; the frame is not consumed. Refused while a turn, a pass, a rewind or
	 * another report request is in flight, and when the session's catalogue lacks the builtin. If the text did not run
	 * as a command (an input hook rewrote it) the turn it started is aborted and the request is refused.
	 */
	async requestContextReport(): Promise<CommandResult<ContextReportRead>> {
		// A request in flight is itself a `#controlRefusal` ("busy"), so a second request, a maintenance pass, a rewind, a clear and any prompt wait for this one to finish.
		this.cancelDeferredClear();
		const refusal = this.#controlRefusal();
		if (refusal !== null) return { status: "refused", reason: refusal };
		const busy = this.#model.working || this.#model.asyncPaused || this.#model.state?.isCompacting === true ||
			this.#model.maintenance?.status === "working" || this.#maintenanceReport !== null || this.#userInputInFlight > 0;
		if (busy) return { status: "refused", reason: "busy" };
		// Only OMP's own builtin: a same-named extension command or prompt template would not print the report.
		if (!this.#model.commands.some(command => command.name === "context" && command.source === "builtin")) return { status: "refused", reason: "rejected" };
		const epoch = this.#epochCounter;
		const file = this.#boundFile;
		const id = this.#boundId;
		// Native identity and the input claim it started under: losing the claim and regaining it keeps the epoch, file and id but not the generation, and whoever held the claim meanwhile may have started work an abort would hit.
		const owner = this.#channel.ownerGeneration;
		const current = (): boolean => !this.#disposed && !this.#ended && this.#live && epoch === this.#epochCounter && file === this.#boundFile && id === this.#boundId &&
			this.#channel.inputOwned && this.#channel.ownerGeneration === owner;
		const answer = Promise.withResolvers<ContextCapture | null>();
		const request: ContextRequest = { capture: answer.resolve, captured: false };
		this.#contextRequest = request;
		let grace: unknown = null;
		try {
			const ack = await this.#sendInternal({ type: "prompt", message: "/context" }, CONTEXT_REPORT_TIMEOUT_MS);
			// The session moved on (reconnect, another identity, closed) while the acknowledgement was awaited: nothing here describes it, and an abort would hit work this request did not start.
			if (!current()) return { status: "refused", reason: "not-live" };
			if (ack.status !== "accepted") return ack;
			if (!isRecord(ack.response.data) || ack.response.data.agentInvoked !== false) {
				void this.#sendInternal({ type: "abort" });
				return { status: "refused", reason: "rejected" };
			}
			// OMP writes the report before it acknowledges, so it is already here unless the builtin printed something else.
			if (!request.captured) grace = this.#timers.setTimeout(() => answer.resolve(null), CONTEXT_REPORT_GRACE_MS);
			const capture = await answer.promise;
			if (!current()) return { status: "refused", reason: "not-live" };
			const report = capture === null ? null : parseContextReport(capture.text);
			return report === null || capture === null ? { status: "unconfirmed" } : { status: "ok", value: { at: capture.at, usageTokensAtRead: capture.usageTokens, report } };
		} finally {
			if (grace !== null) this.#timers.clearTimeout(grace);
			if (this.#contextRequest === request) this.#contextRequest = null;
			// Model and thinking choices made while the request held the fence are applied now, not at the next unrelated event.
			this.#syncHeld();
		}
	}

	/** Model catalogue, read when a picker opens (also during a turn). OMP runs commands in order and answers after a provider refresh still in flight, so a Stop sent meanwhile waits for it. */
	async getAvailableModels(): Promise<ModelsResult> {
		const refusal = this.#controlRefusal();
		if (refusal !== null) return { status: "refused", reason: refusal };
		const outcome = await this.#sendInternal({ type: "get_available_models" });
		if (outcome.status !== "accepted") return { status: "failed" };
		const data = outcome.response.data;
		const raw = isRecord(data) && Array.isArray(data.models) ? data.models : [];
		const models: ChatLiteModel[] = [];
		for (const item of raw.slice(0, 2_000)) {
			const parsed = parseLiteModel(item);
			if (parsed !== null) models.push(parsed);
		}
		return { status: "ok", models };
	}

	async getAvailableThinkingLevels(): Promise<ThinkingLevelsResult> {
		const refusal = this.#controlRefusal();
		if (refusal !== null) return { status: "refused", reason: refusal };
		const outcome = await this.#sendInternal({ type: "get_available_thinking_levels" });
		if (outcome.status !== "accepted") return { status: "failed" };
		const data = outcome.response.data;
		const raw = isRecord(data) && Array.isArray(data.levels) ? data.levels : [];
		return { status: "ok", levels: raw.filter((level): level is string => typeof level === "string").slice(0, 32) };
	}

	/** Serve `omp:chat-load-older` from the indexed file. */
	async loadOlder(beforeId: string): Promise<ChatOlderPayload | null> {
		const reader = this.#reader;
		if (reader === null) return null;
		let older: HistoryOlder;
		try {
			older = await reader.loadOlder(beforeId, this.#tailRows);
		} catch {
			return null;
		}
		if (!older.found) return null;
		this.#model = applyChatOlder(this.#model, older.entries, older.olderCount, { now: this.#timers.now() });
		return { epoch: this.epoch, entries: older.entries, olderCount: older.olderCount };
	}

	/**
	 * How the live session knows `subagentId`: `roster` when its Agents roster holds it, `reference` when only a task result it
	 * holds names it (nested agents and agents of a resumed history); `null` for any other id and for a session that is not live.
	 * It answers the question the child read asks (`subagentMessages`), without reading a transcript.
	 */
	subagentKnown(subagentId: string): "roster" | "reference" | null {
		if (!this.#live || this.#disposed || this.#ended) return null;
		if (this.#model.agents.has(subagentId)) return "roster";
		this.#rememberHeldTaskReferences();
		return this.#subagentReferences.has(subagentId) ? "reference" : null;
	}

	#rememberHeldTaskReferences(): void {
		for (const agent of this.#model.agents.values()) this.#rememberTaskReferences(agent.progress);
		for (const tool of this.#model.activeTools.values()) if (tool.toolName === "task" && isRecord(tool.partialResult)) this.#rememberTaskReferences(tool.partialResult.details);
		for (const entry of this.#model.entries) {
			if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "task") this.#rememberTaskReferences(entry.message.details);
		}
	}

	/** Native lookup only: a page id must already exist in our roster, lifecycle history or held task results. */
	async subagentMessages(subagentId: string, fromByte: number, beforeId?: string): Promise<SubagentTranscriptPage> {
		if (!this.#live || this.#disposed || this.#ended) return { status: "unavailable", reason: "not-live" };
		this.#rememberHeldTaskReferences();
		const known = this.#model.agents.has(subagentId) || this.#subagentReferences.has(subagentId);
		if (!known) return { status: "unavailable", reason: "unknown" };
		const outcome = await this.#sendInternal({ type: "get_subagent_messages", subagentId, fromByte: beforeId === undefined ? fromByte : 0 });
		if (!this.#live || this.#disposed || this.#ended) return { status: "unavailable", reason: "not-live" };
		const page = outcome.status === "accepted" ? childPageFromNative(outcome.response.data, beforeId) : { status: "unavailable" as const, reason: "read-failed" as const };
		if (page.status === "available") for (const entry of page.entries) {
			if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "task") this.#rememberTaskReferences(entry.message.details);
		}
		return page;
	}

	/** Only native task/progress containers can grant a nested identity; no page paths or arbitrary data walk. */
	#rememberTaskReferences(value: unknown): void {
		const queue: unknown[] = [value];
		const seen = new Set<object>();
		while (queue.length > 0) {
			const data = queue.pop();
			if (!isRecord(data) || seen.has(data)) continue;
			seen.add(data);
			for (const key of ["results", "progress"]) if (Array.isArray(data[key])) for (const row of data[key]) {
				if (!isRecord(row)) continue;
				if (typeof row.id === "string" && row.id.length > 0 && row.id.length <= 256) {
					this.#subagentReferences.delete(row.id);
					this.#subagentReferences.add(row.id);
				}
				queue.push(row);
			}
			queue.push(data.inflightTaskDetails);
			if (isRecord(data.extractedToolData) && Array.isArray(data.extractedToolData.task)) queue.push(...data.extractedToolData.task);
		}
		while (this.#subagentReferences.size > 256) {
			const oldest = this.#subagentReferences.values().next();
			if (!oldest.done) this.#subagentReferences.delete(oldest.value);
		}
	}

	async #run(): Promise<void> {
		this.#unsubscribe = this.#channel.onEvent(event => this.#onChannelEvent(event));
		if (this.#options.hostTools !== undefined) this.#hostToolsListener = this.#options.hostTools.changed(() => this.#hostToolsChanged());
		this.#paint = this.#diskPaint();
		this.#establishing = true;
		try {
			await this.#establish("start");
		} catch (error) {
			await this.#paint;
			const code = error instanceof SessionFailure ? error.code : "attach-failed";
			this.#options.log?.warn(`the first attach failed: ${code}${error instanceof SessionFailure && error.detail !== undefined ? ` (${error.detail})` : ""}`);
			this.#fail(code);
		} finally {
			this.#establishing = false;
		}
		if (this.#dropDuringEstablish && !this.#ended && !this.#disposed) {
			this.#dropDuringEstablish = false;
			await this.#reattach();
		}
	}

	/** Read the JSONL and publish the tail window; a failure only means the history comes from rpc later. */
	async #diskPaint(): Promise<void> {
		const file = this.#options.sessionFile;
		if (file === null) return;
		try {
			const open = this.#options.openHistory ?? ((path: string) => HistoryReader.open(path));
			const reader = await open(file);
			const history = await reader.snapshot(this.#tailRows);
			if (this.#disposed) return;
			this.#reader = reader;
			this.#readerLegacyIds = history.legacyIds;
			this.#boundId = this.#options.expectedProviderSessionId ?? history.header.id;
			this.#cursor = history.legacyIds ? null : history.lastId;
			this.#todoHudHistory = history.todoHud;
			if (!this.#model.todoAuthoritative) this.#model = { ...this.#model, todoSeed: history.todoSeed };
			this.#model = { ...applyChatRewrite(this.#model, history.entries, history.olderCount, history.leafId, { now: this.#timers.now() }), branches: history.branches };
			this.#model = {
				...this.#model,
				header: { ...history.header, ...(history.title === null ? {} : { title: history.title }) },
			};
			this.#todoHud.historyChanged();
			this.#emitSnapshot();
		} catch {
			this.#reader = null;
			this.#cursor = null;
			this.#historyFallbacks += 1;
		}
	}

	/** The channel's attach, ended after {@link DEFAULT_ATTACH_TIMEOUT_MS}: a channel that never answers fails the attempt, not the session's progress. */
	#attachWithinDeadline(request: { readonly sinceSeq: number; readonly reclaimInput?: InputReclaim }): Promise<RpcAttachResult> {
		const limit = this.#options.attachTimeoutMs ?? DEFAULT_ATTACH_TIMEOUT_MS;
		const { promise, resolve, reject } = Promise.withResolvers<RpcAttachResult>();
		let expired = false;
		const timer = this.#timers.setTimeout(() => {
			expired = true;
			reject(new Error(`the broker did not complete the attach within ${limit} ms`));
		}, limit);
		this.#channel.attach(request).then(
			result => {
				this.#timers.clearTimeout(timer);
				if (!expired) resolve(result);
			},
			(error: unknown) => {
				this.#timers.clearTimeout(timer);
				if (!expired) reject(error);
			},
		);
		return promise;
	}

	async #establish(kind: "start" | "reattach"): Promise<void> {
		this.#flushUpdates();
		this.#frames.reset();
		this.#disarmWatchdog();
		this.#linesSinceAttach = 0;
		this.#awaitingProof = false;
		// The attach proves identity again: nothing that needs the proof is accepted until its state answer is read.
		if (kind === "reattach") this.#identityVerified = false;
		this.#setPhase(kind === "start" ? "starting" : "attaching", null);
		let result: RpcAttachResult;
		this.#ringGap = false;
		// The broker replays its stderr tail right after an attach: notices that arrive before the attach's answer are held until it says whether OMP was already ready (then they are old).
		this.#heldStartNotices = [];
		try {
			result = await this.#attachWithinDeadline({ sinceSeq: this.#lastSeq, ...(kind === "start" && this.#options.reclaimInput !== undefined ? { reclaimInput: this.#options.reclaimInput } : {}) });
		} catch (error) {
			this.#heldStartNotices = null;
			throw new SessionFailure("attach-failed", error instanceof Error ? error.message : undefined);
		}
		const held = this.#heldStartNotices;
		this.#heldStartNotices = null;
		if (result.ready === null && result.child.state !== "exited") for (const notice of held ?? []) this.#logStartNotice(notice);
		if (this.#disposed) return;
		this.#hostRetention = result.hostToolRetention;
		this.#hostAttach += 1;
		this.#hostCalls?.attached(result.latestSeq);
		if (result.hostCallOverflow) this.#options.log?.warn("The broker holds more unanswered host tool calls than its soft limit; none was dropped.");
		if (result.truncated) {
			this.#agentLiveness.forgetLast();
			if (kind === "reattach") this.#ringGap = true;
		}
		const forced = result.lastForcedClose;
		this.#lossyAttach = false;
		if (kind === "reattach" || result.truncated) {
			this.#options.log?.info(`${kind === "reattach" ? "reattached" : "attached"}: replay from seq ${result.fromSeq} (the broker holds ${result.oldestSeq} to ${result.latestSeq}${result.truncated ? "; the lines in between are gone" : ""})${forced === undefined ? "" : `; the broker (any window) closed a consumer as ${forced.reason === "paced" ? "paced (its socket did not drain)" : "fallen behind its retained lines"} ${Math.round(forced.ageMs / 1000)} s earlier`}`);
		}
		if (result.child.state === "exited") {
			await this.#paint;
			this.#stopped("child-exited", { exitCode: result.child.exitCode, stderr: result.child.stderrTail ?? this.#stderr });
			return;
		}
		this.#rpcProtocol = result.rpcProtocol;
		if (result.ready !== null) this.#processLine(result.ready);
		if (!this.#readySeen) {
			this.#setPhase("attaching", null);
			const ok = await this.#awaitReady(this.#options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
			if (this.#disposed || this.#ended) return;
			// A broker that holds `ready` but no answer to its protocol negotiation is not "not ready": the child is up and its chat protocol never came.
			if (!ok) throw new SessionFailure(result.negotiating ? "negotiation-timeout" : "ready-timeout");
		}
		await this.#resync(kind === "start", kind === "reattach");
	}

	/**
	 * The state read, or {@link STATE_STALLED} once it has been out for the grace while lines keep arriving. OMP writes its answer
	 * in the order of its output, so under a heavy stream it comes after everything it had queued, which can take far longer than
	 * any deadline; a link that delivers is not a lost child. A read that is merely slow, or whose link is quiet, is waited for
	 * as before (and fails at the command deadline when the link is silent).
	 */
	#stateOrStalled(read: Promise<ParsedState | null>): Promise<ParsedState | null | typeof STATE_STALLED> {
		const grace = this.#options.resyncLiveAfterMs ?? DEFAULT_RESYNC_LIVE_AFTER_MS;
		const { promise, resolve } = Promise.withResolvers<ParsedState | null | typeof STATE_STALLED>();
		let timer: unknown = null;
		const look = (): void => {
			timer = null;
			if (this.#linesSinceAttach > 0 && this.#timers.now() - this.#lastActivityAt < grace) resolve(STATE_STALLED);
			else timer = this.#timers.setTimeout(look, grace);
		};
		timer = this.#timers.setTimeout(look, grace);
		void read.then(state => {
			if (timer !== null) this.#timers.clearTimeout(timer);
			timer = null;
			resolve(state);
		});
		return promise;
	}

	/**
	 * Show the conversation live, read-only, while OMP's state answer is still out: the replay is folded, a gap in the broker's
	 * ring is read from the session file (local I/O, never OMP), and everything that needs the session proven (a send, a Stop, the
	 * tools, the readbacks) stays refused until the answer proves it. Resolves whether the tab was shown.
	 */
	async #showLiveUnconfirmed(askedAt: number, answered: () => boolean): Promise<boolean> {
		await this.#readRingGap();
		if (this.#disposed || this.#ended || this.#dropDuringEstablish || answered() || this.#model.phase !== "resyncing") return false;
		this.#awaitingProof = true;
		this.#options.log?.info(`OMP has not answered get_state for ${Math.round(this.#timers.now() - askedAt)} ms, but lines keep arriving (last seq ${this.#lastSeq}, ${this.#linesSinceAttach} since the attach): the tab is shown live and read-only until it does`);
		this.#model = setChatPhase(this.#model, "live", null, STATE_UNCONFIRMED_REASON);
		this.#publish(true);
		return true;
	}

	/**
	 * Bind identity from `get_state`, take the delta since the cursor, and go live with one snapshot. A `reattach` whose state
	 * answer is out for a while with lines still arriving does not wait in "Connecting": see `#stateOrStalled`.
	 */
	async #resync(bind: boolean, reattach = false): Promise<void> {
		this.#resyncRunning = true;
		try {
			await this.#resyncOnce(bind, reattach);
		} finally {
			this.#resyncRunning = false;
			this.#awaitingProof = false;
		}
	}

	async #resyncOnce(bind: boolean, reattach: boolean): Promise<void> {
		this.#resyncs += 1;
		this.#setPhase("resyncing", null);
		const v2 = this.#rpcProtocol === 2 || (this.#rpcProtocol === null && this.#supportsV2);
		if (!v2) {
			await this.#paint;
			this.#fail("state-unavailable");
			return;
		}
		const askedAt = this.#timers.now();
		const statePromise = this.#fetchState(reattach);
		let answered = false;
		void statePromise.then(() => { answered = true; });
		const agentsPromise = this.#fetchAgents(reattach);
		const askDialogPromise = this.#enableAskDialog(reattach);
		await this.#paint;
		let state: ParsedState | null | typeof STATE_STALLED = reattach ? await this.#stateOrStalled(statePromise) : await statePromise;
		if (this.#disposed || this.#ended) return;
		if (state === STATE_STALLED) {
			const shown = await this.#showLiveUnconfirmed(askedAt, () => answered);
			if (this.#disposed || this.#ended) return;
			try {
				state = await statePromise;
			} finally {
				this.#awaitingProof = false;
			}
			if (this.#disposed || this.#ended) return;
			if (state === null && this.#dropDuringEstablish) {
				// The link closed while the answer was out: it cannot come, and the attach is retried on its own schedule, not after the read's deadline.
				this.#dropDuringEstablish = false;
				this.#setPhase("attaching", null);
				throw new SessionFailure("attach-failed", "the broker connection closed before OMP answered the state read");
			}
			// Something else ended the live-but-unconfirmed phase meanwhile (a failure, a stop): it has said why.
			if (shown && this.#model.phase !== "live") return;
			if (state !== null) this.#options.log?.info(`OMP answered get_state ${Math.round(this.#timers.now() - askedAt)} ms after it was asked: the session is confirmed`);
		}
		if (state === null) throw new SessionFailure("state-failed");
		if (!(await this.#followContinuation(state, bind)) || this.#disposed || this.#ended) return;
		const mismatch = this.#identityMismatch(state, bind);
		if (mismatch !== null) {
			this.#fail(mismatch);
			return;
		}
		if (this.#boundFile === null && state.sessionFile !== null && state.sessionId !== null) {
			this.#boundFile = state.sessionFile;
			this.#boundId = state.sessionId;
			this.#emit({ type: "identity", sessionFile: state.sessionFile, sessionId: state.sessionId });
		} else if (this.#boundId === null && state.sessionId !== null) {
			this.#boundId = state.sessionId;
		}
		if (this.#model.header === null && this.#boundId !== null) {
			this.#model = {
				...this.#model,
				header: { id: this.#boundId, cwd: this.#options.cwd, timestamp: new Date(this.#timers.now()).toISOString() },
			};
		}
		this.#identityVerified = true;
		if (this.#hostRegistration !== null) {
			await this.#registerHostTools();
			if (this.#disposed || this.#ended) return;
		}
		const catalogueRevision = this.#commandRevision;
		void this.#sendInternal({ type: "get_available_commands" }).then(outcome => {
			if (this.#disposed || this.#ended || catalogueRevision !== this.#commandRevision || outcome.status !== "accepted") return;
			const data = outcome.response.data;
			if (isRecord(data) && Array.isArray(data.commands)) this.#applyFrame({ type: "available_commands_update", commands: parseCommands(data.commands) });
		});
		await agentsPromise;
		// The resync reset cleared the registry rows; the newest accepted publication restores them until the next one.
		const liveAgents = this.#agentLiveness.last;
		if (liveAgents !== null && !this.#disposed && !this.#ended) this.#applyLocal({ type: "agents_liveness", agents: liveAgents });
		await askDialogPromise;
		await this.#reconcileAfterAttach();
		if (this.#disposed || this.#ended) return;
		this.#model = setChatPhase(this.#model, "live", null, this.#options.reclaimInput !== undefined && !this.#channel.inputOwned ? INPUT_HELD_ELSEWHERE : null);
		this.#autoRecoveryAttempt = 0;
		this.#publish(true);
		this.#hostCalls?.open();
		this.#afterHostToolsLive();
		this.#afterReconcile();
		this.#syncStateReadback();
		this.#lastActivityAt = this.#timers.now();
		this.#armWatchdog();
		// The first baseline reads OMP's side-question history once (the session is new after an extension-host restart, OMP's history is not);
		// a later resync reads it again only to repair a question that was answering. A failure leaves the channel unread.
		if (!this.#btw.loaded || this.#btw.running) void this.#btw.history();
	}

	/**
	 * The entries a (re)attach owes the model. After a ring gap (the broker no longer holds the lines between this window's cursor
	 * and its oldest) OMP wrote an unknown number of entries meanwhile, each with its tool output: asking OMP for them as one
	 * `get_entries` answer queues them through the consumer the broker just closed as too slow and parses them in one turn on the
	 * thread that was too slow. The session file already holds them: the window is re-read from it, and OMP is asked only for what
	 * the file trails by.
	 */
	async #reconcileAfterAttach(): Promise<void> {
		await this.#readRingGap();
		if (this.#disposed || this.#ended) return;
		await this.#reconcileEntries();
	}

	/** Read what a gap in the broker's ring dropped from the session file, once per attach. */
	async #readRingGap(): Promise<void> {
		if (!this.#ringGap) return;
		this.#ringGap = false;
		const fromFile = await this.#rebuildFromDisk();
		if (this.#disposed || this.#ended) return;
		this.#options.log?.info(fromFile
			? `the broker's lines in between are gone: the transcript was re-read from the session file (last entry ${this.#cursor ?? "unknown"})`
			: "the broker's lines in between are gone and the session file could not serve the transcript: OMP is asked for the entries after the cursor instead");
	}

	/**
	 * Whether OMP reports a file that could be a continuation of the bound one: another session file of the same directory
	 * that carries OMP's generated name for the id it reports (`<time>_<id>.jsonl`, how OMP names the file it moves to).
	 * Anything else cannot be proven, so it is judged at once, without reading files.
	 */
	#reportsOtherFile(state: ParsedState): boolean {
		const bound = this.#boundFile;
		const reported = state.sessionFile;
		if (bound === null || reported === null || state.sessionId === null || samePath(reported, bound)) return false;
		return path.basename(reported).toLowerCase().endsWith(`_${state.sessionId}.jsonl`.toLowerCase()) && samePath(path.dirname(reported), path.dirname(bound));
	}

	/**
	 * A state read taken while attached that names another file: the move may be a continuation, which is judged before the
	 * read is applied or failed on.
	 */
	async #judgeMovedState(state: ParsedState, queueRevision: number): Promise<void> {
		if (!(await this.#followContinuation(state, false)) || this.#disposed || this.#ended) return;
		const mismatch = this.#identityMismatch(state, false);
		if (mismatch !== null) this.#fail(mismatch);
		else this.#applyFrame({ type: "state_update", state: this.#newestQueue(state.lite, queueRevision), todoSeed: state.todoSeed });
	}

	/**
	 * Adopt a proven continuation when `state` names a file other than the bound one, before {@link #identityMismatch} judges it.
	 * Resolves `true` when the caller may judge `state` as usual (nothing to follow, no proof, or adopted) and `false` when it must
	 * stop without judging: the session ended or moved to another connection meanwhile, or the catalog refused and the tab failed.
	 * Two reads of the same move share one adoption: the later one waits and then finds the file already bound.
	 */
	async #followContinuation(state: ParsedState, bind: boolean): Promise<boolean> {
		while (this.#continuation !== null) await this.#continuation;
		if (!this.#reportsOtherFile(state)) return true;
		if (this.#disposed || this.#ended) return false;
		const epoch = this.#epochCounter;
		const run = this.#adoptContinuation(state, bind, epoch);
		this.#continuation = run;
		let accepted: boolean;
		try {
			accepted = await run;
		} finally {
			if (this.#continuation === run) this.#continuation = null;
		}
		return accepted && !this.#disposed && !this.#ended && epoch === this.#epochCounter;
	}

	/** `false` only when the catalog refused the continuation; a missing or wrong proof leaves the ordinary identity check to report. */
	async #adoptContinuation(state: ParsedState, bind: boolean, epoch: number): Promise<boolean> {
		const from = this.#boundFile;
		const to = state.sessionFile;
		if (from === null || to === null) return true;
		const stale = (): boolean => this.#disposed || this.#ended || epoch !== this.#epochCounter || this.#boundFile !== from;
		// A first attach reads a file OMP already resolved; only a move that happens while attached can name a file not written yet.
		if (!bind) await this.#awaitFile(to, stale);
		if (stale()) return true;
		let proof: ContinuationProof | null;
		try {
			proof = await (this.#options.proveContinuation ?? proveContinuation)(from, to);
		} catch {
			proof = null;
		}
		// The id OMP serves must be the proven file's own: a proof of the file with another id is no evidence for this session.
		if (stale() || proof === null || proof.toId !== state.sessionId || !samePath(proof.fromFile, from) || !samePath(proof.toFile, to)) return true;
		this.#boundFile = proof.toFile;
		this.#boundId = proof.toId;
		if (this.#model.header !== null) this.#model = { ...this.#model, header: { ...this.#model.header, id: proof.toId } };
		this.#fileMaterialized = true;
		// The old file no longer grows; a reader on it would roll the transcript back.
		this.#reader = null;
		this.#readerLegacyIds = false;
		this.#options.log?.info(`continuation accepted: ${from} -> ${proof.toFile} (${proof.hops} hops)`);
		if (this.#options.acceptContinuation !== undefined) {
			try {
				await this.#options.acceptContinuation(proof);
			} catch {
				if (!this.#disposed && !this.#ended) this.#fail("identity-diverged");
				return false;
			}
		} else this.#emit({ type: "identity", sessionFile: proof.toFile, sessionId: proof.toId, continuation: proof });
		await this.#reopenHistory(proof.toFile);
		if (this.#live && !this.#disposed && !this.#ended) this.#emitState();
		return true;
	}

	/** Wait, bounded, for a file OMP reports but has not written yet. */
	async #awaitFile(file: string, stale: () => boolean): Promise<void> {
		const exists = this.#options.fileExists ?? defaultFileExists;
		const deadline = this.#timers.now() + (this.#options.continuationWaitMs ?? DEFAULT_CONTINUATION_WAIT_MS);
		for (;;) {
			if (await exists(file) || stale()) return;
			const left = deadline - this.#timers.now();
			if (left <= 0) return;
			await new Promise<void>(resolve => this.#timers.setTimeout(resolve, Math.min(left, this.#options.continuationPollMs ?? DEFAULT_CONTINUATION_POLL_MS)));
		}
	}

	/** Point the history reader at the file the session is bound to now; without it the transcript comes from `get_entries`. */
	async #reopenHistory(file: string): Promise<void> {
		try {
			const open = this.#options.openHistory ?? ((target: string) => HistoryReader.open(target));
			const reader = await open(file);
			const history = await reader.snapshot(this.#tailRows);
			if (this.#disposed || this.#ended || this.#boundFile !== file) return;
			this.#reader = reader;
			this.#readerLegacyIds = history.legacyIds;
		} catch {
			this.#historyFallbacks += 1;
		}
	}

	/**
	 * The identity rule, stated once. This tab is bound to one session file and the id in it. OMP must keep serving that pair;
	 * the only change accepted is OMP's own: a PROVEN continuation (the file OMP reports descends from the bound one along
	 * `continuationOf` headers, and the id it reports is the proven file's own), which {@link #followContinuation} adopts before
	 * this check runs, and a provider-only id rotation inside the same file while a rotation is expected (ADR-0059). Every other
	 * difference of file or id is a divergence: `identity-mismatch` at the first attach, `identity-diverged` afterwards.
	 */
	#identityMismatch(state: ParsedState, bind: boolean): RpcErrorCode | null {
		const code: RpcErrorCode = bind ? "identity-mismatch" : "identity-diverged";
		const report = (): RpcErrorCode => {
			this.#options.log?.warn(`identity check failed (${code}): OMP reports file ${state.sessionFile ?? "none"} and id ${state.sessionId ?? "none"}; this tab expects file ${this.#boundFile ?? "any"} and id ${this.#boundId ?? "any"}`);
			return code;
		};
		if (this.#boundFile !== null) {
			if (state.sessionFile === null || !samePath(state.sessionFile, this.#boundFile)) return report();
		}
		if (this.#boundId !== null && state.sessionId !== this.#boundId) {
			if (!this.#rotationAllowed || state.sessionId === null) return report();
			const previousSessionId = this.#boundId;
			this.#boundId = state.sessionId;
			this.#rotationAllowed = false;
			if (this.#boundFile !== null) {
				if (this.#options.acceptProviderIdentity !== undefined) {
					this.#identityAcceptance = this.#options.acceptProviderIdentity(this.#boundFile, state.sessionId, previousSessionId)
						.catch(() => { this.#fail("identity-diverged"); });
				} else this.#emit({ type: "identity", sessionFile: this.#boundFile, sessionId: state.sessionId, previousSessionId });
			}
		}
		return null;
	}

	async #fetchState(patient = false): Promise<ParsedState | null> {
		const answerRevision = this.#stateAnswerRevision;
		const outcome = await this.#sendInternal({ type: "get_state" }, undefined, undefined, patient);
		if (outcome.status !== "accepted") {
			if (outcome.status === "unconfirmed" && answerRevision === this.#stateAnswerRevision) this.#nativeStateUnanswered = true;
			return null;
		}
		return parseStateData(outcome.response.data);
	}

	/**
	 * Opt in to the rich `ask` dialog so one multi-question `ask` arrives as one request carrying every question
	 * (tabs, free switching, one submit). A child without the command keeps asking question by question through
	 * `select`, which this page still renders; the refusal is therefore not an error.
	 */
	async #enableAskDialog(patient = false): Promise<void> {
		await this.#sendInternal({ type: "set_ask_dialog", enabled: true }, undefined, undefined, patient);
	}

	/** Subscribe to bounded progress and read the subagent snapshot on every attach; on failure the agents list is marked unavailable. */
	async #fetchAgents(patient = false): Promise<void> {
		const subscription = await this.#sendInternal({ type: "set_subagent_subscription", level: "progress" }, undefined, undefined, patient);
		if (subscription.status === "accepted") {
			const outcome = await this.#sendInternal({ type: "get_subagents" }, undefined, undefined, patient);
			if (outcome.status === "accepted") return;
		}
		if (!this.#disposed && !this.#ended) this.#applyLocal({ type: "agents_snapshot", agents: [], availability: "unavailable" });
	}

	/** Send `set_host_tools` and report what OMP made of it. */
	async #sendHostTools(tools: readonly RpcHostToolDefinition[]): Promise<HostToolSendOutcome> {
		const outcome = await this.#sendInternal({ type: "set_host_tools", tools });
		if (outcome.status === "accepted") return { status: "accepted", toolNames: toolNamesOf(outcome.response.data) };
		return outcome.status === "unconfirmed" ? { status: "unconfirmed" } : { status: "refused" };
	}

	/**
	 * Register Desk's host tools once per attachment, before the session is published as live. A broker from an earlier
	 * build (no retention) gets none: it would lose a call across a reload; ordinary Chat is unaffected and the Chat
	 * says once, after going live, that the session must be restarted to get the tools.
	 */
	async #registerHostTools(): Promise<void> {
		const registration = this.#hostRegistration;
		const provider = this.#options.hostTools;
		if (registration === null || provider === undefined || this.#hostRegisteredAttach === this.#hostAttach) return;
		if (!this.#hostRetention) {
			if (provider.tools().length > 0) this.#hostNoticePending = true;
			registration.retractOnly();
			return;
		}
		// Only the input owner can write to OMP; a read-only window registers when (if ever) it takes the claim.
		if (!this.#channel.inputOwned) {
			registration.retractOnly();
			return;
		}
		this.#hostRegisteredAttach = this.#hostAttach;
		this.#hostToolsDirty = false;
		await registration.sync();
	}

	/** Settings changed the tool set: re-register on a live session, serialized and coalesced; otherwise just stop what is no longer allowed. */
	#hostToolsChanged(): void {
		const registration = this.#hostRegistration;
		if (registration === null || this.#disposed || this.#ended) return;
		if (this.#live && this.#identityVerified && this.#hostRetention && this.#channel.inputOwned) {
			void registration.sync();
			return;
		}
		this.#hostToolsDirty = true;
		registration.retractOnly();
	}

	/** After the live transition: a tool set that changed meanwhile is registered, and an old broker's session gets its one notice. */
	#afterHostToolsLive(): void {
		if (this.#hostToolsDirty && this.#hostRetention && this.#hostRegistration !== null) {
			this.#hostToolsDirty = false;
			void this.#hostRegistration.sync();
		}
		if (this.#hostNoticePending && !this.#hostNoticeShown) {
			this.#hostNoticePending = false;
			this.#hostNoticeShown = true;
			this.#applyLocal({
				type: "command_feedback",
				message: "This session was started by an earlier OMP Desk build, so it cannot use Desk's debugger tools. Stop and restart the session to get them.",
			});
		}
	}

	#onChannelEvent(event: RpcChannelEvent): void {
		if (this.#disposed) return;
		switch (event.type) {
			case "line":
				this.#linesSinceAttach += 1;
				if (this.#stall !== null) this.#endStall();
				this.#lastActivityAt = this.#timers.now();
				this.#onLine(event.seq, event.line);
				return;
			case "ready":
				// Not a ring line: never deduplicated against the folded seq. A repeat is harmless.
				if (event.rpcProtocol !== null) this.#rpcProtocol = event.rpcProtocol;
				if (!this.#readySeen) this.#processLine(event.line);
				return;
			case "stderr": {
				const bytes = Buffer.from(this.#stderr + event.text);
				let start = Math.max(0, bytes.length - STDERR_TAIL_BYTES);
				while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
				this.#stderr = bytes.subarray(start).toString("utf8");
				this.#logSlowStartNotices(event.text);
				return;
			}
			case "child":
				if (event.status.state === "exited") this.#stopped("child-exited", { exitCode: event.status.exitCode, stderr: event.status.stderrTail ?? this.#stderr });
				return;
			case "input-owner":
				this.#hostCalls?.ownerChanged();
				if (event.owned && this.#model.readOnlyReason === INPUT_HELD_ELSEWHERE) {
					this.#model = setChatPhase(this.#model, this.#model.phase, this.#model.code, null);
					this.#emitState();
				}
				if (event.owned && this.#live && this.#identityVerified) void this.#registerHostTools();
				return;
			case "closed":
				if (event.reason === "disconnected") {
					this.#noteBrokerClose(event.detail, event.byClient === true);
					this.#hostCalls?.closeGate("the broker connection closed");
					if (this.#establishing) {
						this.#dropDuringEstablish = true;
						// The answer a tab shown live is waiting for can no longer come over this connection.
						if (this.#awaitingProof) this.#failAllCommands("closed");
					} else void this.#reattach();
				}
				else this.#stopped(event.reason === "child-exited" ? "child-exited" : null);
				return;
		}
	}

	#onLine(seq: number, line: string): void {
		if (seq <= this.#lastSeq) return;
		this.#lastSeq = seq;
		if (line.startsWith('{"type":"message_update"')) {
			const match = MESSAGE_ID_TAIL.exec(line.slice(-100));
			if (match !== null) {
				const id = match[1]!;
				this.#updates.delete(id);
				this.#updates.set(id, line);
				if (this.#updateTimer === null) {
					const wait = Math.max(0, MESSAGE_UPDATE_PACE_MS - (this.#timers.now() - this.#updatesFlushedAt));
					this.#updateTimer = this.#timers.setTimeout(() => {
						this.#updateTimer = null;
						meterWork("chat reply flush", () => this.#flushUpdates());
					}, wait);
				}
				return;
			}
		}
		this.#lineSeq = seq;
		this.#flushUpdates();
		this.#processLine(line);
	}

	/** Parse and apply the latest `message_update` per `messageId` collected since the last flush. */
	#flushUpdates(): void {
		if (this.#updateTimer !== null) {
			this.#timers.clearTimeout(this.#updateTimer);
			this.#updateTimer = null;
		}
		if (this.#updates.size === 0) return;
		this.#updatesFlushedAt = this.#timers.now();
		const lines = [...this.#updates.values()];
		this.#updates.clear();
		for (const line of lines) this.#processLine(line);
	}

	#dropUpdates(): void {
		if (this.#updateTimer !== null) {
			this.#timers.clearTimeout(this.#updateTimer);
			this.#updateTimer = null;
		}
		this.#updates.clear();
	}

	#processLine(line: string): void {
		const read = this.#frames.pushLine(line);
		switch (read.kind) {
			case "frame":
				try {
					this.#onFrame(read.frame);
				} catch {
					// A frame the model cannot fold must not strand the rest of the stream half-applied:
					// the authoritative rebuild repairs whatever the failed fold missed.
					this.#frameFailed();
				}
				return;
			case "error":
				this.#protocolErrors += 1;
				this.#scheduleResync();
				return;
			default:
				return;
		}
	}

	#onFrame(frame: Record<string, unknown>): void {
		// `/btw` frames are a side channel: never a transcript row, a turn or a queue entry.
		if (this.#btw.onFrame(frame)) return;
		const phase = this.#resetPhase;
		if (phase !== null) {
			if (frame.type === "prompt_result" && frame.id === phase.id) {
				if (phase.kind === "fresh") {
					phase.result = frame.agentInvoked === true && frame.status === "aborted" && frame.sessionSettled === true;
					if (frame.agentInvoked === true && !phase.result) this.#resetFellThrough();
				} else if (frame.agentInvoked === false && frame.status === "completed") phase.result = true;
				else if (frame.status === "error" || frame.agentInvoked === true) {
					phase.result = false;
					if (frame.agentInvoked === true) this.#resetFellThrough();
				}
				// False/aborted is a detach, not completion; wait for the handler's completed result.
				if (phase.result !== undefined) phase.wake?.();
				if (this.#freshFence) void this.#finishFreshFence();
				else if (this.#navigationFence?.id === phase.id && this.#phaseFinished(phase)) {
					this.#navigationFence = null;
					if (this.#navigation === null) this.#resetPhase = null;
					this.#syncHeld();
				}
				return;
			}
			if (frame.type === "message_start" && isRecord(frame.message) && frame.message.role === "user") this.#resetFellThrough();
		}
		const navigation = this.#navigation;
		// The navigation command's own completion and coded refusals belong to `navigate`, not to the transcript.
		if (navigation !== null) {
			if (frame.type === "prompt_result" && frame.id === navigation.id) {
				if (navigation.errorPath !== CLEAR_ERROR_PATH) navigation.finish?.(frame.agentInvoked === true ? "fell-through" : "result");
				return;
			}
			if (frame.type === "extension_error" && frame.extensionPath === navigation.errorPath) {
				if (navigation.errors.length < 8) navigation.errors.push(typeof frame.error === "string" ? frame.error.slice(0, 200) : "");
				return;
			}
			// The command text became a user message: an input hook rewrote it, or OMP no longer routes it.
			if (frame.type === "message_start" && isRecord(frame.message) && frame.message.role === "user" && JSON.stringify(frame.message.content ?? "").includes(navigation.requestId)) navigation.finish?.("fell-through");
		}
		// OMP's `/fresh` prints "Fresh provider session started (N provider state pruned)". A clear runs that builtin inside itself, and
		// a window that attaches replays the line from the broker's ring before its Chat is live, with nothing left to say it was a
		// clear's: either way it is not a row. A `/fresh` typed in a live Chat still shows it.
		if (frame.type === "command_output" && ((phase?.kind === "fresh" && navigation?.errorPath === CLEAR_ERROR_PATH) || (typeof frame.text === "string" && FRESH_REPORT.test(frame.text) && !this.#live))) return;
		// An explicit `/context` request reads the report from the frame; the frame still renders as the notice it is.
		// OMP's output carries no request id: this is the first report observed while the request waits, not a proven answer to it.
		const pending = this.#contextRequest;
		if (pending !== null && !pending.captured && frame.type === "command_output" && typeof frame.text === "string" && isContextReportText(frame.text)) {
			pending.captured = true;
			pending.capture({ text: frame.text, at: this.#timers.now(), usageTokens: this.#model.state?.contextUsage?.tokens ?? null });
		}
		// A maintenance pass takes the next command output as its report; the line still renders as a notice. Any
		// other output is a background builtin (`/compact`, `/handoff` typed in the composer) that reports only when it
		// is done, long after its acknowledgement: that line is the first moment the context usage can be read back.
		if (frame.type === "command_output") {
			const report = this.#maintenanceReport;
			if (report !== null) {
				this.#maintenanceReport = null;
				report(typeof frame.text === "string" ? frame.text : "");
			} else if (this.#live) {
				void this.#refreshState();
				// The commit precedes the report, and nothing else asks for the file here: without this read the divider would wait for the next turn.
				if (typeof frame.text === "string" && compactionReportOf(frame.text)?.status === "complete") void this.#rebuild();
			}
		}
		// Only a navigation or a maintenance pass sends a prompt with an internal id: a result after its wait ended
		// (timeout, fall-through) is not a user turn. It lifts a navigation's fence; the re-read shows the outcome.
		if (frame.type === "prompt_result" && typeof frame.id === "string" && frame.id.startsWith(INTERNAL_ID_PREFIX)) {
			// A reload detach result does not establish handler completion and cannot lift a clear fence.
			if (this.#navigationFence?.id === frame.id && this.#navigationFence.clear !== true) this.#navigationFence = null;
			this.#syncHeld();
			this.#requestReconcile();
			return;
		}
		switch (frame.type) {
			case "response":
				this.#onResponse(frame);
				return;
			case "ready":
				this.#onReady(frame);
				return;
			case "host_tool_call":
				this.#hostCalls?.onCall(frame, this.#lineSeq);
				return;
			case "host_tool_cancel":
				this.#hostCalls?.onCancel(frame);
				return;
			case "extension_ui_request":
				this.#onUiRequest(frame);
				return;
			case "rpc_frame_error":
				this.#onDroppedFrame(frame);
				return;
			default: {
				const event = toChatEventFrame(frame, this.#timers.now());
				if (event !== null) this.#applyFrame(event);
			}
		}
	}

	/**
	 * OMP dropped an event that did not fit its transport limit: a notice names it, the log keeps the line, and a drop
	 * that leaves the model behind the session is made up from the file (the same read an `agent_end` asks for).
	 */
	#onDroppedFrame(frame: Record<string, unknown>): void {
		const type = droppedFrameType(frame);
		const notice = droppedFrameNotice(frame);
		this.#options.log?.warn(`OMP dropped ${type === null ? "an event" : `a "${type}" event`} that did not fit the connection; ${droppedFrameAffectsState(type) ? "reading the session file again" : "nothing to recover"}.`);
		this.#applyFrame(notice);
		if (!this.#live || !droppedFrameAffectsState(type)) return;
		if (type === "message_end" && this.#model.stream !== null) {
			this.#model = finalizeDroppedStream(this.#model, { now: this.#timers.now() });
			this.#publish();
		}
		// The two frames below carry state only `get_state` holds, and a lost end of a pass would keep the Chat in "compacting" for good.
		if (type === "auto_compaction_end") {
			if (this.#model.maintenance?.status === "working") this.#model = { ...this.#model, maintenance: null };
			this.#publish();
			void this.#refreshState();
		} else if (type === "queue_update") {
			this.#queueRevision += 1;
			void this.#refreshState();
		}
		this.#requestReconcile();
	}

	#onReady(frame: Record<string, unknown>): void {
		const versions = frame.supportedProtocolVersions;
		this.#supportsV2 = Array.isArray(versions) && versions.includes(2);
		const first = !this.#readySeen;
		this.#readySeen = true;
		if (first) this.#options.onReady?.();
		for (const waiter of this.#readyWaiters.splice(0)) waiter(true);
	}

	/** Logs each complete stderr line that is OMP's slow-start notice, as it arrives (the exit tail alone shows it only after the process ended); no other stderr text is logged, and nothing once OMP is ready. */
	#logSlowStartNotices(text: string): void {
		const lines = (this.#stderrLine + text).split(/\r?\n/);
		const rest = lines.pop()!;
		this.#stderrLine = rest.length > STDERR_LINE_CHARS ? "" : rest;
		if (this.#readySeen) return;
		for (const line of lines) {
			const plain = stripAnsi(line, STDERR_LINE_CHARS).trim();
			if (!OMP_SLOW_START_NOTICE.test(plain)) continue;
			if (this.#heldStartNotices !== null) this.#heldStartNotices.push(plain);
			else this.#logStartNotice(plain);
		}
	}

	/** A reattach before OMP is ready replays the notices already logged: each is logged once. */
	#logStartNotice(notice: string): void {
		if (this.#loggedStartNotices.has(notice)) return;
		this.#loggedStartNotices.add(notice);
		this.#options.log?.info(`OMP start: ${notice}`);
	}

	#onResponse(frame: Record<string, unknown>): void {
		if (!isResponseFrame(frame)) return;
		const id = frame.id;
		if (typeof id !== "string") return;
		if (this.#resetPhase?.id === id) {
			this.#resetPhase.response = frame;
			if (isRecord(frame.data) && frame.data.agentInvoked === true) this.#resetFellThrough();
		}
		if (this.#navigationFence?.id === id) {
			if (this.#freshFence) {
				void this.#finishFreshFence();
			} else if (this.#resetPhase?.id !== id || this.#phaseFinished(this.#resetPhase)) {
				this.#navigationFence = null;
				this.#syncHeld();
			}
		}
		const pending = this.#pendingCommands.get(id);
		if (pending !== undefined) {
			this.#pendingCommands.delete(id);
			this.#timers.clearTimeout(pending.timer);
			// Apply authority at dispatch, before resolving the promise or processing a later stdout line.
			if (pending.command.type === "get_state" && frame.success) {
				const state = parseStateData(frame.data);
				if (state !== null) {
					this.#stateAnswerRevision += 1;
					this.#nativeStateUnanswered = false;
					if (this.#identityVerified && this.#reportsOtherFile(state)) void this.#judgeMovedState(state, pending.queueRevision);
					else {
						const mismatch = this.#identityVerified ? this.#identityMismatch(state, false) : null;
						if (mismatch !== null) this.#fail(mismatch);
						else this.#applyFrame({ type: "state_update", state: this.#newestQueue(state.lite, pending.queueRevision), todoSeed: state.todoSeed });
					}
				}
			}
			if (pending.command.type === "get_subagents") {
				const agents = frame.success && isRecord(frame.data) ? parseAgentRoster(frame.data.subagents) : null;
				this.#applyLocal({ type: "agents_snapshot", agents: agents ?? [], availability: agents === null ? "unavailable" : "available" });
			}
			pending.resolve(frame);
			return;
		}
		if (id.startsWith(VSC_ID_PREFIX)) {
			this.#emit({
				type: "late-response",
				requestId: id.slice(VSC_ID_PREFIX.length),
				success: frame.success,
				...(typeof frame.code === "string" ? { code: frame.code } : {}),
			});
		}
	}

	#onUiRequest(frame: Record<string, unknown>): void {
		const id = frame.id;
		switch (frame.method) {
			case "select":
			case "confirm":
			case "input":
			case "ask":
			case "form":
			case "editor": {
				const normalized = normalizeUiRequest(frame);
				if (normalized === null) {
					// Never leave OMP waiting on a dialog this extension cannot render.
					this.#unrenderableDialogs += 1;
					if (typeof id === "string") void this.#channel.writeLine(encodeUiResponse(id, { cancelled: true })).catch(() => undefined);
					return;
				}
				// The page counts an `ask` or `form` timeout down to the moment OMP started it, which is the moment this frame arrived.
				const request = (normalized.method === "ask" || normalized.method === "form") && normalized.timeoutMs !== undefined ? { ...normalized, expiresAt: this.#timers.now() + normalized.timeoutMs } : normalized;
				this.#model = applyChatUiRequest(this.#model, request);
				this.#restartCommandDeadlines();
				if (this.#live) this.#emit({ type: "ui-request", epoch: this.epoch, request });
				this.#emitModel();
				return;
			}
			case "cancel":
				if (typeof frame.targetId === "string") this.#dropDialog(frame.targetId);
				return;
			case "setStatus":
				// The Desk liveness signal is data for the Agents row, never status-line text.
				if (frame.statusKey === AGENT_LIVENESS_STATUS_KEY) {
					const agents = this.#agentLiveness.accept(frame.statusText, this.#model.header?.id ?? this.#boundId);
					if (agents !== null) this.#applyFrame({ type: "agents_liveness", agents });
					return;
				}
				if (typeof frame.statusKey === "string") {
					this.#applyFrame({
						type: "ui_status",
						key: frame.statusKey,
						text: typeof frame.statusText === "string" ? frame.statusText : null,
					});
				}
				return;
			case "setWidget":
				if (typeof frame.widgetKey === "string") {
					const lines = Array.isArray(frame.widgetLines)
						? frame.widgetLines.filter((line): line is string => typeof line === "string")
						: null;
					const placement: { placement?: "aboveEditor" | "belowEditor" } = frame.widgetPlacement === "aboveEditor" || frame.widgetPlacement === "belowEditor" ? { placement: frame.widgetPlacement } : {};
					this.#applyFrame({ type: "ui_widget", key: frame.widgetKey, lines, ...placement });
				}
				return;
			case "notify": {
				if (typeof frame.message !== "string" || frame.message.trim().length === 0) return;
				// Untrusted extension text: bounded here, shown as text (never markup) by the page and the host.
				const message = frame.message.slice(0, 2_000);
				if (frame.notifyType === "error") { if (this.#live) this.#emit({ type: "extension-error", message }); }
				// `info` is dropped: extensions use it for running commentary (a tool intent per call) that the working
				// status already shows; a banner per call only duplicated it. Warnings stay until dismissed.
				else if (frame.notifyType === "warning") this.#applyFrame({ type: "ui_notify", level: "warning", message });
				return;
			}
			case "set_editor_text":
				if (typeof frame.text === "string") this.#applyFrame({ type: "ui_editor_text", text: frame.text });
				return;
			case "open_url":
				if (typeof frame.url === "string") {
					this.#emit({
						type: "open-url",
						url: frame.url,
						...(typeof frame.launchUrl === "string" ? { launchUrl: frame.launchUrl } : {}),
						...(typeof frame.instructions === "string" ? { instructions: frame.instructions } : {}),
					});
				}
				return;
			default:
				// `setTitle` is ignored (the title stays the index's); unknown methods are ignored.
				return;
		}
	}

	#dropDialog(targetId: string): void {
		const before = this.#model;
		this.#model = applyChatUiCancel(this.#model, targetId);
		if (this.#model !== before) {
			this.#restartCommandDeadlines();
			if (this.#live) this.#emit({ type: "ui-cancel", epoch: this.epoch, targetId });
		}
		this.#emitModel();
	}

	get #live(): boolean {
		return this.#model.phase === "live";
	}

	/** Fold one frame into the shadow model, forward it when live, and run its side effects. */
	#applyFrame(frame: ChatEventFrame): void {
		if (frame.type === "available_commands_update") this.#commandRevision += 1;
		const previousAgents = this.#model.agents;
		this.#model = reduceChatFrame(this.#model, frame, { now: this.#timers.now() });
		if (frame.type === "subagent_lifecycle" && frame.payload.status === "started" && this.#model.agents.has(frame.payload.id)) {
			this.#subagentReferences.delete(frame.payload.id);
			this.#subagentReferences.add(frame.payload.id);
		} else if (frame.type === "agents_snapshot" || frame.type === "agents_liveness") {
			for (const agent of frame.agents) { this.#subagentReferences.delete(agent.id); this.#subagentReferences.add(agent.id); }
		}
		while (this.#subagentReferences.size > 256) {
			const oldest = this.#subagentReferences.values().next();
			if (!oldest.done) this.#subagentReferences.delete(oldest.value);
		}
		if (this.#live) {
			this.#emit({ type: "event", epoch: this.epoch, frame });
			this.#emitModel();
		}
		this.#syncStateReadback();
		this.#syncHeld();
		this.#todoHud.sync();
		if (this.#live && this.#model.asyncPaused) {
			let terminalChild = false;
			if (frame.type === "subagent_lifecycle") {
				terminalChild = frame.payload.status !== "started" && previousAgents.has(frame.payload.id) && !this.#model.agents.has(frame.payload.id);
			} else if (frame.type === "subagent_progress") {
				const before = previousAgents.get(frame.payload.progress.id)?.status;
				const after = this.#model.agents.get(frame.payload.progress.id)?.status;
				terminalChild = (before === "pending" || before === "running") && (after === "completed" || after === "failed" || after === "aborted");
			}
			if (terminalChild) void this.#readState();
		}
		switch (frame.type) {
			case "message_end":
				this.#reconcileAttempts = 0;
				// The transcript recorded a prompt while messages are listed: OMP does not report every delivery of a
				// steer it took into a streaming response, so read the queue back rather than keep listing it.
				if (frame.message.role === "user" && this.#live && (this.#model.state?.queuedMessageCount ?? 0) > 0) void this.#refreshState();
				return;
			case "queue_update":
				this.#queueRevision += 1;
				return;
			case "agent_end":
				this.#requestReconcile();
				return;
			case "prompt_result":
				this.#onPromptResult(frame);
				return;
			case "session_settled":
				void this.#afterSettle();
				return;
			case "todo_auto_clear":
				if (this.#live) void this.#refreshState();
				return;
			case "tool_execution_start":
				// A tool ran: no Stop can take the message back now, so its images are no longer worth holding.
				for (const entry of this.#ledger) entry.anchor = null;
				return;
			case "tool_execution_end":
				if (frame.toolName === "eval" && this.#live) void this.#refreshState();
				return;
			case "auto_compaction_end":
				// A pass changes the context size without a turn: `session_settled` never follows it, so the footer's
				// context usage (read only from `get_state`) would keep the figure from before the pass.
				if (this.#live) {
					void this.#rebuild();
					void this.#refreshState();
				}
				return;
			case "session_info_update":
			case "config_update":
			case "available_commands_update":
				if (this.#slashArmed && this.#live) void this.#checkIdentity();
				return;
			default:
				return;
		}
	}

	/** Apply a frame this session produced itself (never forwarded from the child). */
	#applyLocal(frame: ChatEventFrame): void {
		this.#applyFrame(frame);
	}

	#onPromptResult(frame: Extract<ChatEventFrame, { type: "prompt_result" }>): void {
		const requestId = typeof frame.id === "string" && frame.id.startsWith(VSC_ID_PREFIX) ? frame.id.slice(VSC_ID_PREFIX.length) : null;
		const result: ChatPromptResult = {
			id: typeof frame.id === "string" ? frame.id : null,
			status: frame.status,
			agentInvoked: frame.agentInvoked,
			sessionSettled: frame.sessionSettled,
		};
		if (requestId !== null) {
			const at = this.#ledger.findIndex(entry => entry.requestId === requestId);
			const [entry] = at >= 0 ? this.#ledger.splice(at, 1) : [];
			// A prompt whose own Stop restores it, and one already shown to the page as unconfirmed, are accounted for there.
			if (entry !== undefined && frame.status === "error" && entry.verbatim && !entry.unconfirmed && this.#withdrawal?.promptRequestId !== requestId) {
				this.#failedPrompts.push({ entry, error: frame.error ?? null });
				if (this.#failedPrompts.length > MAX_LEDGER) this.#failedPrompts.shift();
			}
			const withdrawal = this.#withdrawal;
			if (withdrawal !== null && withdrawal.promptRequestId === requestId) {
				withdrawal.result = { status: frame.status, agentInvoked: frame.agentInvoked };
				withdrawal.wake?.();
			}
		}
		this.#emit({ type: "prompt-result", requestId, result });
		if (this.#slashArmed && !frame.agentInvoked && this.#live) void this.#checkIdentity();
		this.#requestReconcile();
	}

	#requestReconcile(): void {
		if (!this.#live) return;
		if (this.#reconcileRunning) {
			this.#reconcileAgain = true;
			return;
		}
		void this.#runReconcile();
	}

	async #runReconcile(): Promise<void> {
		// A navigation re-syncs through this serializer as soon as its command answered; reading mid-command could
		// only show a leaf that moved without its marker yet.
		if (this.#navigation !== null && !this.#navigation.waitEnded) return;
		this.#reconcileRunning = true;
		try {
			do {
				this.#reconcileAgain = false;
				await this.#reconcileEntries();
			} while (this.#reconcileAgain && this.#live);
		} finally {
			this.#reconcileRunning = false;
			for (const resolve of this.#reconcileIdleWaiters.splice(0)) resolve();
		}
		this.#afterReconcile();
	}

	/** After a pass: retry while a pending row stays unmatched, then flag it *not yet saved* once settled. */
	#afterReconcile(): void {
		this.#clearReconcileTimer();
		const fence = this.#navigationFence;
		if (fence !== null && this.#model.entries.some(entry => {
			if (fence.clear !== true) return navigationMarker(entry)?.requestId === fence.requestId;
			const marker = clearMarker(entry);
			return marker?.requestId === fence.requestId && this.#model.entries.some(boundary => boundary.type === "reset_boundary" && boundary.id === marker.boundaryId);
		})) this.#navigationFence = null;
		this.#syncHeld();
		if (!this.#live) return;
		this.#failedPromptCheck();
		if (this.#model.pending.size === 0) {
			this.#reconcileAttempts = 0;
			this.#lostPromptCheck();
			return;
		}
		// Rows replayed from a branch the user rewound away from are saved there, not lost: drop them once settled.
		if (this.#reconcileAttempts === 0 && this.#model.settled && this.#model.branches.length > 0 && !this.#offPathCheck && [...this.#model.pending.values()].some(row => !row.unsaved && row.hidden !== true)) {
			this.#offPathCheck = true;
			void this.#dropPendingSavedElsewhere().finally(() => { this.#offPathCheck = false; });
		}
		this.#reconcileAttempts += 1;
		const budget = this.#options.reconcileAttempts ?? DEFAULT_RECONCILE_ATTEMPTS;
		if (this.#reconcileAttempts < budget) {
			this.#reconcileTimer = this.#timers.setTimeout(() => {
				this.#reconcileTimer = null;
				this.#requestReconcile();
			}, this.#options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS);
			return;
		}
		if (this.#model.settled) {
			const marked = markPendingUnsaved(this.#model);
			if (marked !== this.#model) {
				this.#model = marked;
				this.#publish();
			}
			this.#lostPromptCheck();
		}
	}

	/** One full read: the file's entries off the active path consume the pending rows they persisted. */
	async #dropPendingSavedElsewhere(): Promise<void> {
		const reader = this.#reader;
		if (reader !== null) {
			try {
				// The size is read from a fresh index: a re-index in progress reports none.
				await reader.refresh();
				if (this.#fileServes()) {
					if (!this.#offPathFromFileLogged) {
						this.#offPathFromFileLogged = true;
						this.#options.log?.info(`a check of rows saved on another branch is served from the session file (${Math.round(reader.indexedBytes / (1024 * 1024))} MiB), not by get_entries`);
					}
					const offPath = await reader.recentOffPath(this.#model.leafId);
					if (this.#disposed || this.#ended) return;
					const next = dropPendingSavedElsewhere(this.#model, offPath, { now: this.#timers.now() });
					if (next === this.#model) return;
					this.#model = next;
					if (this.#live) this.#publish();
					return;
				}
			} catch {
				this.#historyFallbacks += 1;
			}
		}
		const outcome = await this.#sendInternal({ type: "get_entries" });
		if (outcome.status !== "accepted" || this.#disposed || this.#ended) return;
		const data = outcome.response.data;
		if (!isRecord(data) || !Array.isArray(data.entries)) return;
		const raw = data.entries.filter(isRecord);
		const onPath = new Set(branchOf(raw, typeof data.leafId === "string" ? data.leafId : null).rows.map(row => row.id));
		const offPath = raw.flatMap(row => { if (onPath.has(row.id)) return []; const parsed = parseChatEntry(row); return parsed === null ? [] : [parsed]; });
		const next = dropPendingSavedElsewhere(this.#model, offPath, { now: this.#timers.now() });
		if (next === this.#model) return;
		this.#model = next;
		if (this.#live) this.#publish();
	}

	#clearReconcileTimer(): void {
		if (this.#reconcileTimer !== null) {
			this.#timers.clearTimeout(this.#reconcileTimer);
			this.#reconcileTimer = null;
		}
	}

	/**
	 * `get_entries { since: cursor }` merged into the model. An unknown cursor, a legacy-id file or a missing reader
	 * takes one full read (deferred to settle while a turn streams). A delta that does not extend the known leaf, or
	 * an empty one whose leaf moved (a rewind, OMP's own turn recovery), rebuilds the window at the live leaf.
	 */
	async #reconcileEntries(): Promise<void> {
		const since = this.#cursor;
		if (since === null && this.#model.working) {
			this.#needFull = true;
			return;
		}
		const outcome = await this.#sendInternal(since === null ? { type: "get_entries" } : { type: "get_entries", since });
		if (this.#disposed || this.#ended) return;
		if (outcome.status !== "accepted") {
			if (outcome.status === "refused" && outcome.code === "unknown_since") {
				this.#cursor = null;
				if (this.#model.working) this.#needFull = true;
				else await this.#reconcileEntries();
			}
			return;
		}
		const data = outcome.response.data;
		if (!isRecord(data) || !Array.isArray(data.entries)) return;
		const raw = data.entries.filter(isEntryRecord);
		const leafId = typeof data.leafId === "string" ? data.leafId : null;
		this.#needFull = false;
		if (since === null) {
			meterWork("chat transcript rebuild", () => this.#applyFull(raw, leafId));
			return;
		}
		const live = { leafId, lastId: typeof raw.at(-1)?.id === "string" ? raw.at(-1)!.id as string : since };
		if (raw.length === 0) {
			if (leafId !== this.#model.leafId) await this.#rebuild(live);
			else this.#authoritativeReads += 1;
			return;
		}
		const branch = branchOf(raw, leafId);
		const expectedParent = this.#model.leafId;
		if (!branch.found || (expectedParent !== null && branch.rootParent !== expectedParent)) {
			await this.#rebuild(live);
			return;
		}
		this.#cursor = live.lastId;
		const rows = branch.rows.flatMap(row => { const parsed = parseChatEntry(row); return parsed === null ? [] : [parsed]; });
		this.#model = applyChatEntries(this.#model, rows, leafId, { now: this.#timers.now() });
		this.#authoritativeReads += 1;
		if (this.#live) {
			this.#emit({ type: "entries", payload: { epoch: this.epoch, entries: rows, leafId } });
			this.#emitModel();
		}
		this.#todoHud.sync();
	}

	/**
	 * A full `get_entries`: authoritative for the whole active branch. With a reader, only the tail window is applied
	 * (older rows load from disk, by ancestry), so a long session never repaints in full.
	 */
	#applyFull(raw: readonly Record<string, unknown>[], leafId: string | null): void {
		const branch = branchOf(raw, leafId);
		let rows = branch.rows.flatMap(row => { const parsed = parseChatEntry(row); return parsed === null ? [] : [parsed]; });
		let olderCount = 0;
		if (this.#reader !== null && !this.#readerLegacyIds) {
			const window = transcriptWindow(rows, this.#tailRows, null);
			const sourceIds = new Set(window.rows.flatMap(card => card.sourceIds));
			const first = window.olderRows === 0 ? 0 : rows.findIndex(entry => sourceIds.has(entry.id));
			if (first > 0) {
				olderCount = rows.slice(0, first).filter(entry => rendersTranscriptEntry(entry)).length;
				rows = rows.slice(first);
			}
		}
		this.#cursor = raw.at(-1)?.id === undefined ? null : (raw.at(-1)!.id as string);
		const branches = computeBranchPoints(branchNodesOf(raw), branch.rows.map(row => row.id as string));
		this.#model = { ...applyChatRewrite(this.#model, rows, olderCount, leafId, { now: this.#timers.now() }), branches };
		this.#authoritativeReads += 1;
		if (this.#live) this.#publish();
	}

	/**
	 * The active branch changed under us (or the delta cannot be attached): reload the window from disk, else a full
	 * read. `live` is what the process just reported; the disk is used only when it holds exactly that (its last entry
	 * is the live cursor, and the live leaf is indexed), because OMP's write queue can trail the process. One short
	 * second look, then `get_entries`. Without `live` (after compaction) the disk is taken as it is.
	 */
	async #rebuild(live?: { leafId: string | null; lastId: string }): Promise<void> {
		if (await this.#rebuildFromDisk(live)) return;
		this.#cursor = null;
		if (this.#model.working) this.#needFull = true;
		else await this.#reconcileEntries();
	}

	/**
	 * The disk half of {@link #rebuild}: reload the window from the session file. `true` when the window now holds what the
	 * file holds (or the session ended meanwhile); `false` when the file cannot serve (no reader, a trailing or unreadable
	 * file, legacy ids) and the caller must ask OMP.
	 */
	async #rebuildFromDisk(live?: { leafId: string | null; lastId: string }): Promise<boolean> {
		const reader = this.#reader;
		if (reader === null) return false;
		try {
			for (let attempt = 0; ; attempt += 1) {
				await reader.refresh();
				const history = await reader.snapshot(this.#tailRows, live?.leafId);
				if (this.#disposed || this.#ended) return true;
				const agrees = live === undefined || (history.lastId === live.lastId && history.leafId === live.leafId);
				if (agrees || history.legacyIds) {
					this.#applyDiskHistory(history);
					if (history.legacyIds) return false;
					this.#needFull = false;
					this.#authoritativeReads += 1;
					return true;
				}
				if (attempt > 0) return false;
				await new Promise<void>(resolve => this.#timers.setTimeout(resolve, REBUILD_RETRY_MS));
				if (this.#disposed || this.#ended) return true;
			}
		} catch {
			this.#historyFallbacks += 1;
			return false;
		}
	}

	/** Put a snapshot of the session file into the model: its window, its cursor, its branches. */
	#applyDiskHistory(history: HistorySnapshot): void {
		meterWork("chat history apply", () => {
			this.#cursor = history.legacyIds ? null : history.lastId;
			this.#todoHudHistory = history.todoHud;
			this.#model = { ...applyChatRewrite(this.#model, history.entries, history.olderCount, history.leafId, { now: this.#timers.now() }), branches: history.branches };
			this.#todoHud.historyChanged();
			if (this.#live) this.#publish();
		});
	}

	/** Whether a read of the whole transcript should come from the session file: it is large, and the file can serve. */
	#fileServes(): boolean {
		const reader = this.#reader;
		if (reader === null || this.#readerLegacyIds) return false;
		return reader.indexedBytes >= (this.#options.largeSessionBytes ?? DEFAULT_LARGE_SESSION_BYTES);
	}

	async #afterSettle(): Promise<void> {
		if (!this.#live) return;
		const state = await this.#fetchState();
		if (this.#disposed || this.#ended || !this.#live || state === null) return;
		if (!(await this.#followContinuation(state, false)) || this.#disposed || this.#ended || !this.#live) return;
		const mismatch = this.#identityMismatch(state, false);
		if (mismatch !== null) {
			this.#fail(mismatch);
			return;
		}
		this.#slashArmed = false;
		if (this.#needFull) this.#cursor = null;
		if (this.#reconcileRunning) this.#reconcileAgain = true;
		else await this.#runReconcile();
	}

	/** A state-producing builtin need not emit a todo tool frame (slash edit, eval or auto-clear). */
	async #refreshState(): Promise<void> {
		const state = await this.#fetchState();
		if (state !== null && !this.#disposed && !this.#ended && this.#live && await this.#followContinuation(state, false) && !this.#disposed && !this.#ended && this.#live) {
			const mismatch = this.#identityMismatch(state, false);
			if (mismatch !== null) this.#fail(mismatch);
		}
		if (this.#identityAcceptance !== null) await this.#identityAcceptance;
	}

	/** A `get_state` cut, with the queue the model already holds when a `queue_update` arrived after the read was sent. */
	#newestQueue(state: ChatLiteState, sentAtRevision: number): ChatLiteState {
		const current = this.#model.state;
		if (sentAtRevision === this.#queueRevision || current === null) return state;
		const { queuedMessages: _stale, ...rest } = state;
		return { ...rest, queuedMessageCount: current.queuedMessageCount, ...(current.queuedMessages === undefined ? {} : { queuedMessages: current.queuedMessages }) };
	}

	/**
	 * `get_state` reports a compaction that no pass of this session accounts for: its `auto_compaction_end` was
	 * already read (OMP sends it before the pass releases `isCompacting`, so the read that follows it can still say
	 * "compacting"), or the pass is a manual `/compact` typed in the composer, which has no start or end frame and
	 * ends silently when aborted. Nothing else announces the moment OMP closes it.
	 */
	#compactionOpen(): boolean {
		return this.#model.state?.isCompacting === true && this.#model.maintenance?.status !== "working";
	}

	/** Public idle covers background jobs/delivery that never emit another main-agent end, and a compaction that closes without a frame. */
	async #readState(): Promise<void> {
		if (!this.#live || !(this.#model.asyncPaused || this.#compactionOpen())) return;
		if (this.#stateReadbackPending) { this.#stateReadbackAgain = true; return; }
		this.#stateReadbackPending = true;
		this.#clearStateReadbackTimer();
		try {
			await this.#refreshState();
		} finally {
			this.#stateReadbackPending = false;
			const again = this.#stateReadbackAgain;
			this.#stateReadbackAgain = false;
			if (again && this.#live && (this.#model.asyncPaused || this.#compactionOpen())) void this.#readState();
			else this.#syncStateReadback();
		}
	}

	#syncStateReadback(): void {
		let activeChild = false;
		for (const agent of this.#model.agents.values()) {
			if (agent.status === "pending" || agent.status === "running") { activeChild = true; break; }
		}
		const wanted = this.#model.asyncPaused && !activeChild || this.#compactionOpen();
		if (!this.#live || this.#disposed || this.#ended || !wanted) {
			this.#clearStateReadbackTimer();
			return;
		}
		if (this.#stateReadbackPending || this.#stateReadbackTimer !== null) return;
		this.#stateReadbackTimer = this.#timers.setTimeout(() => {
			this.#stateReadbackTimer = null;
			void this.#readState();
		}, 1000);
	}

	#clearStateReadbackTimer(): void {
		if (this.#stateReadbackTimer === null) return;
		this.#timers.clearTimeout(this.#stateReadbackTimer);
		this.#stateReadbackTimer = null;
	}

	/** The identity backstop: a `/` prompt may have moved or replaced the session inside the process. */
	async #checkIdentity(): Promise<void> {
		const file = this.#boundFile;
		if (!this.#live) return;
		const state = await this.#fetchState();
		if (this.#disposed || this.#ended || !this.#live || state === null) return;
		// A new unsaved session still has authoritative todo state after a slash builtin.
		if (file === null) return;
		if (!(await this.#followContinuation(state, false)) || this.#disposed || this.#ended || !this.#live) return;
		const exists = await (this.#options.fileExists ?? defaultFileExists)(this.#boundFile ?? file);
		const mismatch = this.#identityMismatch(state, false);
		if (mismatch !== null || (this.#fileMaterialized && !exists)) this.#fail("identity-diverged");
	}

	#lostPromptCheck(): void {
		if (this.#ledger.length === 0 || !this.#model.settled) return;
		for (const entry of [...this.#ledger]) {
			if (!entry.unconfirmed) continue;
			const delivered = this.#model.entries.some(row => isSendRow(row, entry));
			this.#ledger.splice(this.#ledger.indexOf(entry), 1);
			if (!delivered) this.#emit({ type: "prompt-lost", requestId: entry.requestId });
		}
	}

	/**
	 * A prompt that OMP acknowledged and then failed on — an API key it could not resolve, a token refresh the network refused —
	 * writes no user message: the composer already cleared and the transcript has nothing to show. Once a pass has read the file, a
	 * failed prompt whose text is neither on the branch nor still queued is handed back with OMP's reason; one that did reach the
	 * conversation (a provider error mid-turn) already shows its message and the failed reply.
	 */
	#failedPromptCheck(): void {
		if (this.#failedPrompts.length === 0) return;
		const queued = this.#model.state?.queuedMessages;
		for (const { entry, error } of this.#failedPrompts.splice(0)) {
			const delivered = this.#model.entries.some(row => isSendRow(row, entry)) || queued?.steering.includes(entry.text) === true || queued?.followUp.includes(entry.text) === true;
			if (!delivered) this.#emit({ type: "prompt-failed", requestId: entry.requestId, text: entry.text, images: entry.images, error });
		}
	}

	/**
	 * Why a mutation cannot be sent now, or null. A navigation in flight, or one whose answer never came, fences every
	 * mutation (prompts, queue edits, settings, compaction) so nothing appends to the branch it is moving. So does a
	 * Stop that holds the anchor of the turn until it has decided; the Stop and the move it makes are `own` and pass.
	 */
	#controlRefusal(own = false): SendRefusal | null {
		return this.#mutationFence !== null || this.#navigation !== null || this.#navigationFence !== null || this.#contextRequest !== null || (this.#withdrawal !== null && !own) ? "busy" : this.#live && this.#identityVerified ? null : "not-live";
	}

	/**
	 * Why a model or thinking choice cannot go to OMP this instant: `wait` holds it until it can, `gone` refuses it
	 * (the session cannot come back by itself), null sends it. OMP itself accepts the change during a turn; it is
	 * held while the host must not write (rewind, shutdown fence, reconnect) or OMP is compacting.
	 */
	#choiceBlock(): "wait" | "gone" | null {
		if (this.#disposed || this.#ended) return "gone";
		const phase = this.#model.phase;
		if (phase === "starting" || phase === "attaching" || phase === "resyncing") return "wait";
		if (phase !== "live") return "gone";
		if (this.#controlRefusal() !== null) return "wait";
		return this.#model.state?.isCompacting === true || this.#model.maintenance?.status === "working" ? "wait" : null;
	}

	#hasHeld(): boolean {
		const held = this.#held;
		return held.model !== null || held.modelCycles > 0 || held.thinking !== null || held.thinkingCycles > 0;
	}

	/** Replace the held choices and show them to the page; `NO_HELD` clears the mark. */
	#setHeld(next: HeldChoices): void {
		this.#held = next;
		const pending: ChatPendingControl | null = this.#hasHeld()
			? {
				...(next.model === null ? {} : { model: next.model }),
				...(next.modelCycles > 0 ? { modelCycles: next.modelCycles } : {}),
				...(next.thinking === null ? {} : { thinking: next.thinking }),
				...(next.thinkingCycles > 0 ? { thinkingCycles: next.thinkingCycles } : {}),
			}
			: null;
		if (!samePendingControl(this.#model.pendingControl, pending)) this.#applyLocal({ type: "control_pending", pending });
	}

	/**
	 * Admit one model/thinking choice. While OMP cannot take it, the plan holds it and the answer is `pending`.
	 * Otherwise anything held earlier that must go first (and any flush still in flight) reaches OMP, the choices
	 * this one replaces are dropped, and it is sent.
	 */
	async #admitChoice<T>(plan: ChoicePlan<T>): Promise<T | PendingResult | { status: "refused"; reason: "not-live" }> {
		for (;;) {
			const block = this.#choiceBlock();
			if (block === "gone") return { status: "refused", reason: "not-live" };
			if (block === "wait") {
				this.#setHeld(plan.hold(this.#held));
				return { status: "pending" };
			}
			const running = this.#heldFlush;
			const held = this.#held;
			const mustFlush = plan.first === "all" ? this.#hasHeld() : plan.first === "model" && (held.model !== null || held.modelCycles > 0);
			if (running === null && !mustFlush) break;
			const flushed = await this.#flushHeld();
			if (flushed === "blocked" || flushed === "stalled") {
				this.#setHeld(plan.hold(this.#held));
				return { status: "pending" };
			}
		}
		if (plan.replace !== null) this.#setHeld(plan.replace(this.#held));
		try {
			return await plan.send();
		} finally {
			this.#syncHeld();
		}
	}

	/** Send held choices once OMP can take them; abandon them when the session can no longer. */
	#syncHeld(): void {
		this.#withdrawal?.wake?.();
		this.#syncDeferredClear();
		if (!this.#hasHeld()) return;
		const block = this.#choiceBlock();
		if (block === "gone") this.#setHeld(NO_HELD);
		else if (block === null && this.#heldFlush === null) void this.#flushHeld();
	}

	#flushHeld(): Promise<HeldFlush> {
		if (this.#heldFlush !== null) return this.#heldFlush;
		const run = this.#flushHeldLoop();
		this.#heldFlush = run;
		const settle = (result: HeldFlush): void => {
			if (this.#heldFlush === run) this.#heldFlush = null;
			// A choice made during the last command, or a block that lifted while it ran.
			if (result !== "stalled") this.#syncHeld();
		};
		void run.then(settle, () => settle("stalled"));
		return run;
	}

	/**
	 * Held choices in order: the model first (a model change re-applies the thinking level), each with its own
	 * outcome. A refusal that says "not now" keeps the choice held; OMP rejecting it, or an unanswered command,
	 * drops it with a notice (the footer then shows what OMP reports) and is never retried.
	 */
	async #flushHeldLoop(): Promise<HeldFlush> {
		let failed = false;
		for (;;) {
			if (!this.#hasHeld()) return failed ? "failed" : "done";
			if (this.#choiceBlock() !== null) return failed ? "failed" : "blocked";
			const held = this.#held;
			let kind: "model" | "thinking";
			let consume: (current: HeldChoices) => HeldChoices;
			let result: HeldStepResult;
			if (held.model !== null) {
				const model = held.model;
				kind = "model";
				consume = current => (current.model === model ? { ...current, model: null } : current);
				result = heldStepResult(await this.setModel(model.provider, model.id));
			} else if (held.modelCycles > 0) {
				kind = "model";
				consume = current => (current.modelCycles > 0 ? { ...current, modelCycles: current.modelCycles - 1 } : current);
				const outcome = await this.#cycleModelNow();
				result = outcome.status === "ok" ? (outcome.value === null ? "nothing" : "applied") : heldStepResult(outcome);
			} else if (held.thinking !== null) {
				const level = held.thinking;
				kind = "thinking";
				consume = current => (current.thinking === level ? { ...current, thinking: null } : current);
				result = heldStepResult(await this.setThinkingLevel(level));
			} else {
				kind = "thinking";
				consume = current => (current.thinkingCycles > 0 ? { ...current, thinkingCycles: current.thinkingCycles - 1 } : current);
				const outcome = await this.#cycleThinkingNow();
				result = outcome.status === "ok" ? (outcome.value === null ? "nothing" : "applied") : heldStepResult(outcome);
			}
			if (result === "blocked") return failed ? "failed" : "stalled";
			this.#setHeld(consume(this.#held));
			if (result === "applied") continue;
			if (result === "nothing") this.#heldNotice(kind === "model" ? "OMP has no other model to cycle to." : "The current model has no thinking levels to cycle through.");
			else {
				failed = true;
				const what = kind === "model" ? "model" : "thinking-level";
				this.#heldNotice(result === "rejected"
					? `OMP did not apply your ${what} change; the footer shows what OMP is using.`
					: `OMP did not confirm your ${what} change. It was not retried; the footer shows what OMP reports.`);
			}
		}
	}

	#heldNotice(message: string): void {
		if (this.#live) this.#applyLocal({ type: "command_feedback", message });
	}

	/** Before a message that could start or steer a turn: a held choice reaches OMP first, so it never runs on the old model. */
	async #applyHeldBeforeSend(): Promise<SendRefusal | null> {
		if (!this.#hasHeld() && this.#heldFlush === null) return null;
		if (this.#heldFlush === null && this.#choiceBlock() !== null) return "busy";
		const result = await this.#flushHeld();
		if (result === "failed") return "choice-failed";
		if (result !== "done") return "busy";
		return this.#controlRefusal();
	}

	#once(requestId: string, run: () => Promise<SendOutcome>): Promise<SendOutcome> {
		if (!REQUEST_ID_PATTERN.test(requestId)) return Promise.resolve({ status: "refused", reason: "bad-request-id" });
		const known = this.#requests.get(requestId);
		if (known !== undefined) return known;
		const promise = run();
		this.#requests.set(requestId, promise);
		if (this.#requests.size > MAX_REMEMBERED_REQUESTS) {
			const oldest = this.#requests.keys().next();
			if (oldest.done !== true) this.#requests.delete(oldest.value);
		}
		return promise;
	}

	#remember(entry: LedgerEntry): void {
		this.#ledger.push(entry);
		if (this.#ledger.length > MAX_LEDGER) this.#ledger.shift();
	}

	async #sendUser(requestId: string, command: RpcCommand): Promise<SendOutcome> {
		// The interval before OMP acknowledges the input (it awaits its input hooks first) is not visible in the model: an explicit `/context` request must not start inside it.
		this.#userInputInFlight += 1;
		try {
			const response = await this.#send(`${VSC_ID_PREFIX}${requestId}`, command);
			if (response.success) {
				const data = response.data;
				const invoked = isRecord(data) && typeof data.agentInvoked === "boolean" ? data.agentInvoked : null;
				return { status: "accepted", agentInvoked: invoked };
			}
			return { status: "refused", reason: "rejected", ...(typeof response.code === "string" ? { code: response.code } : {}) };
		} catch (error) {
			const outcome = this.#failureOutcome(error, requestId, false);
			if (outcome.status !== "unconfirmed") return outcome;
			const confirmed = await this.#confirmFromFile(requestId);
			if (confirmed !== null) return confirmed;
			// Marked only now: while the file was read, a lost-prompt check must not take the entry for a lost one.
			const entry = this.#ledger.find(item => item.requestId === requestId);
			if (entry !== undefined) entry.unconfirmed = true;
			return outcome;
		} finally {
			this.#userInputInFlight -= 1;
		}
	}

	async #sendInternal(
		command: RpcCommand,
		timeoutMs?: number,
		id?: string,
		patient = false,
	): Promise<
		| { status: "accepted"; response: RpcResponseFrame }
		| { status: "refused"; reason: SendRefusal; code?: string }
		| { status: "unconfirmed" }
	> {
		try {
			const response = await this.#send(id ?? `${INTERNAL_ID_PREFIX}${++this.#internalSeq}`, command, timeoutMs, patient);
			if (response.success) return { status: "accepted", response };
			return { status: "refused", reason: "rejected", ...(typeof response.code === "string" ? { code: response.code } : {}) };
		} catch (error) {
			return this.#failureOutcome(error, null);
		}
	}

	/** One `/btw` command for the side-question channel: the response itself (its error wording picks the refusal), or why there is none. */
	async #sendBtw(command: Parameters<BtwChannelDeps["send"]>[0]): Promise<BtwReply> {
		try {
			const response = await this.#send(`${INTERNAL_ID_PREFIX}${++this.#internalSeq}`, command);
			return { status: "response", success: response.success, ...(response.data === undefined ? {} : { data: response.data }), ...(response.error === undefined ? {} : { error: response.error }) };
		} catch (error) {
			if (!(error instanceof CommandFailure)) return { status: "failed" };
			if (error.reason === "unconfirmed" || error.reason === "timeout") return { status: "unconfirmed" };
			return error.reason === "closed" || error.writeCode === "input-not-owner" ? { status: "not-live" } : { status: "failed" };
		}
	}

	#failureOutcome(error: unknown, requestId: string | null, mark = true): { status: "refused"; reason: SendRefusal } | { status: "unconfirmed" } {
		if (!(error instanceof CommandFailure)) return { status: "refused", reason: "write-failed" };
		if (error.reason === "unconfirmed" || error.reason === "timeout") {
			const entry = requestId === null ? undefined : this.#ledger.find(item => item.requestId === requestId);
			if (entry !== undefined && mark) entry.unconfirmed = true;
			return { status: "unconfirmed" };
		}
		if (error.writeCode === "input-not-owner") return { status: "refused", reason: "not-owner" };
		return { status: "refused", reason: error.reason === "closed" ? "not-live" : "write-failed" };
	}

	/**
	 * Write one command and wait for the response carrying the same id. While a dialog is open the child is waiting for
	 * the user, not lost: a command that asks through a dialog (`/review` opens a picker inside its `prompt`, and OMP
	 * acknowledges the prompt only when the command returns) answers late, and a deadline that ran on would report
	 * a delivered message as unconfirmed. The deadline therefore does not run while a dialog is open and starts over
	 * when a dialog opens or settles ({@link #restartCommandDeadlines}). `get_state` is exempt: OMP answers it while a
	 * command waits (the RPC mode runs `prompt` as a background task), so an unanswered probe, the watchdog's included,
	 * is evidence of a lost child and never of a user who is still reading a list.
	 */
	#send(id: string, command: RpcCommand, timeoutMs?: number, patient = false): Promise<RpcResponseFrame> {
		return new Promise<RpcResponseFrame>((resolve, reject) => {
			const limit = timeoutMs ?? this.#options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
			const exempt = command.type === "get_state";
			const issuedAt = this.#timers.now();
			const entry: PendingCommand = { resolve, reject, timer: null, restart: () => { entry.sentAt = this.#timers.now(); if (!exempt) arm(); }, command, queueRevision: this.#queueRevision, sentAt: issuedAt, slow: timeoutMs !== undefined || isSlowCommand(command) };
			const arm = (delay: number = limit): void => {
				if (entry.timer !== null) this.#timers.clearTimeout(entry.timer);
				entry.timer = this.#timers.setTimeout(() => {
					if (this.#model.uiRequest !== null && !exempt) {
						arm();
						return;
					}
					if (patient) {
						// A `patient` read (an attach's) outlasts the deadline while lines keep arriving: OMP queues its answer behind the
						// output it is still producing. The deadline then runs from the newest line, and ends at the cap whatever arrives.
						const now = this.#timers.now();
						const quiet = now - this.#lastActivityAt;
						const left = (this.#options.starvedReadMs ?? DEFAULT_STARVED_READ_MS) - (now - issuedAt);
						if (quiet < limit && left > 0) {
							arm(Math.min(limit - quiet, left));
							return;
						}
					}
					this.#pendingCommands.delete(id);
					reject(new CommandFailure("timeout"));
				}, delay);
			};
			arm();
			this.#pendingCommands.set(id, entry);
			this.#channel.writeLine(encodeCommand(id, command)).catch((error: unknown) => {
				if (this.#pendingCommands.get(id) === undefined) return;
				this.#pendingCommands.delete(id);
				this.#timers.clearTimeout(entry.timer);
				const code = writeErrorCode(error);
				this.#onWriteFailure(code);
				reject(new CommandFailure("write", code));
			});
		});
	}

	/** A dialog opened or settled: every command still waiting for its answer gets its whole deadline again. */
	#restartCommandDeadlines(): void {
		for (const pending of this.#pendingCommands.values()) pending.restart();
	}

	#onWriteFailure(code: RpcWriteErrorCode): void {
		if (code === "child-exited") this.#stopped("child-exited");
	}

	#failAllCommands(reason: CommandFailure["reason"]): void {
		for (const [id, pending] of [...this.#pendingCommands]) {
			this.#pendingCommands.delete(id);
			this.#timers.clearTimeout(pending.timer);
			pending.reject(new CommandFailure(reason));
		}
	}

	#awaitReady(timeoutMs: number): Promise<boolean> {
		if (this.#readySeen) return Promise.resolve(true);
		return new Promise<boolean>(resolve => {
			const timer = this.#timers.setTimeout(() => {
				const at = this.#readyWaiters.indexOf(waiter);
				if (at >= 0) this.#readyWaiters.splice(at, 1);
				resolve(false);
			}, timeoutMs);
			const waiter = (ok: boolean): void => {
				this.#timers.clearTimeout(timer);
				resolve(ok);
			};
			this.#readyWaiters.push(waiter);
		});
	}

	#setPhase(phase: ChatPhase, code: ChatCode | null): void {
		const next = setChatPhase(this.#model, phase, code, phase === "failed" || phase === "stopped" ? this.#model.readOnlyReason : null);
		if (next === this.#model) return;
		this.#model = next;
		this.#emitState();
		this.#syncStateReadback();
		this.#syncHeld();
	}

	#fail(code: RpcErrorCode): void {
		if (this.#disposed) return;
		if (code === "identity-diverged" || code === "identity-mismatch") this.#hostCalls?.diverged();
		else this.#hostCalls?.closeGate("the session failed");
		this.#failAllCommands("closed");
		this.#endDeferredClear({ status: "refused", reason: "not-live" });
		// A failed connection says nothing about the turn it carried: keeping `working` would show a
		// frozen spinner. The next successful attach reads the real state back.
		this.#model = {
			...setChatPhase(this.#model, "failed", code, code),
			working: false,
			asyncPaused: false,
			activeTools: new Map(),
		};
		this.#clearStateReadbackTimer();
		this.#disarmWatchdog();
		this.#publish();
		this.#scheduleAutoRecovery(code);
	}

	#stopped(code: RpcErrorCode | null, reason?: ChatExitReason): void {
		if (this.#disposed) return;
		if (this.#ended) {
			// A failed in-flight write may learn of exit before the final broker status.
			const exitReason = reason === undefined ? null : parseChatExitReason(reason);
			if (this.#model.code === "child-exited" && this.#model.exitReason === undefined && exitReason !== null) {
				this.#model = { ...this.#model, exitReason };
				this.#publish();
			}
			return;
		}
		// A partial reply the child was still streaming is shown as far as it got.
		this.#flushUpdates();
		this.#ended = true;
		this.#hostCalls?.childExited();
		this.#clearReconcileTimer();
		this.#clearStateReadbackTimer();
		this.#disarmWatchdog();
		this.#clearAutoRecovery();
		this.#failAllCommands("closed");
		for (const waiter of this.#readyWaiters.splice(0)) waiter(false);
		this.#endDeferredClear({ status: "refused", reason: "not-live" });
		this.#model = setChatPhase(this.#model, "stopped", code, "stopped");
		const exitReason = reason === undefined ? null : parseChatExitReason(reason);
		if (exitReason !== null) this.#model = { ...this.#model, exitReason };
		this.#publish();
	}

	/** Publish an authoritative snapshot (epoch + 1): live transition, failure, stop, rewrite. */
	#publish(baseline = false): void {
		// The whole transcript is serialized for every page here: the one step whose size grows with the conversation, not with a frame.
		meterWork("chat publish", () => {
			this.#todoHud.sync();
			this.#epochCounter += 1;
			this.#model = { ...this.#model, epoch: this.epoch };
			this.#emitState();
			this.#emit({ type: "snapshot", payload: snapshotOf(this.#model, this.epoch), baseline });
			this.#emitModel();
			this.#syncHeld();
		});
	}

	/** The disk-paint snapshot: history visible while the child is still starting. */
	#emitSnapshot(): void {
		meterWork("chat publish", () => {
			this.#epochCounter += 1;
			this.#model = { ...this.#model, epoch: this.epoch };
			this.#emit({ type: "snapshot", payload: snapshotOf(this.#model, this.epoch), baseline: false });
		});
	}

	#emitState(): void {
		this.#emit({ type: "state", payload: this.#statePayload() });
	}

	#statePayload(): ChatStatePayload {
		return {
			epoch: this.epoch,
			phase: this.#model.phase,
			code: this.#model.code,
			sessionId: this.#boundId,
			cwd: this.#model.header?.cwd ?? this.#options.cwd,
			title: this.#model.header?.title ?? null,
			readOnlyReason: this.#model.readOnlyReason,
			...(this.#model.exitReason === undefined ? {} : { exitReason: this.#model.exitReason }),
		};
	}

	#emitModel(): void {
		if (this.#live) this.#emit({ type: "model", model: this.#model });
	}

	#emit(output: RpcSessionOutput): void {
		// Handing the output to the chat runtime also posts it to every page: that is where a large frame's serialization lands.
		meterWork("chat output delivery", () => this.#deliver(output));
	}

	#deliver(output: RpcSessionOutput): void {
		for (const listener of [...this.#listeners]) {
			try {
				listener(output);
			} catch {
				// A consumer failure must not break the session's own state machine.
			}
		}
	}

	/**
	 * A live connection can stop delivering without ever closing (a stalled broker link, a child
	 * that stopped answering, a stream that lost frames). The watchdog looks at its silence on a
	 * timer, asks the child for its state when the silence is long, and replaces a connection that
	 * does not answer instead of waiting on it: the page must never stay on a frozen "working".
	 */
	#armWatchdog(): void {
		this.#armStall();
		if (this.#watchdogTimer !== null || this.#disposed || this.#ended) return;
		this.#watchdogTimer = this.#timers.setTimeout(() => {
			this.#watchdogTimer = null;
			void this.#watchdogTick();
		}, this.#options.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS);
	}

	#disarmWatchdog(): void {
		this.#disarmStall();
		if (this.#watchdogTimer === null) return;
		this.#timers.clearTimeout(this.#watchdogTimer);
		this.#watchdogTimer = null;
	}

	async #watchdogTick(): Promise<void> {
		// A session that is not live is re-armed by the publication that makes it live again.
		if (!this.#live || this.#disposed || this.#ended) return;
		const busy = this.#model.working || this.#model.asyncPaused;
		const limit = busy
			? (this.#options.workingSilenceMs ?? DEFAULT_WORKING_SILENCE_MS)
			: (this.#options.idleSilenceMs ?? DEFAULT_IDLE_SILENCE_MS);
		if (this.#watchdogRunning || this.#timers.now() - this.#lastActivityAt < limit) {
			this.#armWatchdog();
			return;
		}
		this.#watchdogRunning = true;
		try {
			this.#watchdogProbes += 1;
			const epoch = this.#epochCounter;
			const answerRevision = this.#stateAnswerRevision;
			const outcome = await this.#sendInternal({ type: "get_state" }, this.#options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
			if (this.#disposed || this.#ended || !this.#live || epoch !== this.#epochCounter) return;
			if (outcome.status === "unconfirmed") {
				if (answerRevision === this.#stateAnswerRevision) this.#nativeStateUnanswered = true;
				this.#recover("probe-timeout");
				return;
			}
			// Any answer, even a refusal, proves the child and the link are alive. The answer to
			// `get_state` was already folded at dispatch; a turn it no longer reports as running
			// was a stale "working" the stream never closed, so the entries it produced are read.
			this.#lastActivityAt = this.#timers.now();
			if (outcome.status === "accepted" && busy && !this.#model.working && !this.#model.asyncPaused) {
				this.#recoveries += 1;
				this.#emit({ type: "recovery", reason: "stale-working" });
				this.#requestReconcile();
			}
		} finally {
			this.#watchdogRunning = false;
			if (this.#live) this.#armWatchdog();
		}
	}

	/** Drop the connection and attach to the same process again; the process and the transcript are untouched. */
	#recover(reason: RpcRecoveryReason): void {
		this.#recoveries += 1;
		this.#emit({ type: "recovery", reason });
		this.#disarmWatchdog();
		this.#clearAutoRecovery();
		this.#channel.disconnect();
		void this.#reattach();
	}

	/**
	 * Re-run the attach sequence over a fresh connection after the link to the process was lost.
	 *
	 * Refused when the session ended, was disposed, never started, or failed for a reason a retry
	 * cannot fix (a different identity, an exited process). A reconnect already in flight is joined.
	 * Identity is proved again by the attach sequence, so a reconnect can never drive another session.
	 */
	reconnect(): "started" | "refused" {
		if (this.#disposed || this.#ended || this.#startPromise === null) return "refused";
		if (this.#reattaching || this.#establishing) return "started";
		const phase = this.#model.phase;
		if (phase === "failed" ? !isRecoverableRpcFailure(this.#model.code) : phase !== "live") return "refused";
		this.#recover("manual-reconnect");
		return "started";
	}

	/** A recoverable failure is retried on its own with a growing delay; the page's Reconnect is the immediate form. */
	#scheduleAutoRecovery(code: RpcErrorCode): void {
		this.#clearAutoRecovery();
		if (!isRecoverableRpcFailure(code) || this.#disposed || this.#ended) return;
		const delays = this.#options.autoRecoveryDelaysMs ?? DEFAULT_AUTO_RECOVERY_DELAYS_MS;
		const delay = delays[this.#autoRecoveryAttempt];
		if (delay === undefined) return;
		this.#autoRecoveryAttempt += 1;
		this.#autoRecoveryTimer = this.#timers.setTimeout(() => {
			this.#autoRecoveryTimer = null;
			if (this.#disposed || this.#ended || this.#model.phase !== "failed" || !isRecoverableRpcFailure(this.#model.code)) return;
			this.#recover("auto-retry");
		}, delay);
	}

	#clearAutoRecovery(): void {
		if (this.#autoRecoveryTimer === null) return;
		this.#timers.clearTimeout(this.#autoRecoveryTimer);
		this.#autoRecoveryTimer = null;
	}

	/** A frame threw while being folded: count it and schedule (at most once per gap) an authoritative rebuild. */
	#frameFailed(): void {
		this.#frameFailures += 1;
		const now = this.#timers.now();
		if (now - this.#lastFrameResyncAt < FRAME_FAILURE_RESYNC_GAP_MS) return;
		this.#lastFrameResyncAt = now;
		this.#emit({ type: "recovery", reason: "frame-failure" });
		this.#scheduleResync();
	}

	/** A parse or chunk-contract violation: rebuild state from `get_state` and the delta (never fatal). */
	#scheduleResync(): void {
		if (!this.#live || this.#resyncScheduled || this.#resyncRunning) return;
		this.#resyncScheduled = true;
		queueMicrotask(() => {
			this.#resyncScheduled = false;
			if (!this.#live || this.#resyncRunning) return;
			void this.#resync(false).catch(() => this.#fail("state-failed"));
		});
	}

	/** The broker link dropped while the child may still run: reattach with the last seq, with backoff. */
	async #reattach(): Promise<void> {
		if (this.#reattaching || this.#ended || this.#disposed) return;
		this.#reattaching = true;
		const startedAt = this.#timers.now();
		const fromSeq = this.#lastSeq;
		this.#options.log?.info(`reattach started: last seq ${fromSeq}${this.#lossyAttach ? " (the broker connection ended on its own)" : ""}`);
		this.#failAllCommands("unconfirmed");
		this.#clearReconcileTimer();
		const delays = this.#options.reattachDelaysMs ?? DEFAULT_REATTACH_DELAYS_MS;
		const budgetMs = this.#options.reattachBudgetMs ?? DEFAULT_REATTACH_BUDGET_MS;
		try {
			for (let attempt = 0; attempt <= delays.length; attempt += 1) {
				if (this.#ended || this.#disposed) return;
				this.#establishing = true;
				const attemptStartedAt = this.#timers.now();
				try {
					await this.#establish("reattach");
					this.#options.log?.info(`reattach finished in ${this.#timers.now() - startedAt} ms after ${attempt + 1} attempt${attempt === 0 ? "" : "s"}: last seq ${fromSeq} to ${this.#lastSeq}, ${this.#linesSinceAttach} lines received, phase ${this.#model.phase}`);
					return;
				} catch (error) {
					const code: RpcErrorCode = error instanceof SessionFailure ? error.code : "attach-failed";
					const cause = error instanceof SessionFailure ? error.detail : error instanceof Error ? error.message : undefined;
					const spent = this.#timers.now() - startedAt;
					const attempts = `${attempt + 1} attempt${attempt === 0 ? "" : "s"}`;
					if (!(error instanceof SessionFailure) || code !== "attach-failed" || attempt === delays.length || spent >= budgetMs) {
						this.#options.log?.warn(`reattach failed after ${spent} ms and ${attempts}: ${code}${cause === undefined ? "" : ` (${cause})`}`);
						this.#fail(code);
						return;
					}
					this.#options.log?.info(`reattach attempt ${attempt + 1} failed after ${this.#timers.now() - attemptStartedAt} ms${cause === undefined ? "" : ` (${cause})`}; trying again in ${delays[attempt]} ms`);
				} finally {
					this.#establishing = false;
				}
				await new Promise<void>(resolve => {
					this.#timers.setTimeout(resolve, delays[attempt]!);
				});
			}
		} finally {
			this.#reattaching = false;
			if (this.#dropDuringEstablish && !this.#ended && !this.#disposed) {
				this.#dropDuringEstablish = false;
				void this.#reattach();
			}
		}
	}

	/** The broker connection ended: say why (the connection's own words), and read the traffic it carried. */
	#noteBrokerClose(detail: string | undefined, ours: boolean): void {
		if (!ours) this.#lossyAttach = true;
		this.#options.log?.info(`the broker connection closed${detail === undefined ? "" : `: ${detail}`}${ours ? " (this window replaced it)" : ""}; last seq ${this.#lastSeq}, ${this.#linesSinceAttach} lines since the attach; ${this.#describeTraffic(this.#channel.traffic() ?? null)}`);
	}

	/** One line of what the connection's read side has done: the measurement that tells a slow consumer from a stalled stream. */
	#describeTraffic(traffic: RpcChannelTraffic | null): string {
		if (traffic === null) return "no traffic reading";
		const mark = this.#trafficMark;
		let window = "";
		if (mark !== null) {
			const seconds = Math.max(0.001, (this.#timers.now() - mark.at) / 1000);
			window = `; last ${seconds.toFixed(1)} s: ${traffic.frames - mark.traffic.frames} frames, ${Math.round((traffic.socketBytesRead - mark.traffic.socketBytesRead) / seconds / 1024)} KiB/s from the broker, ${(traffic.busyMs - mark.traffic.busyMs).toFixed(0)} ms busy`;
		}
		return `read ${traffic.frames} frames in ${traffic.chunks} reads (${traffic.socketBytesRead} bytes from the socket, ${traffic.chars} chars decoded, ${traffic.readableBytes} unread), busy ${traffic.busyMs.toFixed(0)} ms, slowest read ${traffic.maxChunkMs.toFixed(0)} ms and frame ${traffic.maxFrameMs.toFixed(0)} ms, last frame ${traffic.lastFrameAt === null ? "never" : `${Math.max(0, Math.round(Date.now() - traffic.lastFrameAt))} ms ago`}, ${traffic.pendingBytes} bytes unsent${window}`;
	}

	// --- The link-stall monitor -------------------------------------------------------------------------------------
	// The watchdog above notices a connection that is silent for tens of seconds. The monitor notices, within seconds, that
	// the link has stopped delivering while the child is alive: it writes what it sees to the log, asks the broker itself for one
	// status round trip and tells the page when the broker does not answer. It never replaces a connection (the watchdog does)
	// and nothing here changes a command's own deadline.

	#armStall(): void {
		if (this.#stallTimer !== null || this.#disposed || this.#ended) return;
		this.#stallTimer = this.#timers.setTimeout(() => {
			this.#stallTimer = null;
			this.#stallTick();
		}, this.#options.stallCheckIntervalMs ?? DEFAULT_STALL_CHECK_MS);
	}

	/** Stop the monitor and everything it started; a stall in progress ends without a word (the attach that follows says it all). */
	#disarmStall(): void {
		if (this.#stallTimer !== null) {
			this.#timers.clearTimeout(this.#stallTimer);
			this.#stallTimer = null;
		}
		this.#stopFileFollow();
		this.#stall = null;
		this.#starvedReported = null;
		this.#linkProbe = null;
		this.#quietReportedAt = null;
		this.#trafficMark = null;
		if (this.#model.linkStalled) this.#model = { ...this.#model, linkStalled: false };
	}

	#stallTick(): void {
		if (!this.#live || this.#disposed || this.#ended) return;
		this.#armStall();
		const now = this.#timers.now();
		const limit = this.#options.stallAfterMs ?? DEFAULT_STALL_AFTER_MS;
		const silence = now - this.#lastActivityAt;
		const waited = this.#oldestUnanswered(now);
		const starved = waited !== null && waited.ms >= limit;
		const quiet = (this.#model.working || this.#model.asyncPaused) && this.#model.uiRequest === null && silence >= limit;
		const markDue = this.#trafficMark === null || now - this.#trafficMark.at >= TRAFFIC_DEBUG_MS;
		// A reading allocates; an idle healthy tick takes none.
		const traffic = starved || quiet || markDue ? (this.#channel.traffic() ?? null) : null;
		if (waited !== null && starved && silence < limit && waited.command !== this.#starvedReported) {
			// Frames are arriving, so the connection is not stalled; the answer is behind them (a long answer queued ahead of it).
			this.#starvedReported = waited.command;
			this.#options.log?.info(`the answer to ${waited.command.command.type} has not come for ${Math.round(waited.ms)} ms, but frames are still arriving (last seq ${this.#lastSeq}); ${this.#describeTraffic(traffic)}`);
		}
		if (silence >= limit && starved) {
			if (this.#stall === null) {
				this.#stall = { at: now, lastFrameAt: this.#lastActivityAt };
				// The answer to this command is not behind frames: the one "frames are still arriving" line is for a different case.
				this.#starvedReported = waited.command;
				this.#options.log?.info(`the link has delivered nothing for ${Math.round(silence)} ms while ${waited.command.command.type} waits for its answer (${Math.round(waited.ms)} ms); last seq ${this.#lastSeq}; ${this.#describeTraffic(traffic)}`);
			}
			this.#startLinkProbe(now);
			this.#setLinkStalled(this.#linkStalledWanted(now));
		} else if (quiet && this.#quietReportedAt !== this.#lastActivityAt) {
			// OMP works and says nothing (a long tool, a background wait): one line per silence, no probe and no notice.
			this.#quietReportedAt = this.#lastActivityAt;
			this.#options.log?.info(`OMP is working but has sent nothing for ${Math.round(silence)} ms; last seq ${this.#lastSeq}; ${this.#describeTraffic(traffic)}`);
		}
		if (markDue && traffic !== null) {
			if (this.#trafficMark !== null && traffic.frames > this.#trafficMark.traffic.frames) this.#options.log?.debug(`traffic: ${this.#describeTraffic(traffic)}`);
			this.#trafficMark = { at: now, traffic };
		}
	}

	/** The frames came back: the stall is over. */
	#endStall(): void {
		const stall = this.#stall;
		if (stall === null) return;
		this.#stall = null;
		this.#linkProbe = null;
		const now = this.#timers.now();
		this.#options.log?.info(`frames resumed after ${Math.round(now - stall.lastFrameAt)} ms without one (seq ${this.#lastSeq}); ${this.#describeTraffic(this.#channel.traffic() ?? null)}`);
		this.#setLinkStalled(false);
		this.#stopFileFollow();
	}

	/** The oldest command (not one that may legitimately wait, and not while a dialog holds OMP) that has no answer yet. */
	#oldestUnanswered(now: number): { command: PendingCommand; ms: number } | null {
		if (this.#model.uiRequest !== null) return null;
		let oldest: { command: PendingCommand; ms: number } | null = null;
		for (const command of this.#pendingCommands.values()) {
			if (command.slow) continue;
			const ms = now - command.sentAt;
			if (oldest === null || ms > oldest.ms) oldest = { command, ms };
		}
		return oldest;
	}

	/**
	 * One round trip to the broker itself, once per stall (never OMP: the broker answers it from its own state). An answer
	 * means the broker and the link carry traffic, so the stall is OMP holding a command; no answer means the broker or the
	 * link is the stall. The page is told only on no answer, or while the answer is still outstanding after a short grace.
	 * Nothing here replaces the connection: that stays with the watchdog.
	 */
	#startLinkProbe(now: number): void {
		if (this.#linkProbe !== null) return;
		const mine: { startedAt: number; state: "pending" | "ok" | "failed" } = { startedAt: now, state: "pending" };
		this.#linkProbe = mine;
		const attach = this.#hostAttach;
		const timeoutMs = this.#options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
		void this.#channel.probeLink(timeoutMs).then(ms => {
			if (this.#disposed || this.#ended || attach !== this.#hostAttach || this.#linkProbe !== mine) return;
			mine.state = ms === null ? "failed" : "ok";
			const traffic = this.#describeTraffic(this.#channel.traffic() ?? null);
			if (ms === null) this.#options.log?.warn(`the broker did not answer a status request within ${timeoutMs} ms: the broker or the link is stalled (last seq ${this.#lastSeq}); ${traffic}`);
			else this.#options.log?.info(`the broker answered a status request in ${Math.round(ms)} ms: the link carries traffic, so the stall is OMP holding the command (last seq ${this.#lastSeq})`);
			this.#setLinkStalled(this.#linkStalledWanted(this.#timers.now()));
		});
	}

	/** Whether the page is told the link is stalled: the broker did not answer, or has not within the grace. */
	#linkStalledWanted(now: number): boolean {
		const probe = this.#linkProbe;
		if (probe === null || probe.state === "failed") return true;
		return probe.state === "pending" && now - probe.startedAt >= LINK_PROBE_GRACE_MS;
	}

	#setLinkStalled(stalled: boolean): void {
		if (this.#model.linkStalled === stalled) return;
		if (this.#live && !this.#disposed) this.#applyLocal({ type: "link_stalled", stalled });
		else this.#model = { ...this.#model, linkStalled: stalled };
	}

	// --- A prompt whose answer never came, looked up in the session file --------------------------------------------

	/**
	 * A `prompt` whose response did not arrive in time is looked for in the session file, by its text
	 * and the time of the send. OMP writes a user message before it answers, so a message on disk was delivered whatever
	 * the link did to its response: the send is reported accepted, the transcript is read from the file, and while the link
	 * stays stalled the file is read again every {@link FILE_FOLLOW_MS}, so the reply shows without the stream. Not on
	 * disk (yet): `null`, and the send stays unconfirmed as before.
	 */
	async #confirmFromFile(requestId: string): Promise<SendOutcome | null> {
		const entry = this.#ledger.find(item => item.requestId === requestId);
		const reader = this.#reader;
		if (entry === undefined || reader === null || this.#disposed || this.#ended) return null;
		let history: HistorySnapshot;
		try {
			await reader.refresh();
			history = await reader.snapshot(this.#tailRows);
		} catch {
			this.#historyFallbacks += 1;
			return null;
		}
		// A lost-prompt check may have taken the entry while the file was read: it then stays reported lost.
		if (this.#disposed || this.#ended || !this.#ledger.includes(entry)) return null;
		const row = history.entries.find(candidate => {
			return isSendRow(candidate, entry);
		});
		if (row === undefined) return null;
		entry.unconfirmed = false;
		this.#options.log?.info(`the answer to prompt ${requestId} did not come, but the session file holds the message (entry ${row.id}): treated as delivered, transcript read from the file`);
		// Applied only while the stream is stalled and this window is live: during a reattach the delta read that follows brings the row, and an older read must not move the cursor back.
		if (this.#live && this.#stall !== null && !history.legacyIds) {
			this.#applyDiskHistory(history);
			this.#startFileFollow();
		}
		return { status: "accepted", agentInvoked: null };
	}

	/** While the link is stalled, re-read the session file so the reply shows. */
	#startFileFollow(): void {
		if (this.#fileFollowTimer !== null || this.#disposed || this.#ended) return;
		this.#fileFollowTimer = this.#timers.setTimeout(() => {
			this.#fileFollowTimer = null;
			void this.#followFile();
		}, FILE_FOLLOW_MS);
	}

	#stopFileFollow(): void {
		if (this.#fileFollowTimer === null) return;
		this.#timers.clearTimeout(this.#fileFollowTimer);
		this.#fileFollowTimer = null;
	}

	async #followFile(): Promise<void> {
		const reader = this.#reader;
		if (reader === null || this.#readerLegacyIds || this.#stall === null || !this.#live || this.#disposed || this.#ended) return;
		try {
			await reader.refresh();
			const history = await reader.snapshot(this.#tailRows);
			if (!this.#disposed && !this.#ended && this.#live && this.#stall !== null && (history.lastId !== this.#cursor || history.leafId !== this.#model.leafId)) this.#applyDiskHistory(history);
		} catch {
			this.#historyFallbacks += 1;
		}
		if (this.#stall !== null) this.#startFileFollow();
	}
}

/** Whether `name` is a denied slash builtin (see {@link DENIED_SLASH_COMMANDS}); lets the composer pre-check like the host. */
export function isDeniedSlashCommand(name: string): boolean {
	return Object.hasOwn(DENIED_SLASH_COMMANDS, name.toLowerCase());
}

/**
 * The view-only snapshot of a stopped session: history from the file, phase `view-only`, composer disabled. It never
 * claims and never starts a process. Returns the reader too so `load-older` can be served from it.
 */
export async function readViewOnlySnapshot(
	file: string,
	epoch: ChatEpoch,
	reason: string | null = "stopped",
	tailRows: number = DEFAULT_TAIL_ROWS,
): Promise<{ snapshot: ChatSnapshotPayload; reader: HistoryReader }> {
	const reader = await HistoryReader.open(file);
	const history = await reader.snapshot(tailRows);
	return { snapshot: chatSnapshotFromHistory(history, epoch, "view-only", null, reason), reader };
}
