import { useId, useState } from "react";
import { allowFolder, allowLinkedFolder, setFolderLimit, useFolder } from "../store/folder";
import { useStore } from "../store/store";
import { Button } from "../ui/Button";
import { FolderIcon, FolderOpenIcon } from "../ui/icons";
import { ProgressBar } from "../ui/ProgressBar";
import { toast } from "../ui/Toast";
import { formatBytes } from "./Sidebar";

const files = (n: number) => `${n.toLocaleString()} file${n === 1 ? "" : "s"}`;

// Where stash keeps the sounds on this computer, and how much room it may take.
// Two ways: copied into stash's own folder, or a linked folder whose files stay where they are.
// Used on the first-visit setup screen and in the Storage window.
export function StorageSettings() {
  const { supported, folder, access, source, sourceAccess } = useFolder();
  const { state, actions } = useStore();
  const used = state.tracks.reduce((n, t) => n + (t.fileId ? t.size : 0), 0);
  const linked = state.tracks.filter((t) => t.linked && !t.linked.missing);
  const linkedSize = linked.reduce((n, t) => n + t.size, 0);
  const reading = linked.some((t) => t.linked && !t.linked.analyzed);

  if (!supported)
    return <p className="text-sm text-fg-muted">This browser can't save to a folder on your computer, so stash keeps your sounds inside it. Open stash in Chrome or Edge to pick a folder.</p>;

  return (
    <div className="flex flex-col gap-4">
      <section className="flex flex-col gap-2">
        <p className="text-2xs font-medium uppercase text-fg-muted">Copied into stash</p>
        <div className="flex items-center gap-3 rounded-md border border-line px-4 py-3">
          <FolderIcon size="1.25rem" className="shrink-0 text-fg-muted" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-base">{folder ? folder.place : "Inside the browser"}</p>
            <p className="text-xs text-fg-muted">
              {!folder ? "Pick a folder to keep your sounds on your computer." : access === "granted" ? "Your sounds are saved in this folder." : "stash needs your OK to open it again."}
            </p>
          </div>
          {folder && access !== "granted" && (
            <Button onClick={allowFolder} className="h-8 px-3.5 text-sm">
              Allow
            </Button>
          )}
          <Button variant="secondary" onClick={actions.chooseFolder} className="h-8 px-3.5 text-sm">
            {folder ? "Change" : "Choose folder"}
          </Button>
        </div>
        {folder && <Limit used={used} limit={folder.limit} />}
      </section>

      <section className="flex flex-col gap-2">
        <p className="text-2xs font-medium uppercase text-fg-muted">Linked folder · no copies</p>
        <div className="flex items-center gap-3 rounded-md border border-line px-4 py-3">
          <FolderOpenIcon size="1.25rem" className="shrink-0 text-fg-muted" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-base">{source ? source.place : "Not linked"}</p>
            <p className="text-xs text-fg-muted">
              {!source
                ? "Use a folder you already have: stash reads its audio files where they are, and never copies, renames or deletes them."
                : sourceAccess !== "granted"
                  ? "stash needs your OK to read it again — Allow picks the folder again (read-only)."
                  : `${files(linked.length)} · ${formatBytes(linkedSize)} stay in this folder${reading ? " · reading BPM and key in the background" : ""}.`}
            </p>
          </div>
          {source && sourceAccess !== "granted" && (
            <Button onClick={allowLinkedFolder} className="h-8 px-3.5 text-sm">
              Allow
            </Button>
          )}
          {source && sourceAccess === "granted" && (
            <Button variant="secondary" onClick={actions.rescanFolder} className="h-8 px-3.5 text-sm">
              Rescan
            </Button>
          )}
          <Button variant="secondary" onClick={actions.linkFolder} className="h-8 px-3.5 text-sm">
            {source ? "Change" : "Link folder"}
          </Button>
        </div>
      </section>
    </div>
  );
}

function Limit({ used, limit }: { used: number; limit: number }) {
  const id = useId();
  const [gb, setGb] = useState(String(Math.round(limit / 1e9)));
  const n = Number(gb);
  const valid = Number.isInteger(n) && n >= 1 && n <= 100_000;
  const save = () => {
    if (valid && n * 1e9 !== limit) setFolderLimit(n * 1e9).then(() => toast(`Space limit set to ${n} GB`));
  };
  return (
    <div className="rounded-md border border-line px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={id} className="text-base">
          Space limit
        </label>
        <span className="flex items-center gap-2">
          <input
            id={id}
            inputMode="numeric"
            value={gb}
            onChange={(e) => setGb(e.target.value.replace(/\D/g, ""))}
            onBlur={save}
            onKeyDown={(e) => e.key === "Enter" && save()}
            aria-invalid={!valid}
            className="h-8 w-20 rounded-sm bg-surface-2 px-2.5 text-right text-base tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-accent/40 aria-invalid:ring-2 aria-invalid:ring-danger/60"
          />
          <span className="text-sm text-fg-muted">GB</span>
        </span>
      </div>
      <ProgressBar value={Math.max(Math.min(used / limit, 1), 0.02)} max={1} label="Space used in your stash folder" className="mt-3" />
      <p className="mt-1.5 text-xs text-fg-muted">
        {valid ? `${formatBytes(used)} used of ${formatBytes(limit)}. Keep it below the free space on your disk.` : "Use a whole number of GB, from 1 up."}
      </p>
    </div>
  );
}
