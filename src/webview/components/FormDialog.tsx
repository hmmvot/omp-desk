/**
 * The HTML `ask` form's dialog: one scrolling card, drawn from the parsed model and answered with the form's data.
 *
 * Design: `docs/designs/2026-11-27-chat-ask-html-form.md` ("The card", "Answers and rules"), ADR-0086. The model's HTML is
 * parsed once per card (`readHtmlForm`) and only the model is drawn: React text nodes and attributes carry the model's text,
 * nothing is inserted as markup and no parsed node is mounted. The answers live in an immutable {@link FormState}; every
 * rule break is flagged under its field and never disables anything. Submit always sends `state.data()`, except when the
 * answer is over the transport bound (`state.fits()`), which is refused with the entries kept. Cancel and Escape belong to
 * the composer's footer, as for every dialog.
 */
import type { KeyboardEvent, ReactNode } from "react";
import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ChatFormData, ChatUiRequest } from "../../chat/model";
import type { ChoiceField, FormBlock, FormField, FormSection, FormSpan, HtmlForm, TextField } from "../lib/html-form/data";
import { fieldQuestions, spansText } from "../lib/html-form/data";
import { readHtmlForm } from "../lib/html-form/parse";
import { FormState } from "../lib/html-form/state";
import { AskCountdown, AskOptionRow, OTHER_LABEL } from "./AskDialog";
import { useFormPictures, type FormPicture } from "../lib/form-image-client";
import { useFigurePalette } from "../lib/figure-palette";
import { prepareSvgFigure, svgDataUrl } from "../lib/svg-figure";

type FormRequest = Extract<ChatUiRequest, { method: "form" }>;

/** A textarea shows at least this many rows and never more than the most, whatever the model asked for. */
const MIN_ROWS = 2;
const MAX_ROWS = 12;

const COUNTDOWN_LABEL = "OMP submits the preselected answers in";
const COUNTDOWN_TITLE = "When the time runs out, OMP submits the form's preselected answers, not what you have typed";
const COUNTDOWN_NOTE = "If a preselected answer breaks the form's rules, no answer is given. After a Reload Window the count starts again from the full time.";

type Update = (change: (state: FormState) => FormState) => void;

/** Inline text of the model: plain, `<code>`, `<strong>` or `<em>`; a `\n` is a line break through `white-space: pre-line`. */
function Spans({ spans }: { spans: readonly FormSpan[] }): ReactNode {
	return spans.map((span, at) => {
		switch (span.style) {
			case "code":
				return <code key={at}>{span.text}</code>;
			case "strong":
				return <strong key={at}>{span.text}</strong>;
			case "em":
				return <em key={at}>{span.text}</em>;
			default:
				return <Fragment key={at}>{span.text}</Fragment>;
		}
	});
}

/** The tallest a picture of the form grows; wider than the card it shrinks, and `object-fit` keeps its proportions either way. */
const PICTURE_MAX_HEIGHT = 360;
const PICTURE_STYLE = { maxWidth: "100%", maxHeight: PICTURE_MAX_HEIGHT, height: "auto", objectFit: "contain" } as const;

/**
 * A picture of the form, drawn only from a `src` the page made itself: a raster picture is a `data:` URI rebuilt from its sniffed
 * bytes, SVG text (an inline `<svg>`, an image of SVG text, a `data:image/svg+xml` source) goes through the figure sanitiser and is
 * shown as an image, where it can run nothing and load nothing. Until it is there, and where it cannot be, the line says why.
 */
function FormMedia({ block, picture }: { block: Extract<FormBlock, { kind: "image" | "svg" }>; picture: FormPicture }): ReactNode {
	const palette = useFigurePalette();
	const svgText = block.kind === "svg" ? block.markup : picture.kind === "svg" ? picture.text : null;
	const figure = useMemo(() => (svgText === null ? null : prepareSvgFigure(svgText, palette)), [svgText, palette]);
	const name = block.alt.length > 0 ? block.alt : "image";
	if (figure !== null) {
		if (!figure.ok) return <div className="omp-form-image">▣ {name} — couldn't draw: {figure.reason}</div>;
		return (
			<div>
				<img src={svgDataUrl(figure.svg)} width={figure.width} height={figure.height} alt={block.alt.length > 0 ? block.alt : figure.title} draggable={false} style={PICTURE_STYLE} />
				{figure.stripped && <div className="omp-form-image">Unsafe or unsupported parts were removed.</div>}
			</div>
		);
	}
	if (picture.kind === "image") return <img src={picture.src} alt={block.alt} draggable={false} style={PICTURE_STYLE} />;
	if (picture.kind === "failed") return <div className="omp-form-image">▣ {name} — couldn't load: {picture.reason}</div>;
	return picture.kind === "loading" && block.kind === "image" ? <div className="omp-form-image">▣ {name} — loading…</div> : null;
}

