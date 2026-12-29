import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { player } from "../player/player";
import { playSound } from "../ui/sound";
import { progressToast, toast } from "../ui/Toast";
import { getProfile } from "./profile";
import { analyzeFile, audioBlob, downloadTrack, extOf, fileName, isKitFile, isSupported, parseName, saveBlob } from "./audio";
import { clearFiles, deleteFile, loadState, putFile, saveState } from "./db";
import {
  chooseFolder as pickFolder,
  chooseLinkedFolder,
  clearLinkedFolder,
  exportToFolder,
  folderLimit,
  linkedUsable,
  readLinkedFile,
  removeAllFiles,
  removeFile,
  saveFile,
} from "./folder";
import { scanLinkedFolder, type LinkedFile } from "./link";
import { dayKey, emptyState, migrate } from "./seed";
import { playable, type Folder, type LibraryState, type Playlist, type Track } from "./types";
import { uniqueNames, zip } from "./zip";
import { descendants, pathOf } from "./tree";

const uid = () => crypto.randomUUID().slice(0, 8);

// Cover art: any image the browser can show (JPG, PNG, WebP, AVIF, SVG…), scaled to fit 1024 px, stored as WebP.
// GIFs are stored as they are, so they keep moving (redrawn on a canvas only the first frame would survive).
export async function shrinkImage(file: Blob, max = 1024): Promise<Blob> {
  if (!file.type.startsWith("image/")) throw new Error("Pick an image file (JPG, PNG, WebP, GIF, AVIF or SVG).");
  if (file.type === "image/gif" && file.size > 20e6) throw new Error("GIFs can be up to 20 MB.");
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode().catch(() => {
      throw new Error("This image can't be opened.");
    });
    if (file.type === "image/gif") return file;
    const w = img.naturalWidth || max;
    const h = img.naturalHeight || max;
    const k = Math.min(1, max / Math.max(w, h));
    const canvas = Object.assign(document.createElement("canvas"), { width: Math.round(w * k), height: Math.round(h * k) });
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("encode failed"))), "image/webp", 0.9));
  } finally {
    URL.revokeObjectURL(url);
  }
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
export const ARTIST = "Unknown";

