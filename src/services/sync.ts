/**
 * Sync Service for SpeakNotes Obsidian Plugin
 * Handles synchronization between SpeakNotes and Obsidian vault
 */

import { App, TFile, TFolder, Notice } from "obsidian";
import type { SpeakNotesAPI } from "../api/client";
import type { SpeakNotesSettings } from "../types/plugin";
import type { SpeakNotesNote, ContentFormat } from "../types/speaknotes";
import { getFormattedContent } from "../utils/markdown";
import { captureException } from "../lib/sentry";

const DELTA_OVERLAP_MS = 2_000;
const SYNC_BATCH_LIMIT = 500;
const WRITE_SUPPRESS_MS = 1_500;
const TEMPLATE_TOKEN_RE =
	/\{\{(id|title|created|updated|type|status|format|isPinned|summary|transcription)\}\}/g;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;
const ID_LINE_RE = /^speaknotes_id:\s*["']?([^"'\r\n]+?)["']?\s*$/m;
const UPDATED_LINE_RE = /^updated:\s*["']?([^"'\r\n]+?)["']?\s*$/m;
const PINNED_LINE_RE = /^pinned:\s*(true|false)\s*$/m;

export interface ExportContext {
	localNotes?: Map<string, TFile>;
	ensuredFolders?: Set<string>;
}

export interface LocalFrontmatterMeta {
	id?: string;
	updated?: string;
	isPinned?: boolean;
}

export function deltaCursorFor(isoTimestamp: string): string {
	const ms = Date.parse(isoTimestamp);
	if (Number.isNaN(ms)) return isoTimestamp;
	return new Date(Math.max(0, ms - DELTA_OVERLAP_MS)).toISOString();
}

function maxIsoTimestamp(a: string, b: string): string {
	if (!a) return b;
	if (!b) return a;
	return b > a ? b : a;
}

function toIsoString(date: Date | string): string {
	if (typeof date === "string") {
		const ms = Date.parse(date);
		return Number.isNaN(ms) ? date : new Date(ms).toISOString();
	}
	return date.toISOString();
}

export class SyncService {
	app: App;
	api: SpeakNotesAPI;
	settings: SpeakNotesSettings;
	isSyncing = false;
	syncIntervalId: number | null = null;
	private onSettingsChanged?: () => Promise<void>;
	private dirtyNoteIds = new Set<string>();
	private writingPaths = new Set<string>();
	private recentlyWrittenPaths = new Map<string, number>();

	constructor(
		app: App,
		api: SpeakNotesAPI,
		settings: SpeakNotesSettings,
		onSettingsChanged?: () => Promise<void>
	) {
		this.app = app;
		this.api = api;
		this.settings = settings;
		this.onSettingsChanged = onSettingsChanged;
	}

	/**
	 * Update settings reference
	 */
	updateSettings(settings: SpeakNotesSettings): void {
		this.settings = settings;
	}

	/**
	 * Mark a locally edited synced note so two-way sync inspects it even during incremental sync.
	 */
	markLocalChange(noteId: string): void {
		if (noteId) this.dirtyNoteIds.add(noteId);
	}

	/**
	 * Returns true while SyncService is writing (or just wrote) this path, so vault modify listeners
	 * do not echo server-pulled updates back as local user edits.
	 */
	isWritingPath(path: string): boolean {
		if (this.writingPaths.has(path)) return true;
		const writtenAt = this.recentlyWrittenPaths.get(path);
		if (writtenAt === undefined) return false;
		if (Date.now() - writtenAt < WRITE_SUPPRESS_MS) return true;
		this.recentlyWrittenPaths.delete(path);
		return false;
	}

	/**
	 * Normalized export folder path without leading/trailing slashes.
	 */
	getNormalizedExportFolder(): string {
		return (this.settings.exportFolder || "SpeakNotes").replace(/^\/+|\/+$/g, "");
	}

	/**
	 * Exact folder-boundary check (avoids matching sibling folders like "SpeakNotesArchive").
	 */
	isInExportFolder(path: string): boolean {
		const folder = this.getNormalizedExportFolder();
		if (!folder) return true;
		return path === folder || path.startsWith(`${folder}/`);
	}