/** The content blocks of a section: paragraphs, headings, lists, preformatted text, tables. */
function ContentBlock({ block, pictureOf }: { block: Exclude<FormBlock, { kind: "field" }>; pictureOf(src: string): FormPicture }): ReactNode {
	switch (block.kind) {
		case "text":
			return block.heading ? (
				<div className="omp-form-heading" role="heading" aria-level={4}>
					<Spans spans={block.spans} />
				</div>
			) : (
				<p className="omp-form-text">
					<Spans spans={block.spans} />
				</p>
			);
		case "list": {
			const items = block.items.map((item, at) => (
				<li key={at}>
					<Spans spans={item} />
				</li>
			));
			return block.ordered ? <ol className="omp-form-list">{items}</ol> : <ul className="omp-form-list">{items}</ul>;
		}
		case "pre":
			return <pre className="omp-form-pre">{block.text}</pre>;
		case "table": {
			const row = (cells: readonly (readonly FormSpan[])[], header: boolean, at: number): ReactNode => (
				<tr key={at}>
					{cells.map((cell, column) =>
						header ? (
							<th key={column} scope="col">
								<Spans spans={cell} />
							</th>
						) : (
							<td key={column}>
								<Spans spans={cell} />
							</td>
						),
					)}
				</tr>
			);
			const head = block.rows.slice(0, block.headerRows);
			const body = block.rows.slice(block.headerRows);
			return (
				<div className="omp-form-table-wrap">
					<table className="omp-form-table">
						{head.length > 0 && <thead>{head.map((cells, at) => row(cells, true, at))}</thead>}
						<tbody>{body.map((cells, at) => row(cells, false, block.headerRows + at))}</tbody>
					</table>
				</div>
			);
		}
		case "image":
			return <FormMedia block={block} picture={pictureOf(block.src)} />;
		case "svg":
			return <FormMedia block={block} picture={{ kind: "loading" }} />;
	}
}

/** The "Other" text box: opened by choosing the row, it takes the focus. */
function OtherBox({ value, label, describedBy, onChange, onEnter }: { value: string; label: string; describedBy: string | undefined; onChange(text: string): void; onEnter(event: KeyboardEvent<HTMLInputElement>): void }): ReactNode {
	const ref = useRef<HTMLInputElement | null>(null);
	useEffect(() => {
		ref.current?.focus();
	}, []);
	return (
		<input
			ref={ref}
			className="omp-input"
			type="text"
			value={value}
			placeholder="Type your own answer"
			aria-label={label}
			aria-describedby={describedBy}
			spellCheck={false}
			onChange={event => onChange(event.target.value)}
			onKeyDown={onEnter}
		/>
	);
}

interface FieldProps {
	field: FormField;
	index: number;
	/** OMP's question of the field: its accessible name. */
	question: string;
	state: FormState;
	update: Update;
	id: string;
	/** The "Other" row of a choice field is open (chosen, and not turned off again in a checkbox group). */
	otherOpen: boolean;
	onOther(): void;
	onEnter(event: KeyboardEvent<HTMLInputElement>): void;
}

