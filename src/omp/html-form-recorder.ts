import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { buildCorpus, probeValues } from "./html-form-corpus.ts";

/**
 * Test support, run by Bun: writes what the installed OMP's HTML `ask` form parser does with every form of the corpus, as one JSON
 * document on stdout, every answer computed by OMP's own code (`tools/html-form/parse.ts` and `data.ts`): the model `parseHtmlForm`
 * builds, what `defaultFormData` submits untouched, and what `fieldError` says about each probe value for each field.
 * `src/omp/fixtures/omp-html-form.json` is a committed recording of it, so `src/webview/lib/html-form/parse.ts` is tested against
 * OMP's answers without OMP installed; `html-form.live.test.ts` records the installed OMP again and fails when the two differ, which
 * is how a changed OMP is noticed.
 */
const packageRoot = process.argv[2];
if (!packageRoot) throw new Error("Usage: bun html-form-recorder.ts <pi-coding-agent root>");

const load = async (relative: string): Promise<Record<string, unknown>> => await import(pathToFileURL(path.join(packageRoot, relative)).href) as Record<string, unknown>;

interface OmpField { kind: string; name: string }
interface OmpForm { fields: OmpField[] }
const parse = await load("src/tools/html-form/parse.ts") as unknown as { parseHtmlForm(html: string): OmpForm };
const data = await load("src/tools/html-form/data.ts") as unknown as {
  defaultFormData(form: OmpForm): Record<string, unknown>;
  fieldError(field: OmpField, value: unknown): string | undefined;
  OTHER_LABEL: string;
};
const version = (JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8")) as { version: string }).version;

/** Per form: OMP's model, its defaults, and per field (in `fields` order) its message for each probe value (`null` for none). A parse that throws is recorded as its message. */
const forms = buildCorpus().map(({ name, html }) => {
  let form: OmpForm;
  try {
    form = parse.parseHtmlForm(html);
  } catch (error) {
    return { name, html, error: error instanceof Error ? error.message : String(error) };
  }
  return {
    name,
    html,
    form,
    defaults: data.defaultFormData(form),
    errors: form.fields.map(field => probeValues(field).map(value => data.fieldError(field, value) ?? null)),
  };
});

// `undefined` members (an absent `min`) leave the model when it is written, as they do on the wire.
process.stdout.write(JSON.stringify({ version, otherLabel: data.OTHER_LABEL, forms }));