	/**
	 * Collect markdown files strictly within the configured export folder (avoids scanning the full vault).
	 */
	getExportFolderFiles(): TFile[] {
		const { vault } = this.app;
		const folderPath = this.getNormalizedExportFolder();
		if (!folderPath) return vault.getMarkdownFiles();

		const root = vault.getAbstractFileByPath(folderPath);
		if (!root) return [];

		if (root instanceof TFolder) {
			const files: TFile[] = [];
			const stack: TFolder[] = [root];
			while (stack.length > 0) {
				const dir = stack.pop();
				if (!dir) continue;
				for (const child of dir.children) {
					if (child instanceof TFile) {
						if (child.extension === "md") files.push(child);
					} else if (child instanceof TFolder) {
						stack.push(child);
					}
				}
			}
			return files;
		}

		// Fallback if vault returns a non-TFolder abstraction
		return vault.getMarkdownFiles().filter((f) => this.isInExportFolder(f.path));
	}

	/**
	 * Start periodic sync if enabled (clears any existing timer first).
	 */
	startPeriodicSync(): void {
		this.stopPeriodicSync();
		if (this.settings.syncInterval > 0) {
			this.syncIntervalId = window.setInterval(
				() => {
					void this.sync();
				},
				this.settings.syncInterval * 60 * 1000
			);
		}
	}

	/**
	 * Stop periodic sync
	 */
	stopPeriodicSync(): void {
		if (this.syncIntervalId !== null) {
			window.clearInterval(this.syncIntervalId);
			this.syncIntervalId = null;
		}
	}

	/**
	 * Perform incremental or full sync using the API endpoint.
	 * Supports two-way sync: local changes -> server, then server changes -> local, in one server fetch.
	 */
	async sync(): Promise<void> {
		if (this.isSyncing) {
			new Notice("Sync already in progress");
			return;
		}

		if (!this.settings.userId || !this.settings.apiKey) {
			new Notice("Not connected. Please connect your account.");
			return;
		}

		this.isSyncing = true;
		new Notice("Starting sync...");

		try {
			const hasCursor = Boolean(this.settings.lastSyncCursor);
			const updatedAfter = hasCursor ? deltaCursorFor(this.settings.lastSyncCursor as string) : undefined;

			// Fetch folders, changed server notes, and local vault index in parallel (single notes fetch).
			const [foldersResponse, notesResponse, localNotes] = await Promise.all([
				this.api.getObsidianFolders({ force: true }),
				this.api.getObsidianNotes({
					status: "Done",
					updatedAfter,
					limit: SYNC_BATCH_LIMIT,
					includeTranscript: this.settings.includeTranscription,
				}),
				this.findSyncedNotes(),
			]);

			const folderMap = new Map(
				foldersResponse.data.map((f) => [f.id, { id: f.id, name: f.name, parentId: f.parentId }])
			);
			const serverNotesMap = new Map(notesResponse.data.map((n) => [n.id, n]));

			let pushedCount = 0;
			let pulledCount = 0;
			const pushedNoteIds = new Set<string>();

			// Step 1: Push local changes to server (if two-way sync enabled)
			if (this.settings.enableTwoWaySync) {
				const pushResult = await this.syncLocalChangesToServer({
					localNotes,
					serverNotesMap,
					isIncremental: hasCursor,
				});
				pushedCount = pushResult.count;
				for (const id of pushResult.noteIds) pushedNoteIds.add(id);
			}

			// Step 2: Pull server changes to local
			const exportContext: ExportContext = {
				localNotes,
				ensuredFolders: new Set<string>(),
			};
			let maxServerUpdatedIso = this.settings.lastSyncCursor || "";
			let maxServerUpdatedMs = 0;

			for (const serverNote of notesResponse.data) {
				const serverIso = toIsoString(serverNote.updatedAt);
				maxServerUpdatedIso = maxIsoTimestamp(maxServerUpdatedIso, serverIso);
				const serverUpdated = Date.parse(serverIso);
				if (!Number.isNaN(serverUpdated) && serverUpdated > maxServerUpdatedMs) {
					maxServerUpdatedMs = serverUpdated;
				}

				try {
					// Skip notes we just pushed - they have the latest content locally
					if (pushedNoteIds.has(serverNote.id)) {
						continue;
					}

					const localFile = localNotes.get(serverNote.id);

					if (localFile) {
						// Check local updated timestamp via metadataCache first (0 disk reads)
						const localMeta = await this.readFrontmatterMeta(localFile);
						const localUpdated = localMeta.updated ? Date.parse(localMeta.updated) : 0;

						// Only pull if server is newer (last-write-wins)
						if (serverUpdated > localUpdated) {
							await this.exportNoteToVault(serverNote, folderMap, exportContext);
							pulledCount++;
						}
					} else {
						// New note from server - export it
						await this.exportNoteToVault(serverNote, folderMap, exportContext);
						pulledCount++;
					}
				} catch (error) {
					console.error(`Failed to sync note ${serverNote.id}:`, error);
				}
			}

			// Advance sync watermarks and persist so subsequent syncs stay incremental across restarts.
			this.settings.lastSyncTimestamp = Math.max(Date.now(), maxServerUpdatedMs);
			if (maxServerUpdatedIso) {
				this.settings.lastSyncCursor = maxServerUpdatedIso;
			} else if (!this.settings.lastSyncCursor) {
				this.settings.lastSyncCursor = new Date().toISOString();
			}

			// Persist updated cursor and record sync event in parallel (recordSync is non-critical)
			await Promise.allSettled([
				this.onSettingsChanged ? this.onSettingsChanged() : Promise.resolve(),
				this.api.recordSync(),
			]);

			// Show result
			const parts: string[] = [];
			if (pushedCount > 0) parts.push(`pushed ${pushedCount}`);
			if (pulledCount > 0) parts.push(`pulled ${pulledCount}`);
			if (parts.length === 0) {
				new Notice("Everything up to date");
			} else {
				new Notice(`Synced (${parts.join(", ")})`);
			}
		} catch (error) {
			console.error("Sync failed:", error);
			const code = (error as { code?: string }).code;
			if (code === "AUTH_EXPIRED") {
				new Notice("Session expired. Please reconnect in plugin settings.");
			} else {
				captureException(error, { stage: "sync", userId: this.settings.userId });
				new Notice(`Sync failed - ${(error as Error).message}`);
			}
		} finally {
			this.isSyncing = false;
		}
	}

