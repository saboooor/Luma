type Separator = "/" | "\\";
type Segment = { label: string; path: string };

/** Canonical Unix names can contain backslashes. Only Windows drive and
 * share prefixes determine the local separator. Remote paths always use /. */
export function inferSeparator(path: string): Separator {
  return path.startsWith("\\\\") || /^[a-z]:\\/i.test(path) ? "\\" : "/";
}

/** A name must identify exactly one child under the destination's rules.
 * Keep Unix names literal, including leading spaces and backslashes. */
export function childNameError(name: string, separator: Separator): string | null {
  if (!name || name === "." || name === ".." || /[\/\0]/.test(name)) {
    return "Enter one file or folder name, without a path.";
  }
  if (separator === "\\") {
    if (/[\\:*?"<>|\x00-\x1f]/.test(name) || /[. ]$/.test(name)) {
      return 'Windows names cannot contain \\ / : * ? " < > | or end in a space or period.';
    }
    if (/^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(name)) {
      return "This name is reserved by Windows.";
    }
  }
  return null;
}

/** Join a directory and a child name using the given separator. */
export function joinPath(base: string, name: string, separator: Separator): string {
  if (base.endsWith(separator)) return `${base}${name}`;
  return `${base}${separator}${name}`;
}

/** Join within the remote scope (always "/"). */
export function remoteJoin(base: string, name: string): string {
  return joinPath(base, name, "/");
}

/** Rust canonicalization can return extended drive or UNC paths on Windows.
 * Keep the actual prefix in every navigation target and hide it in the label.
 * A share is a single root. Neither its server nor the prefix is a folder. */
function windowsRoot(path: string): Segment {
  const extended = path.startsWith("\\\\?\\") || path.startsWith("\\\\.\\");
  const prefix = extended ? path.slice(0, 4) : "";
  const rest = path.slice(prefix.length);
  const share = extended ? /^unc\\/i.test(rest) : rest.startsWith("\\\\");
  if (share) {
    const offset = prefix.length + (extended ? 4 : 2);
    const [server, name] = path.slice(offset).split("\\", 2);
    if (server && name) {
      const label = "\\\\" + server + "\\" + name;
      return { label, path: path.slice(0, offset) + server + "\\" + name + "\\" };
    }
    return { label: path, path };
  }
  const drive = rest.split("\\", 1)[0];
  return { label: drive, path: prefix + drive + "\\" };
}

/** Split a canonical path into clickable absolute paths. */
export function breadcrumbSegments(path: string, separator: Separator): Segment[] {
  const root = separator === "/" ? { label: "/", path: "/" } : windowsRoot(path);
  const segments = [root];
  let acc = root.path;
  const tail = separator === "/" ? path : path.slice(root.path.length);
  for (const label of tail.split(separator)) {
    if (!label) continue;
    acc = joinPath(acc, label, separator);
    segments.push({ label, path: acc });
  }
  return segments;
}

export function parentPath(path: string, separator: Separator): string | null {
  const root = separator === "/" ? "/" : windowsRoot(path).path;
  let end = path.length;
  while (end > root.length && path[end - 1] === separator) end--;
  if (end <= root.length) return null;
  const split = path.lastIndexOf(separator, end - 1);
  if (split < 0) return null;
  return split < root.length ? root : path.slice(0, split);
}
