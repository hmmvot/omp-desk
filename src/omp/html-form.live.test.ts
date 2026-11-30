import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The installed OMP's HTML `ask` form parser against the recording `src/webview/lib/html-form/parse.ts` and `data.ts` were written for.
 * A difference means OMP changed (a tag, a label rule, the "Other" rule, a message): review it against those modules, then
 * `UPDATE_OMP_HTML_FORM_FIXTURE=1` rewrites the recording.
 */
const packageRoot = process.env.OMP_SETTINGS_TEST_PACKAGE_ROOT ?? path.join(os.homedir(), ".bun", "install", "global", "node_modules", "@oh-my-pi", "pi-coding-agent");
const bunPath = process.env.OMP_SETTINGS_TEST_BUN ?? path.join(os.homedir(), ".bun", "bin", process.platform === "win32" ? "bun.exe" : "bun");
const available = existsSync(packageRoot) && existsSync(bunPath);
const RECORDING_URL = new URL("./fixtures/omp-html-form.json", import.meta.url);

const record = (): { version: string } => {
  const script = fileURLToPath(new URL("./html-form-recorder.ts", import.meta.url));
  const result = spawnSync(bunPath, [script, packageRoot], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
  assert.equal(result.status, 0, `html-form-recorder.ts failed: ${result.stderr.slice(0, 600)}`);
  return JSON.parse(result.stdout) as { version: string };
};

test("the installed OMP's HTML form parser is the committed recording (changes need a review of src/webview/lib/html-form)", { skip: !available, timeout: 130_000 }, () => {
  const live = record();
  if (process.env.UPDATE_OMP_HTML_FORM_FIXTURE === "1") { writeFileSync(RECORDING_URL, JSON.stringify(live)); return; }
  const recorded = JSON.parse(readFileSync(RECORDING_URL, "utf8")) as { version: string };
  assert.deepEqual({ ...live, version: "" }, { ...recorded, version: "" },
    `OMP ${live.version}'s HTML form parser differs from the recording of OMP ${recorded.version}. Review what changed against src/webview/lib/html-form, then rerun with UPDATE_OMP_HTML_FORM_FIXTURE=1.`);
});
