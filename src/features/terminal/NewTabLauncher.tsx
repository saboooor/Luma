import { useEffect, useMemo, useRef, useState } from "react";
import { Cable, Clock3, FolderKanban, Search, Server, SquareTerminal, Star, X } from "lucide-react";
import { HostGrid } from "../hosts/HostGrid";
import { searchHosts } from "../hosts/hostSearch";
import { useHostGroups, useHosts, useRecentHosts } from "../../hooks/useHosts";
import { useSessionStore } from "../../stores/sessionStore";
import { useUiStore } from "../../stores/uiStore";
import { cn } from "../../lib/utils";

export function NewTabLauncher({ active }: { active: boolean }) {
  const [query, setQuery] = useState("");
  const viewport = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { data: hosts = [] } = useHosts();
  const { data: recent = [] } = useRecentHosts();
  const { data: groups = [] } = useHostGroups();
  const openSshSession = useSessionStore((s) => s.openSshSession);
  const openLocalSession = useSessionStore((s) => s.openLocalSession);
  const hasOpenTab = useSessionStore((s) => s.tabs.length > 0);
  const closeNewTab = useUiStore((s) => s.closeNewTab);
  const openSerialConnect = useUiStore((s) => s.openSerialConnect);

  useEffect(() => {
    if (active) inputRef.current?.focus();
  }, [active]);

  const needle = query.trim().toLowerCase();
  const matchingHosts = useMemo(
    () => !needle && recent.length ? recent : searchHosts(hosts, needle),
    [hosts, recent, needle],
  );
  const matchingGroups = useMemo(
    () => needle ? groups.filter((group) => group.name.toLowerCase().includes(needle)) : groups,
    [groups, needle],
  );
  // Templates connect direct members only. The folder browser also shows
  // descendants, so its totals would overstate what the launcher opens.
  const directHosts = useMemo(() => {
    const members = new Map<string, typeof hosts>();
    for (const host of hosts) {
      if (!host.groupId) continue;
      const group = members.get(host.groupId);
      if (group) group.push(host);
      else members.set(host.groupId, [host]);
    }
    return members;
  }, [hosts]);

  const connect = (host: (typeof hosts)[number]) =>
    void openSshSession(host.id, host.name, host.hostname);
  const openGroup = (groupId: string) => {
    const groupHosts = directHosts.get(groupId);
    if (groupHosts?.length) {
      closeNewTab();
      for (const host of groupHosts) void openSshSession(host.id, host.name, host.hostname);
    }
  };

  return (
    <div className="absolute inset-0 z-20 flex flex-col bg-background">
      <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-3">
        <span className="pl-1 text-xs font-medium text-muted">New tab</span>
        <button
          type="button"
          onClick={() => closeNewTab()}
          aria-label={hasOpenTab ? "Close and return to terminal" : "Close"}
          title="Close (Esc)"
          className="flex h-8 w-8 items-center justify-center rounded-md text-muted hover:bg-raised hover:text-foreground"
        >
          <X size={16} />
        </button>
      </div>
      <div ref={viewport} className="min-h-0 flex-1 overflow-y-auto px-6 pb-10 pt-3">
      <div className="mx-auto w-full max-w-3xl">
        <div className="relative">
          <Search size={16} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-muted" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              if (viewport.current) viewport.current.scrollTop = 0;
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && matchingHosts[0]) connect(matchingHosts[0]);
            }}
            placeholder="Search hosts, templates, or commands"
            aria-label="Search hosts and workspace templates"
            className="h-11 w-full rounded-xl border border-border bg-surface pl-11 pr-16 text-sm outline-none transition focus:border-accent focus:shadow-glow"
          />
          <kbd className="absolute right-3 top-1/2 -translate-y-1/2 rounded border border-border bg-raised px-2 py-0.5 text-[10px] text-muted">ESC</kbd>
        </div>

        {!needle && (
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => void openLocalSession()}
              className="flex w-full items-center gap-3 rounded-xl border border-border bg-surface px-4 py-3 text-left text-sm hover:border-accent hover:bg-raised"
            >
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/15 text-accent"><SquareTerminal size={16} /></span>
              <span className="min-w-0"><span className="block font-medium">Local terminal</span><span className="text-xs text-muted">Open your default shell</span></span>
            </button>
            <button
              type="button"
              onClick={() => {
                closeNewTab();
                openSerialConnect();
              }}
              className="flex w-full items-center gap-3 rounded-xl border border-border bg-surface px-4 py-3 text-left text-sm hover:border-accent hover:bg-raised"
            >
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/15 text-accent"><Cable size={16} /></span>
              <span className="min-w-0"><span className="block font-medium">Serial terminal</span><span className="text-xs text-muted">Connect to a serial port</span></span>
            </button>
          </div>
        )}

        {matchingGroups.length > 0 && (
          <section className="mt-7 rounded-2xl border border-border bg-surface p-3">
            <h2 className="flex items-center gap-2 px-2 pb-2 text-xs font-semibold uppercase tracking-wider text-muted"><FolderKanban size={14} /> Workspace templates</h2>
            <HostGrid viewport={viewport} items={matchingGroups} label="Workspace templates" className="gap-1">
              {(group) => {
                const count = directHosts.get(group.id)?.length ?? 0;
                return (
                  <button
                    type="button"
                    aria-disabled={!count}
                    onClick={() => openGroup(group.id)}
                    className="flex h-10 w-full items-center gap-2 rounded-xl px-3 text-left text-sm hover:bg-raised aria-disabled:cursor-default aria-disabled:opacity-45"
                  >
                    <span className="truncate font-medium" title={group.name}>{group.name}</span>
                    <span className="ml-auto shrink-0 text-xs text-muted">
                      {count} connection{count === 1 ? "" : "s"}
                    </span>
                  </button>
                );
              }}
            </HostGrid>
          </section>
        )}

        <section className="mt-5 rounded-2xl border border-border bg-surface p-3">
          <h2 className="flex items-center gap-2 px-2 pb-2 text-xs font-semibold uppercase tracking-wider text-muted">{needle ? <Search size={14} /> : <Clock3 size={14} />} {needle ? "Search results" : "Recent connections"}</h2>
          {matchingHosts.length ? (
            <HostGrid
              viewport={viewport}
              items={matchingHosts}
              label={needle ? "Search results" : "Recent connections"}
              className="gap-1"
            >
              {(host) => (
                <button type="button" onClick={() => connect(host)} className="group flex h-14 w-full items-center gap-3 rounded-xl px-3 text-left hover:bg-raised">
                  <span className={cn("flex h-8 w-8 items-center justify-center rounded-lg bg-raised text-muted group-hover:text-accent", host.favorite && "text-amber-400")}>
                    {host.favorite ? <Star size={15} fill="currentColor" /> : <Server size={15} />}
                  </span>
                  <span className="min-w-0"><span className="block truncate text-sm font-medium">{host.name}</span><span className="block truncate text-xs text-muted">{host.username ? `${host.username}@` : ""}{host.hostname}:{host.port}</span></span>
                  <span className="ml-auto text-xs text-muted">SSH</span>
                </button>
              )}
            </HostGrid>
          ) : (
            <p className="px-3 py-8 text-center text-sm text-muted">
              {needle ? `No hosts match “${query}”.` : "No saved hosts."}
            </p>
          )}
        </section>
      </div>
      </div>
    </div>
  );
}