function ChoiceControl({ field, index, question, state, update, id, otherOpen, onOther, onEnter }: FieldProps & { field: ChoiceField }): ReactNode {
	const error = state.error(index);
	const errorId = `${id}-error`;
	const describedBy = error === undefined ? undefined : errorId;
	const invalid = error === undefined ? undefined : true;
	const checked = state.checked(index);
	const label = field.label.length > 0 && (
		<label className="omp-form-label" htmlFor={id}>
			<Spans spans={field.label} />
			{field.required && <span className="omp-form-required"> *</span>}
		</label>
	);
	if (field.select && !field.multi) {
		const selected = [...checked][0];
		return (
			<>
				{label}
				<select
					id={id}
					className="omp-input omp-form-select"
					aria-label={question}
					aria-invalid={invalid}
					aria-describedby={describedBy}
					value={selected === undefined ? "" : String(selected)}
					onChange={event => update(current => current.pick(index, Number(event.target.value)))}
				>
					{field.options.map((option, at) => (
						<option key={at} value={String(at)} disabled={option.disabled}>
							{spansText(option.label)}
						</option>
					))}
				</select>
				{error !== undefined && (
					<div id={errorId} className="omp-form-error">
						{error}
					</div>
				)}
			</>
		);
	}
	const role = field.multi ? "checkbox" : "radio";
	const marker = (on: boolean): string => (field.multi ? (on ? "check" : "blank") : on ? "circle-large-filled" : "circle-large-outline");
	const hint = [field.options.length > 1 ? (field.multi ? "Select any number" : "Select one") : "", field.required ? "required" : ""].filter(part => part.length > 0).join(" · ");
	const typed = state.otherText(index).trim();
	return (
		<>
			{label}
			{hint.length > 0 && <div className="omp-form-hint">{hint}</div>}
			<div role="group" aria-label={question} aria-invalid={invalid} aria-describedby={describedBy} className="omp-form-options">
				{field.options.map((option, at) => (
					<AskOptionRow
						key={at}
						role={role}
						checked={checked.has(at)}
						marker={marker(checked.has(at))}
						label={<Spans spans={option.label} />}
						disabled={option.disabled}
						onClick={() => update(current => current.pick(index, at))}
					/>
				))}
				{field.other && (
					<AskOptionRow
						role={role}
						checked={otherOpen}
						marker={marker(otherOpen)}
						label={OTHER_LABEL}
						description={!otherOpen && typed.length > 0 ? `“${typed}”` : undefined}
						onClick={onOther}
					/>
				)}
				{field.other && otherOpen && (
					<OtherBox
						value={state.otherText(index)}
						label={`${question} — ${OTHER_LABEL}`}
						describedBy={describedBy}
						onChange={text => update(current => current.typeOther(index, text))}
						onEnter={onEnter}
					/>
				)}
			</div>
			{error !== undefined && (
				<div id={errorId} className="omp-form-error">
					{error}
				</div>
			)}
		</>
	);
}

function TextControl({ field, index, question, state, update, id, onEnter }: FieldProps & { field: TextField }): ReactNode {
	const error = state.error(index);
	const errorId = `${id}-error`;
	const common = {
		id,
		value: state.text(index),
		placeholder: field.placeholder.length > 0 ? field.placeholder : undefined,
		"aria-label": question,
		"aria-required": field.required ? true : undefined,
		"aria-invalid": error === undefined ? undefined : true,
		"aria-describedby": error === undefined ? undefined : errorId,
		spellCheck: false,
	} as const;
	return (
		<>
			{field.label.length > 0 && (
				<label className="omp-form-label" htmlFor={id}>
					<Spans spans={field.label} />
					{field.required && <span className="omp-form-required"> *</span>}
				</label>
			)}
			{field.multiline ? (
				<textarea
					{...common}
					className="omp-textarea"
					rows={Math.min(MAX_ROWS, Math.max(MIN_ROWS, field.rows))}
					onChange={event => update(current => current.setText(index, event.target.value))}
				/>
			) : (
				<input
					{...common}
					className="omp-input"
					type={field.type === "password" ? "password" : "text"}
					autoComplete={field.type === "password" ? "new-password" : "off"}
					onChange={event => update(current => current.setText(index, event.target.value))}
					onKeyDown={onEnter}
				/>
			)}
			{error !== undefined && (
				<div id={errorId} className="omp-form-error">
					{error}
				</div>
			)}
		</>
	);
}