	/**
	 * Sync local changes to server (two-way sync).
	 * Uses metadataCache to skip untouched files with zero disk I/O and reuses already-fetched server notes.
	 */
	async syncLocalChangesToServer(prefetched?: {
		localNotes: Map<string, TFile>;
		serverNotesMap: Map<string, SpeakNotesNote>;
		isIncremental: boolean;
	}): Promise<{ count: number; noteIds: string[] }> {
		const localNotes = prefetched?.localNotes ?? (await this.findSyncedNotes());
		const isIncremental = prefetched?.isIncremental ?? false;
		let serverNotesMap = prefetched?.serverNotesMap;

		if (!serverNotesMap) {
			const response = await this.api.getObsidianNotes({
				status: "Done",
				limit: SYNC_BATCH_LIMIT,
				includeTranscript: false,
			});
			serverNotesMap = new Map(response.data.map((n) => [n.id, n]));
		}

		let pushedCount = 0;
		const pushedNoteIds: string[] = [];
		const lastSyncTs = this.settings.lastSyncTimestamp || 0;

		for (const [noteId, file] of localNotes) {
			try {
				const meta = await this.readFrontmatterMeta(file);
				const localUpdated = meta.updated ? Date.parse(meta.updated) : 0;
				const isDirty = this.dirtyNoteIds.has(noteId);

				// Fast path during incremental sync: skip files not edited since last sync without reading disk or calling API.
				if (isIncremental && !isDirty && localUpdated <= lastSyncTs) {
					continue;
				}

				let serverNote = serverNotesMap.get(noteId);
				if (!serverNote && isIncremental) {
					// Note wasn't modified on the server since updatedAfter, so fetch only this single note to compare.
					try {
						serverNote = await this.api.getNote(noteId);
					} catch {
						// Server note deleted or unreachable; skip pushing.
						this.dirtyNoteIds.delete(noteId);
						continue;
					}
				}

				if (!serverNote) {
					this.dirtyNoteIds.delete(noteId);
					continue;
				}

				const serverUpdated = Date.parse(toIsoString(serverNote.updatedAt));

				// Only read full file body and push if local is newer (last-write-wins)
				if (localUpdated > serverUpdated) {
					const localData = await this.parseNoteFromFile(file, meta);
					const updateData: { title?: string; summary?: string; isPinned?: boolean } = {};

					if (localData.title && localData.title !== serverNote.title) {
						updateData.title = localData.title;
					}
					if (localData.summary && localData.summary !== serverNote.summary) {
						updateData.summary = localData.summary;
					}
					if (
						localData.isPinned !== undefined &&
						localData.isPinned !== Boolean(serverNote.isPinned)
					) {
						updateData.isPinned = localData.isPinned;
					}

					if (Object.keys(updateData).length > 0) {
						await this.api.updateNote(noteId, updateData);
						pushedCount++;
						pushedNoteIds.push(noteId);
					}
				}
				this.dirtyNoteIds.delete(noteId);
			} catch (error) {
				console.error(`Failed to push changes for note ${noteId}:`, error);
			}
		}

		return { count: pushedCount, noteIds: pushedNoteIds };
	}

