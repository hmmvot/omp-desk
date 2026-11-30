/**
 * Scenario: OMP's `ask` tool in a Chat, against a real `omp` (docs/designs/2026-11-27-chat-ask-html-form.md). OMP 19.1 and later send the
 * tool as one `form` request carrying an HTML string; Desk 0.5.0 ignored it, so no form appeared and OMP waited for an answer for ever.
 * The mock model calls `ask` with a fixed form when the user's text holds `[ask]` (mock-openai-server.ts). The first turn fills the form
 * in the Chat composer's card and submits it: OMP must accept Desk's `data` reply, and the next request the mock sees carries OMP's tool
 * result, `User answers:` and the JSON of exactly those answers. The second turn presses Cancel: OMP ends the turn and the Chat is usable again.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { FrameLocator } from "@playwright/test";
import { ASK_FORM_PNG_BASE64, type RecordedRequest } from "../fixtures/mock-openai-server.ts";
import type { RunState } from "../support/state.ts";
import { expect, test } from "../support/fixtures.ts";

/** The installed OMP's version, from `omp --version` (`omp/19.2.1`), run as the window runs it: in the run's own agent directory and home folder (ADR-0064: the suite never reads or writes the user's OMP state). */
function installedOmpVersion(state: RunState): number[] {
	const text = execFileSync("omp", ["--version"], { encoding: "utf8", windowsHide: true, env: { ...process.env, PI_CODING_AGENT_DIR: state.agentDir, USERPROFILE: state.homeDir, HOME: state.homeDir } });
	const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
	return match === null ? [0, 0, 0] : match.slice(1).map(Number);
}

/** Whether a session journal under `dir` holds OMP's error result of a cancelled ask (the message the model would read). */
function journalHasCancelledAsk(dir: string): boolean {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory() ? journalHasCancelledAsk(path) : entry.name.endsWith(".jsonl") && readFileSync(path, "utf8").includes('"text":"Ask tool was cancelled by the user"')) return true;
	}
	return false;
}

/** Whether OMP has the HTML `ask` form: 19.1.0 and later. */
function hasAskForm(state: RunState): boolean {
	const [major, minor] = installedOmpVersion(state);
	return major > 19 || (major === 19 && minor >= 1);
}

async function requests(mockUrl: string): Promise<RecordedRequest[]> {
	return await (await fetch(`${mockUrl}/__requests`)).json();
}

/** The JSON after `User answers:` in the text of OMP's tool result. */
function answersOf(toolResultText: string): unknown {
	const [head, ...rest] = toolResultText.split("\n");
	expect(head, "OMP's result of a submitted form").toBe("User answers:");
	return JSON.parse(rest.join("\n"));
}

/** The open form of the Chat composer. */
const form = (chat: FrameLocator) => chat.locator(".omp-ask .omp-form");