function FormCard({ formId, form, onSubmit }: { formId: string; form: HtmlForm; onSubmit(data: ChatFormData): void }): ReactNode {
	const [state, setState] = useState(() => FormState.create(form));
	/** Checkbox groups whose "Other" row was turned off again: the state keeps "chosen", the card shows it closed. */
	const [dismissed, setDismissed] = useState<ReadonlySet<number>>(() => new Set());
	const [tooLong, setTooLong] = useState(false);
	const questions = useMemo(() => fieldQuestions(form), [form]);
	const pictureOf = useFormPictures(formId, form);
	const indexes = useMemo(() => new Map(form.fields.map((field, at) => [field, at] as const)), [form]);
	const baseId = useId();
	const rootRef = useRef<HTMLDivElement | null>(null);
	const submitRef = useRef<HTMLButtonElement | null>(null);

	/** An answer changed: a refusal for size no longer describes it. */
	const update: Update = change => {
		setTooLong(false);
		setState(change);
	};

	const submit = (): void => {
		const final = state.reachSubmit();
		setState(final);
		if (!final.fits()) {
			setTooLong(true);
			return;
		}
		onSubmit(final.data());
	};

	/** Enter in a one-line box submits a form of one field and otherwise moves on, as the terminal form does. */
	const onEnter = (index: number) => (event: KeyboardEvent<HTMLInputElement>): void => {
		if (event.key !== "Enter" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
		event.preventDefault();
		if (form.fields.length === 1) {
			submit();
			return;
		}
		const next = [...(rootRef.current?.querySelectorAll<HTMLElement>("[data-field]") ?? [])]
			.filter(element => Number(element.dataset.field) > index)
			.map(element => element.querySelector<HTMLElement>("input, textarea, select, button:not(:disabled)"))
			.find(control => control !== null);
		(next ?? submitRef.current)?.focus();
	};

	const toggleOther = (index: number, field: ChoiceField): void => {
		const open = state.otherChosen(index) && !dismissed.has(index);
		if (open && !field.multi) return;
		if (open) {
			setDismissed(previous => new Set(previous).add(index));
			update(current => current.typeOther(index, ""));
			return;
		}
		setDismissed(previous => {
			const next = new Set(previous);
			next.delete(index);
			return next;
		});
		update(current => current.chooseOther(index));
	};

	const broken = state.errorCount();

	const section = (entry: FormSection, at: number): ReactNode => {
		const titleId = `${baseId}-s${at}`;
		return (
			<section key={at} className={`omp-form-section${entry.fieldset ? " omp-form-section--fieldset" : ""}`} aria-labelledby={entry.title.length > 0 ? titleId : undefined}>
				{entry.title.length > 0 && (
					<div id={titleId} className="omp-form-legend" role="heading" aria-level={3}>
						<Spans spans={entry.title} />
					</div>
				)}
				{entry.blocks.map((block, position) => {
					if (block.kind !== "field") return <ContentBlock key={position} block={block} pictureOf={pictureOf} />;
					const index = indexes.get(block.field)!;
					const props: FieldProps = {
						field: block.field,
						index,
						question: questions.get(block.field) ?? block.field.name,
						state,
						update,
						id: `${baseId}-f${index}`,
						otherOpen: state.otherChosen(index) && !dismissed.has(index),
						onOther: () => block.field.kind === "choice" && toggleOther(index, block.field),
						onEnter: onEnter(index),
					};
					return (
						<div
							key={position}
							className="omp-form-field"
							data-field={index}
							onFocus={() => setState(current => current.reach(index))}
							onBlur={event => {
								if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setState(current => current.leave(index));
							}}
						>
							{block.field.kind === "choice" ? <ChoiceControl {...props} field={block.field} /> : <TextControl {...props} field={block.field} />}
						</div>
					);
				})}
			</section>
		);
	};

	return (
		<div ref={rootRef} className="omp-form-card">
			<div className="omp-form-body">{form.sections.map(section)}</div>
			<div className="omp-form-submit">
				{broken > 0 && (
					<div className="omp-ask-help" role="status">
						{broken === 1 ? "1 answer breaks the form's rules; Submit sends it as entered." : `${broken} answers break the form's rules; Submit sends them as entered.`}
					</div>
				)}
				{tooLong && (
					<div className="omp-attach-error" role="alert">
						This answer is too long to send. Shorten your entries and submit again; nothing was sent.
					</div>
				)}
				<div className="omp-composer-actions">
					<button ref={submitRef} type="button" className="omp-btn omp-btn--primary" onClick={submit}>
						Submit
					</button>
				</div>
			</div>
		</div>
	);
}

export function FormDialog({ request, onRespond }: { request: FormRequest; onRespond(data: ChatFormData): void }): ReactNode {
	// Parsed once for this card (the composer keys it by request id).
	const [outcome] = useState(() => readHtmlForm(request.html));
	return (
		<div className="omp-form">
			{request.timeoutMs !== undefined && (
				<AskCountdown timeoutMs={request.timeoutMs} expiresAt={request.expiresAt} label={COUNTDOWN_LABEL} title={COUNTDOWN_TITLE} note={COUNTDOWN_NOTE} />
			)}
			{outcome.ok ? <FormCard formId={request.id} form={outcome.form} onSubmit={onRespond} /> : <div className="omp-ask-help">This form cannot be shown</div>}
		</div>
	);
}
