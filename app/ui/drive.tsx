"use client";

import { ChangeEvent, DragEvent, SyntheticEvent, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api, ApiError, csrfToken, formatBytes } from "@/app/lib/client-api";
import { filePresentation } from "@/app/lib/file-presentation";
import ThemeToggle from "@/app/ui/theme-toggle";
import { ArrowLeft, ArrowUp, Bot, Check, ChevronRight, Clock3, Download, File, FileImage, FileSpreadsheet, FileText, FileType2, Folder, FolderPlus, HardDrive, LayoutGrid, List, LogOut, MoreHorizontal, RefreshCw, Search, Settings2, ShieldCheck, Trash2, Upload, X } from "lucide-react";

type Folder = { id: string; name: string; parent_id?: string; updated_at?: string; deleted_at?: string };
type DriveFile = { id: string; name: string; size: number; mimeType?: string; mime_type?: string; updatedAt?: string; updated_at?: string; folder_id?: string; deleted_at?: string; downloadUrl?: string };
type FolderList = { path: Folder[]; folders: Folder[]; files: DriveFile[] };
type Library = { quota: { allocated_bytes: string; used_bytes: string }; folders: Folder[]; files: DriveFile[]; pagination?: { hasMore: boolean; nextCursor: string | null } };
type TreeFolder = Folder & { parent_id: string | null };
type Item = { kind: "file" | "folder"; id: string; name: string; file?: DriveFile; folder?: Folder };
type Modal = { type: "create" | "rename" | "move" | "copy" | "preview" | "delete" | "purge"; item?: Item } | null;
type DriveNavigation = { view: "drive" | "recent" | "trash"; rootId: string; folderId: string; search: string; searchCursor: string; previousSearchCursors: string[] };