function useLibraryActions(update: (fn: (s: LibraryState) => LibraryState) => void, get: () => LibraryState) {
  // one background pass over the linked folder at a time (reading BPM, key and waveform from the originals)
  const analyzing = useRef(false);
  return useMemo(() => {
    const patchTracks = (ids: string[], patch: (t: Track) => Partial<Track>) => {
      const set = new Set(ids); // a selection can be thousands of tracks; a set keeps the pass linear
      return update((s) => ({ ...s, tracks: s.tracks.map((t) => (set.has(t.id) ? { ...t, ...patch(t) } : t)) }));
    };
    const bump = (n = 1) => update((s) => ({ ...s, activity: { ...s.activity, [dayKey(Date.now())]: (s.activity[dayKey(Date.now())] ?? 0) + n } }));
    const title = (id: string) => get().tracks.find((t) => t.id === id)?.title ?? "Item";

    // Fits a folder scan into the library: new files become linked tracks, changed files are read again,
    // and linked tracks whose file is gone go to the Trash (their library entry only, never the file).
    // A file that is back on disk brings its track back from the Trash; tracks the user trashed stay there.
    const applyLinkedScan = (files: LinkedFile[]) => {
      const before = new Map<string, Track>();
      for (const t of get().tracks) if (t.linked) before.set(t.linked.path, t);
      const onDisk = new Set(files.map((f) => f.path));
      const profile = getProfile();
      let stats = { added: 0, changed: 0, missing: 0 };
      update((cur) => {
        const folders = [...cur.folders];
        // each top-level folder in the linked folder becomes a collection ("Drums", "Loops"…)
        // subfolders under it are nested collections using parentId (e.g. "Drums/808s")
        // folders with .nfo files get auto-detected pack metadata
        const parseNfoFile = async (content: string) => {
          try {
            const lines = content.split(/\r?\n/);
            const metadata: { [key: string]: string } = {};
            
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed || trimmed.startsWith('//')) continue;
              
              const colonIndex = trimmed.indexOf(':');
              if (colonIndex > 0) {
                const key = trimmed.substring(0, colonIndex).toLowerCase().trim();
                const value = trimmed.substring(colonIndex + 1).trim();
                if (key && value) {
                  metadata[key] = value;
                }
              }
            }
            
            return metadata;
          } catch (e) {
            console.error('Error parsing .nfo file:', e);
            return null;
          }
        };
        
        const readFolderNfoFile = async (dir: FileSystemDirectoryHandle): Promise<{ kind?: string; genre?: string; bpm?: number } | null> => {
          try {
            for await (const entry of dir.values()) {
              if (entry.kind === 'file' && entry.name.toLowerCase().endsWith('.nfo')) {
                try {
                  const file = await entry.getFile();
                  const content = await file.text();
                  const metadata = await parseNfoFile(content);
                  
                  if (metadata) {
                    return {
                      kind: metadata.kind || metadata.genre || undefined,
                      genre: metadata.genre || undefined,
                      bpm: metadata.bpm ? parseFloat(metadata.bpm) : undefined,
                    };
                  }
                } catch (e) {
                  console.error(`Error reading .nfo file in folder ${dir.name}:`, e);
                }
              }
            }
          } catch (e) {
            console.error(`Error reading folder contents for .nfo file detection:`, e);
          }
          return null;
        };
        
        const folderFor = (path: string): string | null => {
          const slash = path.indexOf("/");
          if (slash < 0) return null;
          const top = path.slice(0, slash);
          // check if there's a second level (e.g. "FL Drums/808s/Kick.wav")
          const secondSlash = path.indexOf("/", slash + 1);
          if (secondSlash < 0) {
            // single level: "FL Drums/Kick.wav" → collection "FL Drums"
            let f = folders.find((x) => x.linked === top);
            if (!f) {
              // ensure a folder exists before doing async nfo read
              f = { id: uid(), name: top, createdAt: Date.now(), linked: top };
              folders.push(f);
              // Check for .nfo file to get pack metadata (fire-and-forget)
              const root = linkedUsable();
              if (root) {
                const folderRef: Folder = f;
                (async () => {
                  for await (const entry of root.values()) {
                    if (entry.kind === 'directory' && entry.name === top) {
                      const dir = entry as FileSystemDirectoryHandle;
                      const nfoData = await readFolderNfoFile(dir);
                      if (nfoData) {
                        update((s) => ({ ...s, folders: s.folders.map((x) => x.id === folderRef.id ? { ...folderRef, pack: { kind: nfoData.kind || folderRef.name } } : x) }));
                      }
                    }
                  }
                })();
              }
            }
            return f.id;
          } else {
            // nested: "FL Drums/808s/Kick.wav" → collection "FL Drums" with sub "808s"
            const sub = path.slice(slash + 1, secondSlash);
            let f = folders.find((x) => x.linked === top && !x.parentId);
            if (!f) {
              // ensure a folder exists before doing async nfo read
              f = { id: uid(), name: top, createdAt: Date.now(), linked: top };
              folders.push(f);
              // Check for .nfo file to get pack metadata (fire-and-forget)
              const root = linkedUsable();
              if (root) {
                const folderRef: Folder = f;
                (async () => {
                  for await (const entry of root.values()) {
                    if (entry.kind === 'directory' && entry.name === top) {
                      const dir = entry as FileSystemDirectoryHandle;
                      const nfoData = await readFolderNfoFile(dir);
                      if (nfoData) {
                        update((s) => ({ ...s, folders: s.folders.map((x) => x.id === folderRef.id ? { ...folderRef, pack: { kind: nfoData.kind || folderRef.name } } : x) }));
                      }
                    }
                  }
                })();
              }
            }
            const root = linkedUsable();
            // nfo metadata for the parent top-level folder (fire-and-forget)
            if (!f.pack && root) {
              const folderRef: Folder = f;
              (async () => {
                for await (const entry of root.values()) {
                  if (entry.kind === 'directory' && entry.name === top) {
                    const dir = entry as FileSystemDirectoryHandle;
                    const nfoData = await readFolderNfoFile(dir);
                    if (nfoData) {
                      update((s) => ({ ...s, folders: s.folders.map((x) => x.id === folderRef.id ? { ...x, pack: { kind: nfoData.kind || folderRef.name } } : x) }));
                    }
                    break;
                  }
                }
              })();
            }
            let sf = f.subfolders?.find((x) => x.name === sub);
            if (!sf) {
              sf = { id: uid(), name: sub, createdAt: Date.now(), linked: top, parentId: f.id };
              (f.subfolders = f.subfolders ?? []).push(sf);
              // nfo metadata for the new subfolder (fire-and-forget)
              if (root) {
                const parentRef: Folder = f;
                const subRef: Folder = sf;
                (async () => {
                  for await (const entry of root.values()) {
                    if (entry.kind === 'directory' && entry.name === top) {
                      const dir = entry as FileSystemDirectoryHandle;
                      try {
                        const subDir = await dir.getDirectoryHandle(sub);
                        const nfoData = await readFolderNfoFile(subDir);
                        if (nfoData) {
                          update((s) => ({
                            ...s,
                            folders: s.folders.map((x) =>
                              x.id === parentRef.id
                                ? {
                                    ...x,
                                    subfolders: (x.subfolders ?? []).map((subItem) =>
                                      subItem.id === subRef.id
                                        ? { ...subItem, pack: { kind: nfoData.kind || subRef.name } }
                                        : subItem
                                    ),
                                  }
                                : x
                            ),
                          }));
                        }
                      } catch { /* subfolder may not exist yet on disk */ }
                      break;
                    }
                  }
                })();
              }
            }
            return sf.id;
          }
        };
        const added: Track[] = [];
        const patches = new Map<string, Partial<Track>>();
        let changed = 0;
        for (const f of files) {
          const old = before.get(f.path);
          if (!old) {
            const meta = parseName(f.name);
            const ext = extOf(f.name);
              added.push({
                id: uid(),
                title: meta.title,
                artist: profile?.name || ARTIST,
                type: "sample",
                tags: [],
                key: meta.key,
                bpm: meta.bpm,
                duration: 0,
                format: ext === "aif" ? "AIFF" : ext.toUpperCase(),
                size: f.size,
                addedAt: Date.now(),
                peaks: [],
                folderId: folderFor(f.path),
                starred: false,
                trashedAt: null,
                fileId: null,
                linked: { path: f.path, modified: f.modified, analyzed: false },
              });
            continue;
          }
          const link = old.linked!;
          const patch: Partial<Track> = {};
          if (old.size !== f.size || link.modified !== f.modified) {
            // the file changed on disk: read its length, BPM and key again
            patch.size = f.size;
            patch.peaks = [];
            patch.linked = { ...link, modified: f.modified, analyzed: false, missing: false };
            // a file that was gone and is back (perhaps edited while away) leaves the Trash again
            if (link.missing) patch.trashedAt = null;
            changed++;
          } else if (link.missing) {
            patch.trashedAt = null;
            patch.linked = { ...link, missing: false };
          }
          if (Object.keys(patch).length) patches.set(old.id, patch);
        }
        let missing = 0;
        for (const t of cur.tracks) {
          if (!t.linked || onDisk.has(t.linked.path)) continue;
          const patch: Partial<Track> = {};
          if (!t.trashedAt) {
            patch.trashedAt = Date.now();
            missing++;
          }
          if (!t.linked.missing) patch.linked = { ...t.linked, missing: true };
          if (Object.keys(patch).length) patches.set(t.id, { ...patches.get(t.id), ...patch });
        }
        stats = { added: added.length, changed, missing };
        return {
          ...cur,
          folders,
          tracks: [...added, ...cur.tracks.map((t) => (patches.has(t.id) ? { ...t, ...patches.get(t.id) } : t))],
        };
      });
      return stats;
    };

    // Reads length, BPM, key and waveform for linked tracks that haven't been read yet (or changed on disk).
    // The originals are only read; nothing is written to the linked folder. One file at a time, the page gets
    // the CPU back between files, and results are written to the library in batches, so a folder with tens of
    // thousands of files stays readable while the pass runs. Stops when access is missing, resumes on the
    // next call (after Allow, or on the next launch).
    const analyzeLinked = async () => {
      if (analyzing.current) return;
      if (!linkedUsable()) return;
      // snapshot of the work; a rescan can add or change entries while this pass runs
      const queue = get().tracks.filter((t) => t.linked && !t.linked.analyzed && !t.linked.missing);
      if (!queue.length) return;
      analyzing.current = true;
      const patches = new Map<string, { path: string; modified: number; patch: Partial<Track> }>();
      const flush = () => {
        if (!patches.size) return;
        // snapshot the batch before clearing: the updater below runs later, when React commits,
        // and must read the data it was handed, not a live map that keeps changing underneath it
        const byId = new Map(patches);
        patches.clear();
        update((s) => ({
          ...s,
          tracks: s.tracks.map((t) => {
            const rec = byId.get(t.id);
            if (!rec) return t;
            // only touch the track if it is still there, still linked to the same version of the file
            const cur = t.linked;
            if (cur && (cur.path !== rec.path || cur.modified !== rec.modified)) return t;
            return { ...t, ...rec.patch };
          }),
        }));
      };
      let progress = progressToast.open("Reading BPM, key and waveform");
      let done = 0;
      const total = queue.length;
      try {
        for (const t of queue) {
          if (!linkedUsable()) break; // access lost: the pass picks up again after Allow
          const link = t.linked!;
          let patch: Partial<Track>;
          try {
            const file = await readLinkedFile(link.path);
            if (!file) {
              patch = { trashedAt: Date.now(), linked: { ...link, missing: true } };
            } else {
              const analysis = await analyzeFile(file);
              const meta = parseName(file.name);
              const audio = playable(analysis);
              patch = {
                ...analysis,
                // as with an upload: a BPM or key written in the file name wins over what the audio suggests
                key: audio ? meta.key || analysis.key : "",
                bpm: audio ? (meta.bpm ?? analysis.bpm) : null,
                // keep the scanned date, so the next scan doesn't treat the file as changed
                linked: { ...link, analyzed: true },
              };
            }
          } catch {
            // unreadable file or a codec this browser can't decode: keep the entry, don't retry it every launch
            patch = { linked: { ...link, analyzed: true } };
          }
          done++;
          patches.set(t.id, { path: link.path, modified: link.modified, patch });
          if (done % 25 === 0 || done === total) {
            flush();
            progressToast.set(progress, done / total, `${done} of ${total} · ${t.title}`);
            // don't rely on the debounced library save mid-pass: checkpoint progress every 500 files
            // (the state being saved is at most one batch old; the finally below saves the rest)
            if (done % 500 === 0) void saveState(get()).catch(() => undefined);
          }
          // let the page breathe between files (scroll, typing, other tabs)
          await new Promise((r) => setTimeout(r, 0));
        }
        flush();
      } finally {
        analyzing.current = false;
        progressToast.set(progress, 1, "Done");
        setTimeout(() => progressToast.close(progress), 800);
        // keep what this pass read: the debounced save may still be waiting out its ten-second
        // window, and the last flush is not in get() until React has committed — give it two ticks
        await new Promise((r) => setTimeout(r, 0));
        await new Promise((r) => setTimeout(r, 0));
        void saveState(get()).catch(() => undefined);
        // a rescan may have added work while this pass was running
        if (linkedUsable() && get().tracks.some((t) => t.linked && !t.linked.analyzed && !t.linked.missing)) setTimeout(() => void analyzeLinked(), 100);
      }
    };

    const actions = {
      bump,

      updateTrack: (id: string, patch: Partial<Track>) => patchTracks([id], () => patch),
      updateTracks: (ids: string[], patch: Partial<Track>) => {
        return update((s) => ({
          ...s,
          tracks: s.tracks.map((t) => {
            if (ids.includes(t.id)) return { ...t, ...patch };
            return t;
          })
        }));
      },
      setStarred: (ids: string[], starred: boolean) => {
        patchTracks(ids, () => ({ starred }));
        if (ids.length > 1) toast(starred ? `Starred ${plural(ids.length, "item")}` : `Unstarred ${plural(ids.length, "item")}`);
      },
      toggleStar: (id: string) => patchTracks([id], (t) => ({ starred: !t.starred })),

      trash: (ids: string[]) => {
        const name = ids.length === 1 ? `“${title(ids[0])}”` : plural(ids.length, "item");
        patchTracks(ids, () => ({ trashedAt: Date.now() }));
        toast(`Moved ${name} to Trash`, { action: { label: "Undo", onClick: () => actions.restore(ids, true) } });
      },
      restore: (ids: string[], quiet = false) => {
        patchTracks(ids, () => ({ trashedAt: null }));
        if (!quiet) toast(`Restored ${plural(ids.length, "item")}`);
      },
      destroy: async (ids: string[]) => {
        const gone = get().tracks.filter((t) => ids.includes(t.id));
        // the sound itself may be in the user's folder; covers always stay in the browser
        const files = gone.map((t) => t.fileId).filter((f): f is string => !!f);
        const covers = gone.map((t) => t.coverId).filter((f): f is string => !!f);
        player.forget(ids);
        update((s) => ({
          ...s,
          tracks: s.tracks.filter((t) => !ids.includes(t.id)),
          playlists: s.playlists.map((p) => ({ ...p, trackIds: p.trackIds.filter((id) => !ids.includes(id)) })),
        }));
        await Promise.all([...files.map(removeFile), ...covers.map(deleteFile)]).catch(() => toast("Some files could not be removed from this device", { type: "error" }));
        toast(`Deleted ${plural(ids.length, "item")} permanently`);
      },
      emptyTrash: () => {
        const ids = get().tracks.filter((t) => t.trashedAt).map((t) => t.id);
        if (ids.length) actions.destroy(ids);
      },

      move: (ids: string[], folderId: string | null) => {
        patchTracks(ids, () => ({ folderId }));
        // a folder made a moment ago (New folder…, Make a pack) isn't in get() until the next render
        const folder = get().folders.find((f) => f.id === folderId);
        toast(folder ? `Moved ${plural(ids.length, "item")} to ${folder.name}` : folderId ? `Moved ${plural(ids.length, "item")}` : `Removed ${plural(ids.length, "item")} from folder`);
      },

      createFolder: (name: string, pack?: Folder["pack"], parentId?: string): string => {
        const id = uid();
        update((s) => ({ ...s, folders: [...s.folders, { id, name, createdAt: Date.now(), ...(pack && { pack }), ...(parentId && { parentId }) } satisfies Folder] }));
        toast(`${pack ? "Pack" : "Folder"} “${name}” created`);
        return id;
      },
      updateFolder: (id: string, patch: Partial<Folder>) => update((s) => ({ ...s, folders: s.folders.map((f) => (f.id === id ? { ...f, ...patch } : f)) })),
      // Its subfolders go too. Items move up: a subfolder's to its parent (they stay in the pack), the rest to the Library.
      deleteFolder: (id: string) => {
        const s0 = get();
        const folder = s0.folders.find((f) => f.id === id);
        const gone = descendants(s0.folders, id);
        const parent = s0.folders.find((f) => f.id === folder?.parentId);
        update((s) => ({
          ...s,
          folders: s.folders.filter((f) => !gone.includes(f.id)),
          tracks: s.tracks.map((t) => (t.folderId && gone.includes(t.folderId) ? { ...t, folderId: parent?.id ?? null } : t)),
        }));
        for (const f of s0.folders) if (gone.includes(f.id) && f.coverId) deleteFile(f.coverId).catch(() => undefined);
        toast(`${folder?.pack ? "Pack" : "Folder"} “${folder?.name}” deleted`, { description: parent ? `Its items are now in “${parent.name}”.` : "Its items are still in your Library." });
      },
      // A pack leaves stash arranged as it is inside: subfolders stay folders ("808s/Boom.wav").
      // `as`: a ZIP download, a real folder on the computer, or a RAR made by the user's own WinRAR (desktop app only).
      exportPack: async (id: string, as: "zip" | "folder" | "rar" = "zip") => {
        const s = get();
        const pack = s.folders.find((f) => f.id === id);
        const inside = descendants(s.folders, id);
        const items = s.tracks.filter((t) => t.folderId && inside.includes(t.folderId) && !t.trashedAt);
        if (!pack) return;
        if (!items.length) return toast("This pack is empty", { description: "Add sounds to it first." });
        // a "/" inside a name doesn't make a folder
        const entry = (t: Track) => [...pathOf(s.folders, t.folderId).slice(1).map((f) => f.name), fileName(t)].map((n) => n.replace(/\//g, "-")).join("/");
        const names = uniqueNames(items.map(entry));
        try {
          const files = await Promise.all(items.map(async (t, i) => ({ name: names[i], blob: await audioBlob(t) })));
          if (as === "zip") saveBlob(await zip(files), `${pack.name}.zip`);
          else if (as === "folder") {
            const made = await exportToFolder(pack.name, files);
            return toast(`Exported “${pack.name}”`, { description: `${plural(items.length, "file")} in the folder “${made}”.` });
          } else if (!(await window.stashWindow!.saveRar(pack.name, await Promise.all(files.map(async (f) => ({ path: f.name, data: await f.blob.arrayBuffer() })))))) return;
          toast(`Exported “${pack.name}”`, { description: `${plural(items.length, "file")} in a ${as.toUpperCase()}.` });
        } catch (e) {
          if ((e as Error).name === "AbortError") return; // the folder picker was closed
          toast(`Couldn't export “${pack.name}”`, { description: (e as Error).message, type: "error" });
        }
      },

      createPlaylist: (name: string, trackIds: string[] = []): string => {
        const id = uid();
        update((s) => ({ ...s, playlists: [...s.playlists, { id, name, icon: "waveform", trackIds, createdAt: Date.now() } satisfies Playlist] }));
        toast(`Playlist “${name}” created`);
        return id;
      },
      renamePlaylist: (id: string, name: string) => update((s) => ({ ...s, playlists: s.playlists.map((p) => (p.id === id ? { ...p, name } : p)) })),
      deletePlaylist: (id: string) => {
        const playlist = get().playlists.find((p) => p.id === id);
        update((s) => ({ ...s, playlists: s.playlists.filter((p) => p.id !== id) }));
        if (playlist?.coverId) deleteFile(playlist.coverId).catch(() => undefined);
        toast(`Playlist “${playlist?.name}” deleted`);
      },
      addToPlaylist: (playlistId: string, ids: string[]) => {
        const p = get().playlists.find((x) => x.id === playlistId);
        if (!p) return;
        const fresh = ids.filter((id) => !p.trackIds.includes(id));
        update((s) => ({ ...s, playlists: s.playlists.map((x) => (x.id === playlistId ? { ...x, trackIds: [...x.trackIds, ...fresh] } : x)) }));
        toast(fresh.length ? `Added ${plural(fresh.length, "item")} to ${p.name}` : `Already in ${p.name}`);
      },
      removeFromPlaylist: (playlistId: string, ids: string[]) =>
        update((s) => ({ ...s, playlists: s.playlists.map((p) => (p.id === playlistId ? { ...p, trackIds: p.trackIds.filter((id) => !ids.includes(id)) } : p)) })),


      download: async (ids: string[]) => {
        for (const t of get().tracks.filter((x) => ids.includes(x.id))) {
          await downloadTrack(t).catch((e: Error) => toast(`Couldn't download “${t.title}”`, { description: e.message, type: "error" }));
        }
      },

      // null removes the custom cover (back to the generated one)
      setCover: async (kind: "track" | "folder" | "playlist", id: string, file: File | null) => {
        const s0 = get();
        const old = (kind === "track" ? s0.tracks : kind === "folder" ? s0.folders : s0.playlists).find((x) => x.id === id)?.coverId;
        let coverId: string | null = null;
        if (file) {
          try {
            const blob = await shrinkImage(file);
            coverId = uid();
            await putFile(coverId, blob);
          } catch (e) {
            toast("Couldn't use that image", { description: (e as Error).message, type: "error" });
            return;
          }
        }
        const swap = <T extends { id: string }>(xs: T[]) => xs.map((x) => (x.id === id ? { ...x, coverId } : x));
        update((s) => (kind === "track" ? { ...s, tracks: swap(s.tracks) } : kind === "folder" ? { ...s, folders: swap(s.folders) } : { ...s, playlists: swap(s.playlists) }));
        if (old) deleteFile(old).catch(() => undefined);
        toast(file ? "Cover updated" : "Cover removed");
      },

      // `as` is what the user said the audio is; `intoPack` also keeps MIDI and synth presets
      // `playlistId`: dropped on a playlist page, so the new items join that playlist too
      upload: async (files: File[], folderId: string | null = null, as?: "track" | "sample", intoPack = false, playlistId?: string) => {
        const ok = files.filter((f) => (intoPack ? isKitFile(f.name) : isSupported(f.name)));
        const skipped = files.length - ok.length;
        if (skipped)
          toast(`Skipped ${plural(skipped, "file")}`, {
            description: intoPack ? "Packs take audio, MIDI and synth presets." : "Only audio (WAV, MP3, FLAC, AIFF, OGG, M4A) and ZIP/RAR packs. MIDI and presets go in a pack.",
          });
        if (!ok.length) return;
        // without this the browser may clear the library when the disk runs low
        navigator.storage?.persist?.().catch(() => undefined);
        const progress = progressToast.open(`Uploading ${plural(ok.length, "file")}`);
        // the space limit the user set for their stash folder (none while files live in the browser)
        const limit = folderLimit();
        let used = get().tracks.reduce((n, t) => n + (t.fileId ? t.size : 0), 0);
        const added: string[] = [];
        let full = 0;
        for (const file of ok) {
          if (limit && used + file.size > limit) {
            full++;
            progressToast.set(progress, (ok.indexOf(file) + 1) / ok.length, file.name);
            continue;
          }
          try {
            const analysis = await analyzeFile(file);
            const id = uid();
            try {
              await saveFile(id, file);
            } catch (e) {
              toast(`Couldn't save “${file.name}”`, { description: (e as Error).message, type: "error" });
              progressToast.set(progress, (ok.indexOf(file) + 1) / ok.length, file.name);
              continue;
            }
            used += file.size;
            const meta = parseName(file.name);
            const audio = playable(analysis);
            const track: Track = {
              id,
              ...analysis,
              type: audio && as ? as : analysis.type,
              title: meta.title,
              artist: getProfile()?.name || ARTIST,
              tags: [],
              // a BPM or key written in the file name wins over what the audio suggests
              key: audio ? meta.key || analysis.key : "",
              bpm: audio ? (meta.bpm ?? analysis.bpm) : null,
              size: file.size,
              addedAt: Date.now(),
              folderId,
              starred: false,
              trashedAt: null,
              fileId: id,
            };
            update((s) => ({ ...s, tracks: [track, ...s.tracks] }));
            added.push(id);
          } catch {
            toast(`Couldn't read “${file.name}”`, { description: "The file may be damaged or in an unsupported format.", type: "error" });
          }
          progressToast.set(progress, (ok.indexOf(file) + 1) / ok.length, file.name);
        }
        setTimeout(() => progressToast.close(progress), 600);
        if (full)
          toast(`${plural(full, "file")} didn't fit`, { description: `Your stash folder is limited to ${Math.round(limit! / 1e9)} GB. Raise the limit in Storage.`, type: "error" });
        if (added.length) {
          const playlist = playlistId && get().playlists.find((p) => p.id === playlistId);
          if (playlist) update((s) => ({ ...s, playlists: s.playlists.map((p) => (p.id === playlist.id ? { ...p, trackIds: [...p.trackIds, ...added] } : p)) }));
          toast(`Uploaded ${plural(added.length, "file")}`, playlist ? { description: `Added to ${playlist.name}.` } : undefined);
          playSound("success");
          bump(added.length);
        }
      },

      // pick or change the folder on this computer; the sounds already here move into it
      chooseFolder: async () => {
        const files = get()
          .tracks.filter((t) => t.fileId)
          .map((t) => ({ id: t.fileId!, name: fileName(t) }));
        let progress: string | null = null;
        try {
          await pickFolder(files, (n, total) => {
            progress ??= progressToast.open(`Moving ${plural(total, "file")} to your folder`);
            progressToast.set(progress, n / total);
          });
          toast("Folder ready", { description: "Your sounds are saved there from now on." });
        } catch (e) {
          // closing the picker isn't an error
          if ((e as Error).name !== "AbortError") toast("Couldn't use that folder", { description: (e as Error).message, type: "error" });
        } finally {
          const progressId = progress;
          if (progressId) setTimeout(() => progressToast.close(progressId), 600);
        }
      },

      // Pick a folder the user already has and show its audio files in place: nothing is copied or renamed.
      linkFolder: async () => {
        let progress: string | null = null;
        try {
          // the picker must be the first await (browsers only open it straight from a click)
          const source = await chooseLinkedFolder();
          const { files, skipped } = await scanLinkedFolder((n) => {
            progress ??= progressToast.open("Scanning your folder");
            progressToast.set(progress, 0.95 * (1 - 1 / (1 + n / 1500)), `${n.toLocaleString()} audio files found…`);
          });
          const progressId = progress;
          if (progressId) setTimeout(() => progressToast.close(progressId), 400);
          progress = null;
          const stats = applyLinkedScan(files);
          const bytes = files.reduce((n, f) => n + f.size, 0);
          const size = bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
          toast(`Linked “${source.place}”`, {
            description:
              `${plural(files.length, "file")} (${size}) stay where they are, no copies made.` +
              (skipped ? ` ${plural(skipped, "archive")} skipped.` : "") +
              (stats.missing ? ` ${plural(stats.missing, "missing file")} moved to Trash.` : ""),
          });
        } catch (e) {
          if ((e as Error).name !== "AbortError") toast("Couldn't link that folder", { description: (e as Error).message, type: "error" });
        } finally {
          const progressId = progress;
          if (progressId) setTimeout(() => progressToast.close(progressId), 400);
        }
      },

      // Look through the linked folder again: new files join the library, changed ones are read again,
      // and files that are gone leave the library (they go to the Trash; nothing on disk is touched).
      rescanFolder: async () => {
        let progress: string | null = null;
        try {
          if (!linkedUsable()) await chooseLinkedFolder();
          const { files, skipped } = await scanLinkedFolder((n) => {
            progress ??= progressToast.open("Scanning your folder");
            progressToast.set(progress, 0.95 * (1 - 1 / (1 + n / 1500)), `${n.toLocaleString()} audio files found…`);
          });
          const stats = applyLinkedScan(files);
          const progressId = progress;
          if (progressId) setTimeout(() => progressToast.close(progressId), 400);
          update((s) => ({ ...s, lastScanTimestamp: Date.now() }));
          const bits = [
            `${plural(files.length, "file")} in the folder`,
            stats.added ? `${stats.added} new` : "",
            stats.changed ? `${stats.changed} changed` : "",
            stats.missing ? `${stats.missing} gone (moved to Trash)` : "",
            skipped ? `${skipped} archive${skipped === 1 ? "" : "s"} skipped` : "",
          ].filter(Boolean);
          toast("Linked folder rescanned", { description: bits.join(" · ") });
        } catch (e) {
          if ((e as Error).name !== "AbortError") toast("Couldn't rescan the folder", { description: (e as Error).message, type: "error" });
        } finally {
          const progressId = progress;
          if (progressId) setTimeout(() => progressToast.close(progressId), 400);
        }
      },

      refreshFolder: async () => {
        let progress: string | null = null;
        try {
          if (!linkedUsable()) await chooseLinkedFolder();
          const batchSize = get().lowRamMode ? 200 : 500;
          const lastScan = get().lastScanTimestamp ?? 0;
          const { files, skipped } = await scanLinkedFolder((_n) => {
          }, batchSize);
          const newOrModified = files.filter(f => f.modified > lastScan);
          const stats = applyLinkedScan(newOrModified);
          const progressId = progress;
          if (progressId) setTimeout(() => progressToast.close(progressId), 400);
          update((s) => ({ ...s, lastScanTimestamp: Date.now() }));
          const bits = [
            `${plural(newOrModified.length, "new or changed file")} found`,
            stats.added ? `${stats.added} added` : "",
            stats.changed ? `${stats.changed} updated` : "",
            skipped ? `${skipped} archive${skipped === 1 ? "" : "s"} skipped` : "",
          ].filter(Boolean);
          toast("Linked folder refreshed", { description: bits.join(" · ") });
        } catch (e) {
          if ((e as Error).name !== "AbortError") toast("Couldn't refresh the folder", { description: (e as Error).message, type: "error" });
        } finally {
          const progressId = progress;
          if (progressId) setTimeout(() => progressToast.close(progressId), 400);
        }
      },

      analyzeLinked,

      reset: async () => {
        player.forget(get().tracks.map((t) => t.id));
        await Promise.all([clearFiles(), removeAllFiles(), clearLinkedFolder()]).catch(() => undefined);
        update(() => emptyState());
        toast("Library cleared");
      },
    };
    return actions;
  }, [update, get]);
}

