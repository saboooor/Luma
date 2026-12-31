import { useId, useRef, useState } from "react";
import { childNameError } from "../../lib/sftpPaths";
import { Modal } from "../../components/Modal";

/*
 * A tiny single-field dialog reused for "New folder" and "Rename". Built on the
 * shared Modal so it inherits focus trapping, Escape, and labelled dialog aria.
 */
export function NameDialog({
  separator,
  onDismiss,
  title,
  label,
  initialValue = "",
  confirmLabel = "Save",
  busy = false,
  error,
  onSubmit,
}: {
  separator: "/" | "\\";
  onDismiss: () => void;
  title: string;
  label: string;
  initialValue?: string;
  confirmLabel?: string;
  busy?: boolean;
  error?: string | null;
  onSubmit: (value: string) => void;
}) {
  const [value, setValue] = useState(initialValue);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const invalid = value && childNameError(value, separator);
  const message = invalid || (submitted === value ? error : null);
  const canSubmit = !busy && !invalid && value !== initialValue && value.trim().length > 0;
  const submit = () => {
    if (!canSubmit) return;
    setSubmitted(value);
    onSubmit(value);
  };

  return (
    <Modal
      open
      initialFocus={input}
      onOpenChange={(open) => !open && onDismiss()}
      title={title}
      size="sm"
      footer={
        <>
          <button
            type="button"
            onClick={onDismiss}
            className="rounded-md border border-border px-3 py-1.5 text-sm text-muted hover:text-foreground"
          >
            {busy ? "Hide" : "Cancel"}
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={!canSubmit}
            className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground hover:brightness-110 disabled:opacity-50"
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <label className="block text-xs font-medium text-muted">
        {label}
        <input
          ref={input}
          readOnly={busy}
          aria-invalid={Boolean(message)}
          aria-describedby={message ? errorId : undefined}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          className="mt-1.5 h-10 w-full rounded-lg border border-border bg-raised px-3 text-sm text-foreground outline-none focus:border-accent"
        />
      </label>
      {busy && (
        <p role="status" className="mt-2 text-xs text-muted">
          Working… Hiding this dialog will not cancel the operation.
        </p>
      )}
      {message && <p id={errorId} role="alert" className="mt-2 text-xs text-danger">{message}</p>}
    </Modal>
  );
}