function date(value?: string) { return value ? new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" }).format(new Date(value)) : "--"; }
const fileIcons = { pdf: FileType2, spreadsheet: FileSpreadsheet, document: FileText, text: FileText, image: FileImage, file: File };
function previewable(file: DriveFile) { const mime = file.mimeType || file.mime_type || ""; return mime === "application/pdf" || mime === "text/plain" || /^image\/(png|jpeg|gif|webp)$/.test(mime); }

export default function Drive() {
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement>(null);
  const refreshId = useRef(0);
  const [navigation, setNavigation] = useState<DriveNavigation>({ view: "drive", rootId: "", folderId: "", search: "", searchCursor: "", previousSearchCursors: [] });
  const currentNavigation = useRef(navigation);
  const currentFolderPath = useRef<{ id: string; path: Folder[] }>({ id: "", path: [] });
  const { view, rootId, folderId, search } = navigation;
  const [listing, setListing] = useState<FolderList>({ path: [], folders: [], files: [] });
  const [library, setLibrary] = useState<Library>({ quota: { allocated_bytes: "0", used_bytes: "0" }, folders: [], files: [] });
  const [trash, setTrash] = useState<{ folders: Folder[]; files: DriveFile[] }>({ folders: [], files: [] });
  const [tree, setTree] = useState<TreeFolder[]>([]);
  const [email, setEmail] = useState("");
  const [admin, setAdmin] = useState(false);
  const [modal, setModal] = useState<Modal>(null);
  const [draft, setDraft] = useState("");
  const [destination, setDestination] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [layout, setLayout] = useState<"grid" | "list">("grid");
  const modalElement = useRef<HTMLDivElement>(null);
  const modalTrigger = useRef<HTMLElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [sort, setSort] = useState<"name" | "date" | "size">("name");

  useEffect(() => {
    if (typeof window === "undefined") return;
    const timer = setTimeout(() => {
      try { if (localStorage.getItem("enderchest-file-layout") === "list") setLayout("list"); } catch { /* Storage may be disabled. */ }
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const closeMenus = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      for (const menu of document.querySelectorAll<HTMLDetailsElement>(".item-menu[open], .account-menu[open]")) {
        if (!menu.contains(event.target)) menu.open = false;
      }
    };
    document.addEventListener("pointerdown", closeMenus);
    return () => document.removeEventListener("pointerdown", closeMenus);
  }, []);

  useEffect(() => {
    if (!modal || typeof document === "undefined") return;
    const element = modalElement.current;
    if (!element) return;
    const previous = modalTrigger.current;
    const controls = () => Array.from(element.querySelectorAll<HTMLElement>('button:not(:disabled), input, select, iframe, [tabindex="0"]'));
    (element.querySelector<HTMLElement>("input") ?? controls()[0])?.focus();
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setModal(null); }
      if (event.key !== "Tab") return;
      const items = controls(), first = items[0], last = items.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    element.addEventListener("keydown", handleKey);
    return () => { element.removeEventListener("keydown", handleKey); if (previous?.isConnected) previous.focus(); };
  }, [modal]);

  function chooseLayout(next: "grid" | "list") {
    setLayout(next);
    try { if (typeof window !== "undefined") localStorage.setItem("enderchest-file-layout", next); } catch { /* The current view still works without storage. */ }
  }

  function positionMenu(event: SyntheticEvent<HTMLDetailsElement>) {
    const menu = event.currentTarget;
    if (!menu.open || typeof window === "undefined") return;
    for (const other of document.querySelectorAll<HTMLDetailsElement>(".item-menu[open]")) if (other !== menu) other.open = false;
    const panel = menu.querySelector<HTMLElement>(".popover");
    if (!panel) return;
    const bounds = menu.getBoundingClientRect();
    panel.style.left = Math.max(12, Math.min(window.innerWidth - 200, bounds.right - 188)) + "px";
    panel.style.top = Math.max(12, Math.min(window.innerHeight - panel.offsetHeight - 12, bounds.bottom + 6)) + "px";
  }

  const navigate = useCallback((change: Partial<DriveNavigation>) => {
    const resetSearchPage = change.search !== undefined || change.view !== undefined || change.folderId !== undefined;
    const next = { ...currentNavigation.current, ...(resetSearchPage ? { searchCursor: "", previousSearchCursors: [] } : {}), ...change };
    currentNavigation.current = next;
    ++refreshId.current;
    setNavigation(next);
    setListing({ path: [], folders: [], files: [] });
    setLibrary(previous => ({ ...previous, folders: [], files: [], pagination: undefined }));
    setTrash({ folders: [], files: [] });
    setLoading(true);
    setError("");
  }, []);

  const refresh = useCallback(async (clearError = true) => {
    const current = currentNavigation.current;
    if (!current.folderId) return;
    const requestId = ++refreshId.current;
    const isCurrent = () => requestId === refreshId.current && currentNavigation.current === current;
    const reportError = (err: unknown) => { if (isCurrent()) setError(err instanceof Error ? err.message : "Could not load files"); };
    setLoading(true);
    if (clearError) setError("");
    try {
      const requests = [api<Library>(`/api/library?q=${encodeURIComponent(current.search)}${current.searchCursor ? `&cursor=${encodeURIComponent(current.searchCursor)}` : ""}`)
        .then(next => { if (isCurrent()) setLibrary(next); }).catch(reportError)];
      if (current.view === "trash") {
        requests.push(api<{ folders: Folder[]; files: DriveFile[] }>("/api/trash")
          .then(next => { if (isCurrent()) setTrash(next); }).catch(reportError));
      } else if (current.view === "drive" && !current.search.trim()) {
        requests.push(api<FolderList>(`/api/folders?parentId=${encodeURIComponent(current.folderId)}`)
          .then(next => { if (isCurrent()) { currentFolderPath.current = { id: current.folderId, path: next.path }; setListing(next); } })
          .catch(err => {
            if (!isCurrent()) return;
            if (err instanceof ApiError && err.status === 404 && current.folderId !== current.rootId) {
              setListing({ path: [], folders: [], files: [] });
              navigate({ folderId: current.rootId, view: "drive", search: "" });
              setNotice("That folder is no longer available. Showing My files.");
            } else reportError(err);
          }));
      }
      await Promise.all(requests);
    } finally { if (isCurrent()) setLoading(false); }
  }, [navigate]);

  useEffect(() => {
    let active = true;
    Promise.all([api<{ user: { email: string; is_admin: boolean } | null }>("/api/auth/me"), api<Folder>("/api/folders/root")])
      .then(([me, root]) => { if (!active) return; if (!me.user) { router.push("/login"); return; } setEmail(me.user.email); setAdmin(me.user.is_admin); navigate({ rootId: root.id, folderId: root.id }); })
      .catch(err => { if (active) setError(err instanceof Error ? err.message : "Could not open drive"); });
    return () => { active = false; };
  }, [router, navigate]);

  useEffect(() => {
    const counter = refreshId;
    const timer = setTimeout(() => { if (navigation.folderId) void refresh(); }, 0);
    return () => { clearTimeout(timer); ++counter.current; };
  }, [navigation, refresh]);

  async function mutate(action: () => Promise<unknown>, message: string, removedFolder?: string) {
    setBusy(true); setError(""); setNotice("");
    try {
      await action();
      const current = currentNavigation.current;
      const removedCurrentFolder = removedFolder && current.folderId !== current.rootId && (removedFolder === current.folderId || (currentFolderPath.current.id === current.folderId && currentFolderPath.current.path.some(part => part.id === removedFolder)));
      if (removedCurrentFolder) {
        navigate({ folderId: current.rootId, view: "drive", search: "" });
      }
      setModal(null); setNotice(message);
      if (!removedCurrentFolder) await refresh();
    }
    catch (err) { setError(err instanceof Error ? err.message : "Action failed"); }
    finally { setBusy(false); }
  }

  async function uploadFiles(files: FileList | File[]) {
    if (!folderId) return;
    setBusy(true); setError(""); setNotice("");
    let uploaded = 0;
    try {
      for (const file of Array.from(files)) {
        const body = new FormData(); body.set("file", file); body.set("folderId", folderId);
        setProgress(0);
        await new Promise<void>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open("POST", "/api/upload");
          xhr.withCredentials = true;
          xhr.setRequestHeader("x-csrf-token", csrfToken());
          xhr.upload.onprogress = event => { if (event.lengthComputable) setProgress(Math.round(event.loaded / event.total * 100)); };
          xhr.onerror = () => reject(new Error("Network error during upload"));
          xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) return resolve();
            let message = "Upload failed";
            try { message = JSON.parse(xhr.responseText).error || message; } catch { /* Non-JSON gateway errors. */ }
            reject(new Error(message));
          };
          xhr.send(body);
        });
        uploaded++;
      }
      setNotice(`${uploaded} file${uploaded === 1 ? "" : "s"} uploaded`);
    } catch (err) { setError(`${uploaded} uploaded. ${err instanceof Error ? err.message : "Upload failed"}`); }
    finally { setBusy(false); setProgress(null); await refresh(false); if (fileInput.current) fileInput.current.value = ""; }
  }

  function switchView(next: typeof view) { navigate({ view: next, search: "", ...(next === "drive" ? { folderId: rootId } : {}) }); setSort(next === "recent" ? "date" : "name"); }
  function openFolder(id: string) { navigate({ view: "drive", search: "", folderId: id }); }
  function openModal(type: NonNullable<Modal>["type"], item?: Item) {
    if (typeof document !== "undefined") {
      const active = document.activeElement as HTMLElement | null;
      const menu = active?.closest<HTMLDetailsElement>("details.item-menu");
      modalTrigger.current = menu?.querySelector<HTMLElement>("summary") ?? active;
      if (menu) menu.open = false;
    }
    setModal({ type, item });
    setDraft(type === "copy" ? `Copy of ${item?.name ?? ""}` : item?.name ?? "");
    setDestination(folderId); setError("");
    if (type === "move" || type === "copy") void api<TreeFolder[]>("/api/folder-tree").then(setTree).catch(err => setError(String(err)));
  }
  function itemUrl(item: Item) { return item.kind === "file" ? `/api/files/${item.id}` : `/api/folders/${item.id}`; }
  function download(file: DriveFile) { const link = document.createElement("a"); link.href = `/api/files/${file.id}/download`; link.download = file.name; link.click(); }
  function submitModal() {
    if (!modal) return;
    const item = modal.item;
    if (modal.type === "create") return void mutate(() => api("/api/folders", { method: "POST", body: JSON.stringify({ name: draft, parentId: folderId }) }), "Folder created");
    if (!item) return;
    if (modal.type === "rename") return void mutate(() => api(itemUrl(item), { method: "PATCH", body: JSON.stringify({ name: draft }) }), "Renamed");
    if (modal.type === "move") return void mutate(() => api(itemUrl(item), { method: "PATCH", body: JSON.stringify(item.kind === "file" ? { folderId: destination } : { parentId: destination }) }), "Moved");
    if (modal.type === "copy" && item.kind === "file") return void mutate(() => api(`/api/files/${item.id}/copy`, { method: "POST", body: JSON.stringify({ name: draft, folderId: destination }) }), "File copied");
    if (modal.type === "delete") return void mutate(() => api(itemUrl(item), { method: "DELETE" }), "Moved to trash", item.kind === "folder" ? item.id : undefined);
    if (modal.type === "purge") return void mutate(() => api(`/api/trash/${item.kind}/${item.id}`, { method: "DELETE" }), "Permanently deleted");
  }
  function onDrop(event: DragEvent) { event.preventDefault(); setDragging(false); if (event.dataTransfer.files.length) void uploadFiles(event.dataTransfer.files); }
  function onFileChange(event: ChangeEvent<HTMLInputElement>) { if (event.target.files?.length) void uploadFiles(event.target.files); }

  const hasSearch = search.trim().length > 0;
  const foldersRaw = view === "trash" ? trash.folders.filter(f => f.name.toLowerCase().includes(search.toLowerCase())) : hasSearch ? library.folders : view === "drive" ? listing.folders : [];
  const filesRaw = view === "trash" ? trash.files.filter(f => f.name.toLowerCase().includes(search.toLowerCase())) : hasSearch || view === "recent" ? library.files : listing.files;
  const folders = [...foldersRaw].sort((a, b) => sort === "date" ? new Date(b.updated_at || b.deleted_at || 0).getTime() - new Date(a.updated_at || a.deleted_at || 0).getTime() : a.name.localeCompare(b.name));
  const files = [...filesRaw].sort((a, b) => sort === "name" ? a.name.localeCompare(b.name) : sort === "size" ? b.size - a.size : new Date(b.updatedAt || b.updated_at || b.deleted_at || 0).getTime() - new Date(a.updatedAt || a.updated_at || a.deleted_at || 0).getTime());
  const quotaUsed = Number(library.quota.used_bytes), quotaTotal = Number(library.quota.allocated_bytes);

  const heading = hasSearch ? "Search results" : view === "recent" ? "Recent" : view === "trash" ? "Trash" : folderId === rootId ? "My files" : listing.path.at(-1)?.name || "My files";
  const itemCount = folders.length + files.length;

  function itemActions(item: Item) {
    return <div className="row-actions">
      {view === "trash" ? <>
        <button className="icon-button" title={`Restore ${item.kind}`} onClick={() => void mutate(() => api(`/api/trash/${item.kind}/${item.id}`, { method: "POST" }), `${item.kind === "file" ? "File" : "Folder"} restored`)}><ArrowUp size={18}/></button>
        <button className="icon-button danger" title="Delete permanently" onClick={() => openModal("purge", item)}><Trash2 size={18}/></button>
      </> : <>
        {item.file && <button className="icon-button download-action" title="Download" onClick={() => download(item.file!)}><Download size={17}/></button>}
        <details className="item-menu" onToggle={positionMenu}>
          <summary title={item.kind === "file" ? "File actions" : "Folder actions"} aria-label={`Actions for ${item.name}`}><MoreHorizontal size={20}/></summary>
          <div className="popover">
            {item.file && <button onClick={() => download(item.file!)}><Download size={16}/> Download</button>}
            <button onClick={() => openModal("rename", item)}>Rename</button>
            <button onClick={() => openModal("move", item)}>Move</button>
            {item.file && <button onClick={() => openModal("copy", item)}>Make a copy</button>}
            <button className="danger-text" onClick={() => openModal("delete", item)}>Move to trash</button>
          </div>
        </details>
      </>}
    </div>;
  }

  return <div className="drive-app" onDragEnter={e => { if (e.dataTransfer.types.includes("Files")) setDragging(true); }}>
    {dragging && <div className="drop-zone" onDragOver={e => e.preventDefault()} onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }} onDrop={onDrop}><Upload size={36}/><span>Drop files to upload</span></div>}
    <header className="app-header">
      <button className="brand brand-home" onClick={() => switchView("drive")} aria-label="EnderChest home"><img className="brand-mark" src="/enderchest-mark.png" alt="" width={32} height={32}/><span>EnderChest</span></button>
      <div className="search-wrap global-search"><Search size={21} aria-hidden="true"/><input aria-label="Search files" placeholder="Search your files" value={search} onChange={e => navigate({ search: e.target.value })}/>{search && <button className="icon-button" title="Clear search" onClick={() => navigate({ search: "" })}><X size={18}/></button>}</div>
      <div className="top-actions">
        <ThemeToggle/>
        <button className="primary-button header-upload" onClick={() => fileInput.current?.click()} disabled={busy || view === "trash"} aria-label="Upload files"><Upload size={19}/><span>Upload</span></button>
        {admin && <Link className="header-admin" href="/admin">Administration</Link>}
        <details className="account-menu"><summary className="avatar" title={email} aria-label="Account menu">{email[0]?.toUpperCase() || "E"}</summary><div className="account-popover"><span className="account-email">{email}</span><Link href="/settings"><Settings2 size={18}/> Account settings</Link>{admin && <Link href="/admin"><ShieldCheck size={18}/> Administration</Link>}<button onClick={() => void mutate(() => api("/api/auth/logout", { method: "POST" }).then(() => { router.push("/login"); router.refresh(); }), "Signed out")}><LogOut size={18}/> Sign out</button></div></details>
      </div>
    </header>
    <aside className="sidebar">
      <nav className="side-nav" aria-label="Main navigation">
        <button className={view === "drive" ? "active" : ""} aria-current={view === "drive" ? "page" : undefined} onClick={() => switchView("drive")}><Folder size={21}/> My files</button>
        <button className={view === "recent" ? "active" : ""} aria-current={view === "recent" ? "page" : undefined} onClick={() => switchView("recent")}><Clock3 size={21}/> Recent</button>
        <button className={view === "trash" ? "active" : ""} aria-current={view === "trash" ? "page" : undefined} onClick={() => switchView("trash")}><Trash2 size={21}/> Trash</button>
        <Link className="side-link ai-nav-link" href="/ai"><Bot size={21}/> AI</Link>
      </nav>
      <div className="sidebar-bottom">
        <Link className="side-link" href="/settings"><Settings2 size={20}/> Settings</Link>
        <div className="storage-card"><div className="storage-title"><HardDrive size={20}/><strong>Storage space</strong></div><p><strong>{formatBytes(quotaUsed)}</strong> of {formatBytes(quotaTotal)} used</p><div className="storage-track" role="progressbar" aria-label="Storage used" aria-valuenow={quotaTotal ? Math.min(100, Math.round(quotaUsed / quotaTotal * 100)) : 0} aria-valuemin={0} aria-valuemax={100}><div style={{ width: `${quotaTotal ? Math.min(100, quotaUsed / quotaTotal * 100) : 0}%` }}/></div><span>Managed by your administrator</span></div>
      </div>
    </aside>
    <div className="drive-main" onScroll={() => { if (typeof document !== "undefined") for (const menu of document.querySelectorAll<HTMLDetailsElement>(".item-menu[open]")) menu.open = false; }}>
      <main className="content">
        <div className="content-head"><div><h1>{heading}</h1>{view === "drive" && !hasSearch && <div className="breadcrumbs" data-root={listing.path.length <= 1}>{listing.path.map((part, i) => <span key={part.id}><button onClick={() => openFolder(part.id)}>{i === 0 ? "My files" : part.name}</button>{i < listing.path.length - 1 && <ChevronRight size={15}/>}</span>)}</div>}{view !== "drive" && <p className="view-description">{view === "recent" ? "Your latest files, all in one place." : "Restore files you still need, or delete them permanently."}</p>}</div><div className="head-actions">{view === "drive" && !hasSearch && <button className="secondary-button" onClick={() => openModal("create")}><FolderPlus size={18}/> New folder</button>}</div></div>
        {error && <div className="alert error" role="alert"><span>{error}</span><button title="Dismiss" onClick={() => setError("")}><X size={16}/></button></div>}
        {notice && <div className="alert success" role="status"><Check size={16}/><span>{notice}</span><button title="Dismiss" onClick={() => setNotice("")}><X size={16}/></button></div>}
        {progress !== null && <div className="upload-progress" role="progressbar" aria-label="Upload progress" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}><span>Uploading {progress}%</span><div><i style={{ width: `${progress}%` }}/></div></div>}
        <div className="library-toolbar"><span className="item-count" role="status">{loading ? "Loading your files…" : `${itemCount} item${itemCount === 1 ? "" : "s"}`}</span><div className="view-controls"><label className="sort-control"><span>Sort by</span><select aria-label="Sort files" value={sort} onChange={e => setSort(e.target.value as typeof sort)}><option value="name">Name</option><option value="date">Modified</option><option value="size">Size</option></select></label><button className="icon-button refresh-files" title="Refresh" onClick={() => void refresh()}><RefreshCw size={18}/></button><div className="view-toggle" role="group" aria-label="File view"><button className="icon-button" title="Grid view" aria-label="Grid view" aria-pressed={layout === "grid"} onClick={() => chooseLayout("grid")}><LayoutGrid size={19}/></button><button className="icon-button" title="List view" aria-label="List view" aria-pressed={layout === "list"} onClick={() => chooseLayout("list")}><List size={20}/></button></div></div></div>
        {view === "drive" && !hasSearch && folderId !== rootId && <button className="back-link" onClick={() => openFolder(listing.path.at(-2)?.id || rootId)}><ArrowLeft size={16}/> Back</button>}
        <div className={`file-list ${layout === "grid" ? "is-grid" : "is-list"}`} aria-busy={loading}>
          {loading ? <div className="loading-files" aria-label="Loading files">{[0,1,2,3,4,5].map(i => <div className="file-skeleton" key={i}/>)}</div> : !itemCount ? <div className="empty-state"><div className="empty-symbol"><Folder size={40} strokeWidth={1.3}/></div><h2>{view === "trash" ? "Trash is empty" : hasSearch ? "No matches found" : view === "recent" ? "No recent files" : "This folder is empty"}</h2><p>{hasSearch ? "Try another name or a shorter search." : view === "drive" ? "Upload your first file, or create a folder to keep things organised." : view === "trash" ? "Files you move to trash will appear here." : "Your uploaded files will appear here."}</p>{view === "drive" && !hasSearch && <button className="primary-button" onClick={() => fileInput.current?.click()} disabled={busy}><Upload size={18}/> Upload files</button>}</div> : <>
            {layout === "list" && <div className="list-head"><span>Name</span><span>Modified</span><span>File size</span><span className="visually-hidden">Actions</span></div>}
            {folders.length > 0 && <>{layout === "grid" && <h2 className="collection-heading">Folders</h2>}<div className={layout === "grid" ? "folder-grid" : "folder-rows"}>{folders.map(folder => { const item: Item = { kind: "folder", id: folder.id, name: folder.name, folder }; return <div className="file-row" data-kind="folder" key={folder.id}><button className="file-name" title={folder.name} onClick={() => view === "trash" ? undefined : openFolder(folder.id)}><span className="file-symbol folder-symbol"><Folder size={22} fill="currentColor" strokeWidth={1.3}/></span><span>{folder.name}</span></button><span className="row-muted">{date(folder.deleted_at || folder.updated_at)}</span><span className="row-muted">—</span>{itemActions(item)}</div>; })}</div></>}
            {files.length > 0 && <>{layout === "grid" && <h2 className="collection-heading">{hasSearch ? "Files" : view === "recent" ? "Recently modified" : "Files"}</h2>}<div className={layout === "grid" ? "file-grid" : "file-rows"}>{files.map(file => { const presentation = filePresentation(file), Icon = fileIcons[presentation.kind], mime = file.mimeType || file.mime_type || ""; const image = view !== "trash" && layout === "grid" && /^image\/(png|jpeg|gif|webp)$/.test(mime) && file.size <= 8 * 1024 * 1024; const item: Item = { kind: "file", id: file.id, name: file.name, file }; return <div className="file-row" data-kind="file" key={file.id}><button className="file-name" title={file.name} onClick={() => view === "trash" ? undefined : previewable(file) ? openModal("preview", item) : download(file)}><span className={`file-symbol ${image ? "has-image" : ""}`} data-file-type={presentation.kind} aria-hidden="true">{presentation.badge ? <><span className="file-type-art"><Icon strokeWidth={1.5}/><span className="file-type-badge">{presentation.badge}</span></span><span className="file-type-label">{presentation.label}</span></> : <Icon size={layout === "grid" ? 38 : 20} strokeWidth={1.4}/>} {image && (
              // eslint-disable-next-line @next/next/no-img-element -- Private previews need an authenticated same-origin browser request.
              <img src={`/api/files/${file.id}/download?inline=1`} alt="" loading="lazy" decoding="async" onError={e => { e.currentTarget.hidden = true; }}/>
            )}</span><span>{file.name}</span></button><span className="row-muted">{date(file.deleted_at || file.updatedAt || file.updated_at)}</span><span className="row-muted">{formatBytes(file.size)}</span>{itemActions(item)}</div>; })}</div></>}
          </>}
        </div>
        {hasSearch && view !== "trash" && <nav className="search-pagination" aria-label="Search result pages"><button className="secondary-button" disabled={loading || busy || !navigation.previousSearchCursors.length} onClick={() => navigate({ searchCursor: navigation.previousSearchCursors.at(-1) || "", previousSearchCursors: navigation.previousSearchCursors.slice(0, -1) })}>Previous page</button><span role="status">Page {navigation.previousSearchCursors.length + 1}{!loading && library.pagination ? ` · ${folders.length} folders and ${files.length} files. ${library.pagination.hasMore ? "More results available." : "End of results."}` : ""}</span><button className="secondary-button" disabled={loading || busy || !library.pagination?.hasMore || !library.pagination.nextCursor} onClick={() => navigate({ searchCursor: library.pagination!.nextCursor!, previousSearchCursors: [...navigation.previousSearchCursors, navigation.searchCursor] })}>Next page</button></nav>}
      </main>
    </div>
    <nav className="mobile-bottom-nav" aria-label="Mobile navigation"><button className={view === "drive" ? "active" : ""} aria-label="My files" aria-current={view === "drive" ? "page" : undefined} onClick={() => switchView("drive")}><Folder size={22}/><span>Files</span></button><button className={view === "recent" ? "active" : ""} aria-current={view === "recent" ? "page" : undefined} onClick={() => switchView("recent")}><Clock3 size={22}/><span>Recent</span></button><button className={view === "trash" ? "active" : ""} aria-current={view === "trash" ? "page" : undefined} onClick={() => switchView("trash")}><Trash2 size={22}/><span>Trash</span></button><Link href="/ai"><Bot size={22}/><span>AI</span></Link><Link href="/settings"><Settings2 size={22}/><span>Settings</span></Link></nav>
    <input ref={fileInput} className="visually-hidden" type="file" multiple onChange={onFileChange}/>
    {modal && <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setModal(null); }}><div ref={modalElement} className={`dialog ${modal.type === "preview" ? "preview-dialog" : ""}`} role="dialog" aria-modal="true" aria-label={modal.type}><div className="dialog-head"><h2>{modal.type === "create" ? "New folder" : modal.type === "rename" ? "Rename" : modal.type === "move" ? "Move to" : modal.type === "copy" ? "Make a copy" : modal.type === "delete" ? "Move to trash?" : modal.type === "purge" ? "Delete permanently?" : modal.item?.name}</h2><button className="icon-button" title="Close" onClick={() => setModal(null)}><X size={19}/></button></div>
      {modal.type === "preview" && modal.item?.file ? <><div className="preview-content"><iframe title={modal.item.name} src={`/api/files/${modal.item.id}/download?inline=1`} /></div><div className="dialog-actions"><button className="secondary-button" onClick={() => download(modal.item!.file!)}><Download size={17}/> Download</button></div></> : <>
      {error && <div className="alert error" role="alert">{error}</div>}
      {(modal.type === "create" || modal.type === "rename" || modal.type === "copy") && <input className="dialog-input" autoFocus value={draft} maxLength={255} onChange={e => setDraft(e.target.value)} onKeyDown={e => { if (e.key === "Enter") submitModal(); }} aria-label="Name" />}
      {(modal.type === "move" || modal.type === "copy") && <select className="dialog-input" value={destination} onChange={e => setDestination(e.target.value)} aria-label="Destination folder">{tree.filter(f => f.id !== modal.item?.id).map(f => { const names = [f.name]; let parent = f.parent_id; for (let i = 0; parent && i < 20; i++) { const found = tree.find(x => x.id === parent); if (!found) break; names.unshift(found.parent_id ? found.name : "My files"); parent = found.parent_id; } return <option key={f.id} value={f.id}>{f.parent_id === null ? "My files" : names.join(" / ")}</option>; })}</select>}
      {(modal.type === "delete" || modal.type === "purge") && <p className="dialog-copy">{modal.type === "purge" ? `Delete “${modal.item?.name}” and its contents permanently? This cannot be undone.` : `Move “${modal.item?.name}” to trash?`}</p>}
      <div className="dialog-actions"><button className="secondary-button" onClick={() => setModal(null)}>Cancel</button><button className={modal.type === "purge" ? "danger-button" : "primary-button"} disabled={busy || ((modal.type === "create" || modal.type === "rename" || modal.type === "copy") && !draft.trim())} onClick={submitModal}>{busy ? "Please wait..." : modal.type === "create" ? "Create" : modal.type === "rename" ? "Save" : modal.type === "move" ? "Move" : modal.type === "copy" ? "Copy" : modal.type === "delete" ? "Move to trash" : "Delete permanently"}</button></div></>}
    </div></div>}
  </div>;
}