export type Actions = ReturnType<typeof useLibraryActions>;
type Store = { state: LibraryState; actions: Actions };
const StoreContext = createContext<Store | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<LibraryState | null>(null);
  const ref = useRef<LibraryState | null>(null);
  ref.current = state;
  const persist = useRef(true);
  // Other open tabs: each save is sent to them, so a stale tab never overwrites newer changes.
  // shortcut: edits made in two tabs within the same ~250 ms keep only the last one; fine until the backend syncs.
  const channel = useRef<BroadcastChannel | null>(null);
  const fromOtherTab = useRef(false);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const c = new BroadcastChannel("stash");
    c.onmessage = (e: MessageEvent<LibraryState>) => {
      fromOtherTab.current = true;
      setState(e.data);
    };
    channel.current = c;
    return () => c.close();
  }, []);

  useEffect(() => {
    loadState()
      // a newer state sent by another tab while this read was running wins
      .then((saved) => setState((cur) => cur ?? (saved ? migrate(saved) : emptyState())))
      .catch(() => {
        persist.current = false;
        setState(emptyState());
        toast("This browser can't save your library", { description: "Changes will be lost when you close the tab.", type: "error", timeout: 0 });
      });
  }, []);

  // save a moment after the last change; while changes keep coming in (a long background analysis of a
  // linked folder), at most once every ten seconds — the whole library goes to disk, not every batch
  const lastSave = useRef(0);
  useEffect(() => {
    if (!state) return;
    if (fromOtherTab.current) {
      fromOtherTab.current = false; // that tab already saved and sent it
      return;
    }
    const wait = Math.max(250, 10_000 - (Date.now() - lastSave.current));
    const t = setTimeout(() => {
      if (persist.current) {
        lastSave.current = Date.now();
        saveState(state)
          .then(() => channel.current?.postMessage(state))
          .catch(() => toast("Couldn't save your last changes", { description: "Storage may be full.", type: "error" }));
      }
    }, wait);
    return () => clearTimeout(t);
  }, [state]);

  const update = useMemo(() => (fn: (s: LibraryState) => LibraryState) => setState((s) => (s ? fn(s) : s)), []);
  const get = useMemo(() => () => ref.current!, []);
  const actions = useLibraryActions(update, get);

  if (!state) return null;
  return <StoreContext.Provider value={{ state, actions }}>{children}</StoreContext.Provider>;
}

export function useStore() {
  const store = useContext(StoreContext);
  if (!store) throw new Error("useStore outside StoreProvider");
  return store;
}