test("the model's ask form is answered in the composer, OMP takes the data, and Cancel ends the turn without a hang", async ({ desk, state }) => {
	test.skip(!hasAskForm(state), "the installed OMP is older than 19.1: its ask tool sends no HTML form");
	test.setTimeout(360_000);
	const page = await desk.window("alpha-desk");
	await desk.ready(page);
	const chat = await desk.newChatSession(page, "alpha-desk");
	const before = (await requests(state.mockUrl)).length;

	await test.step("a form with a radio group, a checkbox group, a text box and a picture appears as the card of the composer", async () => {
		await desk.send(chat, "Please ask me about the service [ask]");
		const card = form(chat);
		await expect(card, "no form card appeared for OMP's ask").toBeVisible({ timeout: 120_000 });
		await expect(card.getByText("Set up the new service.")).toBeVisible();
		await expect(card.getByRole("group", { name: "Which database?" }).getByRole("radio")).toHaveText([/Postgres/, /MySQL/, /Other/]);
		await expect(card.getByRole("group", { name: "Which features?" }).getByRole("checkbox")).toHaveText([/Auth/, /Cache/, /Logs/, /Other/]);
		await expect(card.getByRole("textbox", { name: "Project name", exact: true })).toBeVisible();
		const picture = card.locator("img[alt='Status picture']");
		await expect(picture, "the form's picture is an <img>").toBeVisible();
		await expect(picture).toHaveAttribute("src", new RegExp(`^data:image/png;base64,${ASK_FORM_PNG_BASE64.slice(0, 40)}`));
		await expect.poll(() => picture.evaluate(image => (image instanceof HTMLImageElement ? image.naturalWidth : 0)), "the picture did not load").toBe(8);
	});

	await test.step("the answers are entered and submitted; OMP's tool result holds exactly them", async () => {
		const card = form(chat);
		const databases = card.getByRole("group", { name: "Which database?" });
		await databases.getByRole("radio", { name: "Other" }).click();
		await card.getByRole("textbox", { name: /^Which database\? — Other/ }).fill("SQLite");
		const features = card.getByRole("group", { name: "Which features?" });
		await features.getByRole("checkbox", { name: /Auth/ }).click();
		await features.getByRole("checkbox", { name: /Logs/ }).click();
		await card.getByRole("textbox", { name: "Project name", exact: true }).fill("omp-desk");
		await card.getByRole("button", { name: "Submit" }).click();
		await expect(form(chat), "the card stays open after Submit").toHaveCount(0, { timeout: 30_000 });

		// The completion that follows the tool call carries OMP's result of the ask.
		let result: RecordedRequest | undefined;
		await expect.poll(async () => {
			result = (await requests(state.mockUrl)).slice(before).find(request => request.hasToolResult);
			return result !== undefined;
		}, { message: "the model never received OMP's tool result", timeout: 120_000 }).toBe(true);
		expect(answersOf(result!.toolResultText)).toEqual({ db: "SQLite", features: ["auth", "logs"], project: "omp-desk" });
		await expect(chat.getByText("Tool result received.")).toBeVisible({ timeout: 120_000 });
	});

	await test.step("the transcript's Ask card shows the answers, not Cancelled", async () => {
		const ask = chat.locator('.omp-native-tool[data-tool-name="ask"]').last();
		await expect(ask).toBeVisible({ timeout: 60_000 });
		const head = ask.locator(".omp-tool-head").first();
		if (await head.getAttribute("aria-expanded") !== "true") await head.click();
		await expect(ask).toContainText("Which database?");
		await expect(ask).toContainText("Other: SQLite");
		await expect(ask).toContainText("Auth, Logs");
		await expect(ask).toContainText("omp-desk");
		await expect(ask).not.toContainText("Cancelled");
	});

	await test.step("Cancel ends the second turn with OMP's cancelled message, and the composer is usable again", async () => {
		const first = (await requests(state.mockUrl)).length;
		await desk.send(chat, "Ask me once more [ask]");
		await expect(form(chat), "no form card for the second ask").toBeVisible({ timeout: 120_000 });
		await chat.getByRole("button", { name: "Cancel" }).click();
		await expect(form(chat)).toHaveCount(0, { timeout: 30_000 });
		// The turn is over ("Interrupted by user" ends it). A cancelled ask is an abort, which OMP records as an error result with its own
		// message; the Ask card names the outcome "Cancelled" and keeps the message in its collapsed error output.
		const cancelled = chat.locator('.omp-native-tool[data-tool-name="ask"]').last();
		await expect(chat.getByText("Interrupted by user"), "the turn did not end").toBeVisible({ timeout: 60_000 });
		const cancelledHead = cancelled.locator(".omp-tool-head").first();
		if (await cancelledHead.getAttribute("aria-expanded") !== "true") await cancelledHead.click();
		await expect(cancelled, "the Ask card does not say it was cancelled").toContainText("Cancelled", { timeout: 30_000 });
		await expect.poll(() => journalHasCancelledAsk(state.agentDir), { message: "OMP's cancelled message is not in the session journal", timeout: 30_000 }).toBe(true);
		await expect(chat.getByRole("button", { name: "Stop the running turn" }), "the turn is still running after Cancel").toHaveCount(0, { timeout: 60_000 });
		await desk.send(chat, "still here");
		await expect(chat.getByText("Mock reply to: still here")).toBeVisible({ timeout: 120_000 });
		// The cancelled ask produced no follow-up completion: the only request of that turn is the one that made the call (history holds the first turn's result, so only the last role tells).
		const later = (await requests(state.mockUrl)).slice(first);
		expect(later.filter(request => request.lastUserText.includes("once more")).map(request => request.lastRole)).toEqual(["user"]);
	});
});
