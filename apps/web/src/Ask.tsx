import type { Ask, ChatItem, Question } from "@hewr/contracts";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { Send } from "./Chat.tsx";

type Answer = { picked: string[]; typed: string };
const EMPTY: Answer = { picked: [], typed: "" };
const OTHER = "\0other"; // No option can be called this.
/** What was filled in, also after sending, to change it. The list forgets a row that is scrolled away. */
const drafts = new Map<number, Answer[]>();

const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });
function said({ type }: Question, { picked, typed }: Answer) {
  const text = typed.trim();
  if (type === "date") return text && longDate.format(new Date(`${text}T00:00`));
  if (type !== "one" && type !== "many") return text;
  return picked.map((option) => (option === OTHER ? text : option)).filter(Boolean).join(", ");
}

/** The title comes first, so the message, and the version it leads to, say what they are about. */
const toMessage = ({ title, questions }: Ask, answers: string[]) =>
  [title, ...questions.flatMap(({ ask }, i) => (answers[i] ? [`${ask}\n${answers[i]}`] : []))].join("\n\n") + (answers.some(Boolean) ? "" : "\n\nDone.");
export const isAnswer = ({ text }: { text: string }, { title }: Ask) => text.startsWith(`${title}\n\n`);

/** Something the AI wants to know or have done. It only chose the words: the form is Hewr's own, the same every time. */
export function AskForm({ item, reply, running, onSend }: { item: Extract<ChatItem, { kind: "ask" }>; reply: "answered" | "passed" | null; running: boolean; onSend: Send }) {
  const { id, title, why, steps, questions } = item;
  const [answers, setAnswers] = useState(() => drafts.get(id) ?? questions.map(() => EMPTY));
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const heading = useId();

  if (reply && !open) {
    return (
      <div className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
        <p>
          {title}: {reply === "answered" ? "answered" : "not answered"}
        </p>
        <Button variant="ghost" size="sm" className="text-foreground" onClick={() => setOpen(true)}>
          {reply === "answered" ? "Change…" : "Answer now…"}
        </Button>
      </div>
    );
  }

  const set = (index: number, change: Partial<Answer>) => {
    const next = answers.map((answer, i) => (i === index ? { ...answer, ...change } : answer));
    drafts.set(id, next);
    setAnswers(next);
  };
  const texts = questions.map((question, i) => said(question, answers[i] ?? EMPTY));
  const left = questions.filter((_, i) => !texts[i]).map(({ ask }) => ask);
  const send = async () => {
    setSending(true);
    const context = `(These are answers to the form you showed.${left.length ? ` Left open: keep what they said before or decide yourself, and don't ask again: ${left.join(" / ")}` : ""})`;
    if (await onSend(toMessage(item, texts), { label: "Answers", context: context.slice(0, 5_000) })) setOpen(false);
    setSending(false);
  };

  return (
    <section aria-labelledby={heading} className="space-y-4 rounded-xl border p-3.5 leading-relaxed">
      <div>
        <h3 id={heading} className="font-medium">
          {title}
        </h3>
        {why && <p className="text-muted-foreground">{why}</p>}
      </div>
      {steps.length > 0 && (
        <ol className="selectable list-decimal space-y-1.5 pl-5 marker:text-muted-foreground">
          {steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      )}
      {questions.map((question, i) => (
        <OneQuestion key={i} question={question} answer={answers[i] ?? EMPTY} onChange={(change) => set(i, change)} />
      ))}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button disabled={running || sending || (!steps.length && !texts.some(Boolean))} onClick={send}>
          {questions.length ? "Send answers" : "Done"}
        </Button>
        {open && (
          <Button variant="ghost" onClick={() => setOpen(false)}>
            Not now
          </Button>
        )}
        {questions.length > 0 && <p className="min-w-40 flex-1 text-muted-foreground">Leave open what you don’t know. Don’t put passwords here.</p>}
      </div>
    </section>
  );
}

function OneQuestion({ question: { ask, hint, type, options }, answer: { picked, typed }, onChange }: { question: Question; answer: Answer; onChange: (change: Partial<Answer>) => void }) {
  const id = useId();
  const choosing = type === "one" || type === "many";
  const box = { value: typed, maxLength: 2_000, "aria-describedby": hint ? `${id}-hint` : undefined, onChange: (event: { target: { value: string } }) => onChange({ typed: event.target.value }) };
  return (
    <Field>
      <FieldLabel id={`${id}-label`} htmlFor={choosing ? undefined : id}>
        {ask}
      </FieldLabel>
      {hint && <FieldDescription id={`${id}-hint`}>{hint}</FieldDescription>}
      {choosing && (
        <ToggleGroup aria-labelledby={`${id}-label`} aria-describedby={box["aria-describedby"]} variant="outline" multiple={type === "many"} value={picked} onValueChange={(next) => onChange({ picked: next })} className="flex-wrap">
          {[...options, OTHER].map((option) => (
            <ToggleGroupItem key={option} value={option} className="h-auto min-h-8 max-w-full shrink py-1 text-left whitespace-normal aria-pressed:border-foreground">
              {option === OTHER ? "Something else" : option}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
      {type === "long" ? (
        <Textarea id={id} {...box} />
      ) : (
        (!choosing || picked.includes(OTHER)) && (
          <Input id={id} {...box} aria-label={choosing ? `${ask} Something else` : undefined} type={type === "date" ? "date" : "text"} inputMode={type === "number" ? "decimal" : undefined} />
        )
      )}
    </Field>
  );
}
