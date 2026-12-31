import type { DirectoryListing, Replacement, SftpEntry } from "../../lib/sftp";
import { childNameError } from "../../lib/sftpPaths.ts";

export type PlannedFile = SftpEntry & { replace: Replacement | null };

/** Only carry approval for the destination rows shown in the confirmation. */
export function planTransfers(
  entries: readonly SftpEntry[],
  destination: DirectoryListing,
  separator: "/" | "\\",
): { files: PlannedFile[]; collisions: string[] } {
  const existing = new Map(destination.entries.map((e) => [e.name, e]));
  const names = new Set<string>();
  const collisions: string[] = [];
  const files: PlannedFile[] = [];
  for (const entry of entries) {
    if (entry.kind === "dir") continue;
    const { name } = entry;
    const error = childNameError(name, separator);
    if (error) throw new Error(`A selected filename is invalid at the destination. ${error}`);
    if (names.has(name)) throw new Error(`Duplicate destination name: ${name}`);
    names.add(name);
    const match = existing.get(name);
    if (match && match.kind !== "file") {
      throw new Error(`Cannot replace ${name}. Only regular files can be replaced.`);
    }
    if (match) collisions.push(name);
    files.push({
      ...entry,
      replace: match ? { size: match.size, modifiedAt: match.modifiedAt } : null,
    });
  }
  return { files, collisions };
}
