// Reading a folder the user already has: stash lists the audio files in it and points at them where they are.
// Nothing is copied, renamed or deleted; the folder is only ever read.
import { isArchive, isAudio } from "./audio";
import { linkedUsable } from "./folder";

// One audio file found in the linked folder. `path` is relative to that folder, with "/" between folders.
export type LinkedFile = { path: string; name: string; size: number; modified: number };
export type ScanResult = { files: LinkedFile[]; skipped: number };

// Walks the linked folder (and the folders inside it) and lists the audio files.
// Hidden files and folders (".DS_Store", ".git"…) are left alone; archives are counted, not opened.
export async function scanLinkedFolder(onFound?: (count: number) => void): Promise<ScanResult> {
  const root = linkedUsable();
  if (!root) throw new Error("stash needs your OK to read the linked folder. Press Allow in Storage — it asks you to pick the folder again and only reads it.");
  const files: LinkedFile[] = [];
  let skipped = 0;

  async function walk(dir: FileSystemDirectoryHandle, prefix: string) {
    for await (const entry of dir.values()) {
      if (entry.name.startsWith(".")) continue;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.kind === "directory") {
        await walk(entry as FileSystemDirectoryHandle, path);
        continue;
      }
      if (isArchive(entry.name)) {
        skipped++;
        continue;
      }
      if (!isAudio(entry.name)) continue;
      try {
        // only the details (size, date) are read here; the audio itself stays on disk until it is needed
        const file = await (entry as FileSystemFileHandle).getFile();
        files.push({ path, name: entry.name, size: file.size, modified: file.lastModified });
        if (files.length % 250 === 0) onFound?.(files.length);
      } catch {
        // the file vanished while the folder was being read: skip it
      }
    }
  }

  await walk(root, "");
  onFound?.(files.length);
  return { files, skipped };
}