	/**
	 * Read frontmatter metadata from Obsidian's in-memory metadataCache (0 disk I/O),
	 * falling back to vault.cachedRead only when the file is not yet cached.
	 */
	async readFrontmatterMeta(file: TFile): Promise<LocalFrontmatterMeta> {
		const cachedFm = this.app.metadataCache?.getFileCache(file)?.frontmatter;

		if (cachedFm) {
			const rawId: unknown = cachedFm.speaknotes_id;
			const rawUpdated: unknown = cachedFm.updated;
			const rawPinned: unknown = cachedFm.pinned;
			const id =
				typeof rawId === "string"
					? rawId.trim()
					: typeof rawId === "number"
						? String(rawId)
						: undefined;
			return {
				id: id || undefined,
				updated:
					rawUpdated instanceof Date
						? rawUpdated.toISOString()
						: typeof rawUpdated === "string"
							? rawUpdated.trim()
							: undefined,
				isPinned: typeof rawPinned === "boolean" ? rawPinned : undefined,
			};
		}

		const content = await this.app.vault.cachedRead(file);
		return this.parseFrontmatterString(content);
	}

	private parseFrontmatterString(content: string): LocalFrontmatterMeta {
		const result: LocalFrontmatterMeta = {};
		const frontmatterMatch = content.match(FRONTMATTER_RE);
		if (!frontmatterMatch) return result;
		const frontmatter = frontmatterMatch[1];

		const idMatch = frontmatter.match(ID_LINE_RE);
		if (idMatch) result.id = idMatch[1];

		const updatedMatch = frontmatter.match(UPDATED_LINE_RE);
		if (updatedMatch) result.updated = updatedMatch[1];

		const pinnedMatch = frontmatter.match(PINNED_LINE_RE);
		if (pinnedMatch) result.isPinned = pinnedMatch[1] === "true";

		return result;
	}

	/**
	 * Parse note data from a local markdown file
	 * Extracts frontmatter and content
	 * Title is derived from the filename
	 */
	async parseNoteFromFile(
		file: TFile,
		knownMeta?: LocalFrontmatterMeta
	): Promise<{
		id?: string;
		title?: string;
		summary?: string;
		updated?: string;
		isPinned?: boolean;
	}> {
		const content = await this.app.vault.cachedRead(file);
		const meta = knownMeta ?? this.parseFrontmatterString(content);

		const result: {
			id?: string;
			title?: string;
			summary?: string;
			updated?: string;
			isPinned?: boolean;
		} = {
			id: meta.id,
			title: file.basename,
			updated: meta.updated,
			isPinned: meta.isPinned,
		};

		// Extract summary (content after frontmatter)
		const bodyStart = content.indexOf("---", 4);
		if (bodyStart !== -1) {
			result.summary = content.substring(bodyStart + 3).trim();
		}

		return result;
	}

