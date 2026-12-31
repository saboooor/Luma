import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { localListKey, sftpListKey } from "../../hooks/useSftp";
import { parseLumaError } from "../../lib/hosts";
import {
  joinPath,
  localDelete,
  localMkdir,
  localRename,
  sftpDelete,
  sftpMkdir,
  sftpRename,
  type SftpEntry,
} from "../../lib/sftp";
import { NameDialog } from "./NameDialog";

export type FileAction = { directory: string } & (
  | { kind: "mkdir" }
  | { kind: "rename" | "delete"; entry: SftpEntry }
);

/** Each open dialog owns its request. Hiding one must not let a late response
 * close the next dialog or apply a failure to a different file. */
export function FileActionDialog({
  action, separator, sessionId, onDismiss, onBackgroundError,
}: {
  action: FileAction;
  separator: "/" | "\\";
  sessionId: string | null;
  onDismiss: () => void;
  onBackgroundError: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recursive, setRecursive] = useState(false);
  const hidden = useRef(false);
  const dismiss = () => {
    hidden.current = true;
    onDismiss();
  };

  const run = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await operation();
      const queryKey = sessionId === null
        ? localListKey(action.directory)
        : sftpListKey(sessionId, action.directory);
      void queryClient.invalidateQueries({ queryKey });
      if (!hidden.current) dismiss();
    } catch (cause) {
      const message = parseLumaError(cause).message;
      if (hidden.current) onBackgroundError(message);
      else {
        setBusy(false);
        setError(message);
      }
    }
  };

  if (action.kind === "delete") {
    const { entry } = action;
    const isDirectory = entry.kind === "dir";
    return (
      <ConfirmDialog
        open
        onOpenChange={(open) => !open && dismiss()}
        title={isDirectory ? "Delete folder" : "Delete file"}
        destructive
        confirmLabel="Delete"
        cancelLabel={busy ? "Hide" : "Cancel"}
        busy={busy}
        onConfirm={() => run(() => sessionId === null
          ? localDelete(entry.path, isDirectory && recursive)
          : sftpDelete(sessionId, entry.path, isDirectory && recursive))}
        message={
          <div className="space-y-2">
            <p>
              Delete{" "}
              <span className="break-words font-medium text-foreground">{entry.name}</span>?
              This cannot be undone.
            </p>
            {isDirectory && (
              <label className="flex items-center gap-2 text-xs text-foreground">
                <input
                  type="checkbox"
                  checked={recursive}
                  disabled={busy}
                  onChange={(e) => setRecursive(e.target.checked)}
                  className="accent-accent"
                />
                Delete folder contents recursively
              </label>
            )}
            {busy && <p role="status">Deleting… Hiding this dialog will not cancel the operation.</p>}
            {error && <p role="alert" className="text-xs text-danger">{error}</p>}
          </div>
        }
      />
    );
  }

  const entry = action.kind === "rename" ? action.entry : null;
  return (
    <NameDialog
      separator={separator}
      onDismiss={dismiss}
      title={entry ? "Rename" : "New folder"}
      label={entry ? "New name" : "Folder name"}
      confirmLabel={entry ? "Rename" : "Create"}
      initialValue={entry?.name}
      busy={busy}
      error={error}
      onSubmit={(name) => run(() => {
        const path = joinPath(action.directory, name, separator);
        if (entry) {
          return sessionId === null
            ? localRename(entry.path, path)
            : sftpRename(sessionId, entry.path, path);
        }
        return sessionId === null ? localMkdir(path) : sftpMkdir(sessionId, path);
      })}
    />
  );
}
