import { ArrowUp, Square, X } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useState } from "react";

const read = (key: string) => {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
};
const write = (key: string, value: string) => {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Drafts are a convenience; typing must never fail because of one.
  }
};

export function Composer({
  draftKey,
  inputRef,
  label,
  placeholder,
  large,
  running,
  about,
  tools,
  onClearAbout,
  onSend,
  onStop,
}: {
  draftKey: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  label: string;
  placeholder: string;
  large?: boolean;
  running?: boolean;
  about?: string | null;
  tools?: ReactNode;
  onClearAbout?: () => void;
  /** Resolves true when the message was accepted; only then is the text cleared. */
  onSend: (text: string) => Promise<boolean>;
  onStop?: () => void;
}) {
  const [text, setText] = useState(() => read(draftKey));
  const [sending, setSending] = useState(false);
  useEffect(() => write(draftKey, text), [draftKey, text]);

  // Starter ideas fill the box from outside, through the element, so it stays a plain textarea.
  const canSend = text.trim() !== "" && !sending && !running;
  const submit = async () => {
    if (!canSend) return;
    setSending(true);
    if (await onSend(text.trim())) {
      setText("");
      // The home composer unmounts on success, before the effect can clear its draft.
      write(draftKey, "");
    }
    setSending(false);
  };

  return (
    <form
      className="rounded-xl border border-control bg-sheet focus-within:border-accent"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {about && (
        <div className="flex px-2 pt-2">
          <span className="flex min-w-0 items-center gap-1 rounded-md bg-well py-0.5 pr-0.5 pl-2">
            <span className="truncate">{about}</span>
            <button type="button" aria-label="Remove" className="rounded p-1 hover:bg-edge" onClick={onClearAbout}>
              <X size={14} />
            </button>
          </span>
        </div>
      )}
      <textarea
        ref={inputRef}
        aria-label={label}
        placeholder={placeholder}
        value={text}
        autoFocus
        maxLength={20_000}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          // isComposing: Enter also confirms a word in Hindi, Japanese and other input methods.
          if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          void submit();
        }}
        className={`selectable block field-sizing-content max-h-60 w-full resize-none bg-transparent outline-none ${
          large ? "min-h-24 px-4 pt-3.5 text-base" : "min-h-16 px-3 pt-2.5"
        }`}
      />
      <div className="flex items-center gap-1 p-2">
        {tools}
        <span className="flex-1" />
        {running ? (
          <button type="button" className="btn btn-line" onClick={onStop}>
            <Square size={12} fill="currentColor" /> Stop
          </button>
        ) : (
          <button type="submit" className={`btn btn-main ${large ? "" : "btn-icon"}`} disabled={!canSend} aria-label={large ? undefined : "Send"}>
            {large ? sending ? "Starting…" : "Start building" : <ArrowUp size={18} />}
          </button>
        )}
      </div>
    </form>
  );
}

/** Put text in the composer as if it had been typed. */
export function fill(input: HTMLTextAreaElement | null, text: string) {
  if (!input) return;
  input.focus();
  input.select();
  document.execCommand("insertText", false, text);
}