	/**
	 * Export a single note to the vault.
	 * Uses O(1) lookup via context.localNotes when provided (avoiding O(N^2) vault scans during batch sync/export).
	 */
	async exportNoteToVault(
		note: SpeakNotesNote,
		folderMap: Map<string, { id: string; name: string; parentId?: string }>,
		context?: ExportContext
	): Promise<void> {
		const { vault } = this.app;
		const baseFolder = this.getNormalizedExportFolder() || "SpeakNotes";

		await this.ensureFolderCached(baseFolder, context?.ensuredFolders);

		const content = this.applyTemplate(note);

		// First, check if any file already has this speaknotes_id (O(1) when context.localNotes is provided)
		const existingFileById = context?.localNotes
			? context.localNotes.get(note.id) ?? null
			: await this.findFileByNoteId(note.id);

		if (existingFileById) {
			await this.writeExistingFile(existingFileById, content);
			return;
		}

		// Build file path based on SpeakNotes folder structure
		let notePath: string;
		const folderName =
			note.folderName ||
			(note.folderId && folderMap.has(note.folderId)
				? folderMap.get(note.folderId)!.name
				: undefined);

		if (folderName) {
			const subFolder = `${baseFolder}/${this.sanitizeFilename(folderName)}`;
			await this.ensureFolderCached(subFolder, context?.ensuredFolders);
			notePath = `${subFolder}/${this.sanitizeFilename(note.title)}.md`;
		} else {
			notePath = `${baseFolder}/${this.sanitizeFilename(note.title)}.md`;
		}

		// Handle duplicate filenames
		notePath = await this.getUniqueFilePath(notePath, note.id);

		const existingFile = vault.getAbstractFileByPath(notePath);
		if (existingFile instanceof TFile) {
			await this.writeExistingFile(existingFile, content);
			context?.localNotes?.set(note.id, existingFile);
		} else {
			this.writingPaths.add(notePath);
			try {
				const created = await vault.create(notePath, content);
				context?.localNotes?.set(note.id, created);
			} finally {
				this.writingPaths.delete(notePath);
				this.recentlyWrittenPaths.set(notePath, Date.now());
			}
		}
	}

	private async writeExistingFile(file: TFile, content: string): Promise<void> {
		this.writingPaths.add(file.path);
		try {
			await this.app.vault.modify(file, content);
		} finally {
			this.writingPaths.delete(file.path);
			this.recentlyWrittenPaths.set(file.path, Date.now());
		}
	}

	/**
	 * Find a file by its speaknotes_id in frontmatter (scoped to export folder, using metadataCache first).
	 */
	async findFileByNoteId(noteId: string): Promise<TFile | null> {
		const files = this.getExportFolderFiles();
		for (const file of files) {
			const meta = await this.readFrontmatterMeta(file);
			if (meta.id === noteId) {
				return file;
			}
		}
		return null;
	}

	/**
	 * Get a unique file path, handling duplicates (checks metadataCache before reading disk).
	 */
	async getUniqueFilePath(basePath: string, noteId: string): Promise<string> {
		const { vault } = this.app;
		const existingFile = vault.getAbstractFileByPath(basePath);

		if (!existingFile) {
			return basePath;
		}

		if (existingFile instanceof TFile) {
			const meta = await this.readFrontmatterMeta(existingFile);
			if (meta.id === noteId) {
				return basePath;
			}
		}

		const lastSlash = basePath.lastIndexOf("/");
		const lastDot = basePath.lastIndexOf(".");
		const dir = basePath.substring(0, lastSlash);
		const filename = basePath.substring(lastSlash + 1, lastDot);
		const ext = basePath.substring(lastDot);

		let counter = 1;
		let newPath = `${dir}/${filename} (${counter})${ext}`;

		while (vault.getAbstractFileByPath(newPath)) {
			counter++;
			newPath = `${dir}/${filename} (${counter})${ext}`;
		}

		return newPath;
	}

