import { useRef } from "react";
import { HostsPanel } from "./HostsPanel";

export function HostsScreen() {
  const viewport = useRef<HTMLDivElement>(null);
  return (
    <div ref={viewport} className="h-full overflow-y-auto bg-background">
      <div className="mx-auto max-w-[1500px] px-7 py-5">
        <HostsPanel viewport={viewport} />
      </div>
    </div>
  );
}