	/**
	 * Apply template to note in a single pass (avoids 10 full-string re-scans and $& replacement bugs).
	 */
	applyTemplate(note: SpeakNotesNote): string {
		const template = this.settings.exportTemplate || this.defaultTemplate();

		let cachedFormat: ContentFormat | undefined;
		let cachedSummary: string | undefined;
		let cachedCreated: string | undefined;
		let cachedUpdated: string | undefined;

		return template.replace(TEMPLATE_TOKEN_RE, (_match, key: string) => {
			switch (key) {
				case "id":
					return note.id;
				case "title":
					return note.title;
				case "created":
					return (cachedCreated ??= this.formatDate(note.dateCreated));
				case "updated":
					return (cachedUpdated ??= this.formatDate(note.updatedAt));
				case "type":
					return note.type;
				case "status":
					return note.status;
				case "format":
					return (cachedFormat ??= this.getFormat(note));
				case "isPinned":
					return String(note.isPinned || false);
				case "summary":
					return (cachedSummary ??= getFormattedContent(note));
				case "transcription":
					return this.settings.includeTranscription ? note.originalTranscription || "" : "";
				default:
					return "";
			}
		});
	}

	/**
	 * Get format from note
	 */
	getFormat(note: SpeakNotesNote): ContentFormat {
		if (note.format) {
			return note.format as ContentFormat;
		}
		if (note.structuredContent && "format" in note.structuredContent) {
			return note.structuredContent.format;
		}
		if (note.styleId) {
			return note.styleId as ContentFormat;
		}
		return "note";
	}

	/**
	 * Default export template
	 * Note: Title is derived from the filename, not included in content
	 */
	defaultTemplate(): string {
		return `---
speaknotes_id: {{id}}
created: {{created}}
updated: {{updated}}
type: {{type}}
status: {{status}}
format: {{format}}
pinned: {{isPinned}}
tags: [speaknotes]
---

{{summary}}

{{transcription}}
`;
	}

	private async ensureFolderCached(path: string, ensured?: Set<string>): Promise<void> {
		if (ensured?.has(path)) return;
		await this.ensureFolder(path);
		ensured?.add(path);
	}

	/**
	 * Ensure a folder exists in the vault
	 */
	async ensureFolder(path: string): Promise<void> {
		const { vault } = this.app;

		const folder = vault.getAbstractFileByPath(path);
		if (folder) return;

		const parts = path.split("/");
		let currentPath = "";

		for (const part of parts) {
			currentPath = currentPath ? `${currentPath}/${part}` : part;
			const existing = vault.getAbstractFileByPath(currentPath);
			if (!existing) {
				await vault.createFolder(currentPath);
			}
		}
	}

	/**
	 * Sanitize filename for vault compatibility
	 */
	sanitizeFilename(name: string): string {
		return name
			.replace(/[\\/:*?"<>|#^[\]]/g, "-")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 100);
	}

	/**
	 * Format date for frontmatter
	 */
	formatDate(date: Date | string): string {
		return toIsoString(date);
	}

	/**
	 * Build an O(1) lookup index of synced notes and basenames within the export folder.
	 */
	async getExportedIndex(): Promise<{ byId: Map<string, TFile>; basenames: Set<string> }> {
		const byId = new Map<string, TFile>();
		const basenames = new Set<string>();
		const files = this.getExportFolderFiles();

		for (const file of files) {
			basenames.add(file.basename);
			const meta = await this.readFrontmatterMeta(file);
			if (meta.id) {
				byId.set(meta.id, file);
			}
		}

		return { byId, basenames };
	}

	/**
	 * Find notes in vault that were synced from SpeakNotes (scoped to export folder, metadataCache-first).
	 */
	async findSyncedNotes(): Promise<Map<string, TFile>> {
		const syncedNotes = new Map<string, TFile>();
		const files = this.getExportFolderFiles();

		for (const file of files) {
			const meta = await this.readFrontmatterMeta(file);
			if (meta.id) {
				syncedNotes.set(meta.id, file);
			}
		}

		return syncedNotes;
	}
}
