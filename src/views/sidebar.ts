/**
 * SpeakNotes Sidebar View
 * Browse and manage SpeakNotes library within Obsidian
 */

import { App, ItemView, MarkdownView, Modal, WorkspaceLeaf, setIcon } from "obsidian";
import type SpeakNotesPlugin from "../main";
import type { SpeakNotesNote, SpeakNotesFolder } from "../types/speaknotes";
import { captureException } from "../lib/sentry";

export const VIEW_TYPE_SIDEBAR = "speaknotes-sidebar";

const DATE_FORMATTER = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
	year: "numeric",
});
const SEARCH_DEBOUNCE_MS = 100;

interface IndexedNote {
	note: SpeakNotesNote;
	titleLower: string;
	summaryLower: string;
	dateLabel: string;
}

function formatDateLabel(date: Date | string): string {
	const parsed = date instanceof Date ? date : new Date(date);
	return Number.isNaN(parsed.getTime()) ? "" : DATE_FORMATTER.format(parsed);
}

export class SidebarView extends ItemView {
	plugin: SpeakNotesPlugin;
	notes: SpeakNotesNote[] = [];
	folders: SpeakNotesFolder[] = [];
	isLoading = false;
	searchQuery = "";
	selectedFolderId: string | null = null;

	private indexedNotes: IndexedNote[] = [];
	private listContainerEl: HTMLElement | null = null;
	private folderContainerEl: HTMLElement | null = null;
	private searchDebounceTimer: number | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: SpeakNotesPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_SIDEBAR;
	}

	getDisplayText(): string {
		return "Library";
	}

	getIcon(): string {
		return "microphone";
	}

	async onOpen(): Promise<void> {
		this.render();
		await this.loadNotes();
	}

	onClose(): Promise<void> {
		if (this.searchDebounceTimer !== null) {
			window.clearTimeout(this.searchDebounceTimer);
			this.searchDebounceTimer = null;
		}
		this.listContainerEl = null;
		this.folderContainerEl = null;
		this.contentEl.empty();
		return Promise.resolve();
	}

	render(): void {
		const container = this.contentEl;
		container.empty();
		container.addClass("speaknotes-sidebar");

		// Header
		const header = container.createDiv("speaknotes-sidebar-header");
		header.createEl("h4", { text: "Library" });

		// Sync button
		const syncBtn = header.createEl("button", {
			cls: "speaknotes-sync-btn",
			attr: { "aria-label": "Sync library" },
		});
		setIcon(syncBtn, "refresh-cw");
		syncBtn.onclick = () => {
			void this.handleSync();
		};

		// Search bar
		const searchContainer = container.createDiv("speaknotes-search-container");
		const searchInput = searchContainer.createEl("input", {
			type: "text",
			placeholder: "Search summaries...",
			cls: "speaknotes-search-input",
		});
		searchInput.value = this.searchQuery;
		searchInput.oninput = (e) => {
			this.searchQuery = (e.target as HTMLInputElement).value;
			if (this.searchDebounceTimer !== null) {
				window.clearTimeout(this.searchDebounceTimer);
			}
			this.searchDebounceTimer = window.setTimeout(() => {
				this.searchDebounceTimer = null;
				this.renderNotesList();
			}, SEARCH_DEBOUNCE_MS);
		};

		// Folder filter placeholder (updated in place when folders load without resetting search input)
		this.folderContainerEl = container.createDiv("speaknotes-folder-filter");
		this.renderFolderFilter();

		// Notes list container
		this.listContainerEl = container.createDiv({
			cls: "speaknotes-notes-list",
			attr: { id: "speaknotes-notes-list" },
		});

		// Render notes
		this.renderNotesList();

		// Connection status
		if (!this.plugin.settings.userId) {
			const statusEl = container.createDiv("speaknotes-status-disconnected");
			statusEl.createEl("p", { text: "Not connected" });
			const connectBtn = statusEl.createEl("button", {
				text: "Connect account",
				cls: "mod-cta",
			});
			connectBtn.onclick = () => this.plugin.openSettings();
		}
	}

	private renderFolderFilter(): void {
		const folderContainer = this.folderContainerEl;
		if (!folderContainer) return;
		folderContainer.empty();

		if (this.folders.length === 0) {
			folderContainer.toggleClass("is-hidden", true);
			return;
		}
		folderContainer.toggleClass("is-hidden", false);

		const folderSelect = folderContainer.createEl("select", {
			cls: "speaknotes-folder-select",
		});

		const allOption = folderSelect.createEl("option", {
			value: "",
			text: "All folders",
		});
		if (!this.selectedFolderId) allOption.selected = true;

		for (const folder of this.folders) {
			const option = folderSelect.createEl("option", {
				value: folder.id,
				text: folder.name,
			});
			if (folder.id === this.selectedFolderId) option.selected = true;
		}

		folderSelect.onchange = (e) => {
			this.selectedFolderId = (e.target as HTMLSelectElement).value || null;
			this.renderNotesList();
		};
	}

	private rebuildIndex(): void {
		this.indexedNotes = this.notes.map((note) => ({
			note,
			titleLower: (note.title || "").toLowerCase(),
			summaryLower: (note.summary || "").toLowerCase(),
			dateLabel: formatDateLabel(note.dateCreated),
		}));
	}

	renderNotesList(): void {
		const listContainer =
			this.listContainerEl ??
			this.contentEl.querySelector<HTMLElement>("#speaknotes-notes-list");
		if (!listContainer) return;

		listContainer.empty();

		if (this.isLoading) {
			listContainer.createDiv({
				cls: "speaknotes-loading",
				text: "Loading summaries...",
			});
			return;
		}

		// Filter using pre-indexed lowercase strings
		const query = this.searchQuery.trim().toLowerCase();
		const selectedFolder = this.selectedFolderId;
		const filtered: IndexedNote[] = [];

		for (let i = 0; i < this.indexedNotes.length; i++) {
			const entry = this.indexedNotes[i];
			if (selectedFolder && entry.note.folderId !== selectedFolder) continue;
			if (query && !entry.titleLower.includes(query) && !entry.summaryLower.includes(query)) {
				continue;
			}
			filtered.push(entry);
		}

		if (filtered.length === 0) {
			listContainer.createDiv({
				cls: "speaknotes-empty",
				text: this.searchQuery ? "No matching summaries found" : "No summaries yet",
			});
			return;
		}

		// Batch DOM insertions into a DocumentFragment for a single layout reflow
		const frag = createFragment();
		for (let i = 0; i < filtered.length; i++) {
			const entry = filtered[i];
			frag.appendChild(this.createNoteItemEl(entry.note, entry.dateLabel));
		}
		listContainer.appendChild(frag);
	}

	private createNoteItemEl(note: SpeakNotesNote, dateLabel: string): HTMLElement {
		const item = createDiv({ cls: "speaknotes-note-item" });

		// Note icon based on type
		const iconContainer = item.createDiv("speaknotes-note-icon");
		setIcon(iconContainer, this.getIconForType(note.type));

		// Note content
		const content = item.createDiv("speaknotes-note-content");
		content.createDiv({ cls: "speaknotes-note-title", text: note.title });

		const meta = content.createDiv("speaknotes-note-meta");
		meta.createSpan({
			text: dateLabel,
			cls: "speaknotes-note-date",
		});

		if (note.status !== "Done") {
			meta.createSpan({
				text: note.status,
				cls: `speaknotes-note-status speaknotes-status-${note.status.toLowerCase()}`,
			});
		}

		// Actions
		const actions = item.createDiv("speaknotes-note-actions");

		// Export button
		const exportBtn = actions.createEl("button", {
			cls: "speaknotes-action-btn",
			attr: { "aria-label": "Export to vault" },
		});
		setIcon(exportBtn, "download");
		exportBtn.onclick = (e) => {
			e.stopPropagation();
			void this.handleExportNote(note);
		};

		// Insert button
		const insertBtn = actions.createEl("button", {
			cls: "speaknotes-action-btn",
			attr: { "aria-label": "Insert into current note" },
		});
		setIcon(insertBtn, "file-input");
		insertBtn.onclick = (e) => {
			e.stopPropagation();
			this.handleInsertNote(note);
		};

		// Click to preview
		item.onclick = () => {
			this.handlePreviewNote(note);
		};

		return item;
	}

	getIconForType(type: string): string {
		switch (type) {
			case "audio":
				return "mic";
			case "video":
				return "video";
			case "youtube":
				return "youtube";
			case "pdf":
				return "file-text";
			default:
				return "file";
		}
	}

	formatDate(date: Date | string): string {
		return formatDateLabel(date);
	}

	async loadNotes(): Promise<void> {
		if (!this.plugin.settings.userId) return;

		this.isLoading = true;
		this.renderNotesList();

		try {
			// Fetch folders and transcript-omitted notes list in parallel (transcripts load on demand).
			const [foldersResponse, notesResponse] = await Promise.all([
				this.plugin.api.getObsidianFolders(),
				this.plugin.api.getObsidianNotes({
					status: "Done",
					includeTranscript: false,
				}),
			]);

			const now = new Date();
			this.folders = foldersResponse.data.map((f) => ({
				id: f.id,
				name: f.name,
				parentId: f.parentId,
				createdAt: now,
				updatedAt: now,
			}));
			this.notes = notesResponse.data;
			this.rebuildIndex();

			this.isLoading = false;
			this.renderFolderFilter();
			this.renderNotesList();
		} catch (error) {
			this.isLoading = false;
			console.error("Failed to load notes:", error);
			captureException(error, { stage: "load sidebar notes" });
			this.renderNotesList();
		}
	}

	async handleSync(): Promise<void> {
		await this.plugin.syncService.sync();
		await this.loadNotes();
	}

	async handleExportNote(note: SpeakNotesNote): Promise<void> {
		const folderMap = await this.getFolderMap(note);
		const noteToExport = await this.ensureTranscriptIfNeeded(note);
		await this.plugin.syncService.exportNoteToVault(noteToExport, folderMap);
	}

	private async getFolderMap(
		note: SpeakNotesNote
	): Promise<Map<string, { id: string; name: string; parentId?: string }>> {
		if (!note.folderId || note.folderName) {
			return new Map();
		}
		if (this.folders.length > 0) {
			return new Map(this.folders.map((f) => [f.id, f]));
		}
		const foldersResponse = await this.plugin.api.getObsidianFolders();
		return new Map(
			foldersResponse.data.map((f) => [f.id, { id: f.id, name: f.name, parentId: f.parentId }])
		);
	}

	private async ensureTranscriptIfNeeded(note: SpeakNotesNote): Promise<SpeakNotesNote> {
		if (!this.plugin.settings.includeTranscription || note.originalTranscription) {
			return note;
		}
		try {
			const fullNote = await this.plugin.api.getNote(note.id);
			if (fullNote.originalTranscription) {
				note.originalTranscription = fullNote.originalTranscription;
			}
		} catch {
			// Best effort: export with existing fields if fetching full note fails.
		}
		return note;
	}

	handleInsertNote(note: SpeakNotesNote): void {
		const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (activeView) {
			const editor = activeView.editor;
			const content = this.formatNoteForInsertion(note);
			editor.replaceSelection(content);
		}
	}

	formatNoteForInsertion(note: SpeakNotesNote): string {
		return `## ${note.title}\n\n${note.summary}\n\n---\n*Imported from SpeakNotes*\n`;
	}

	handlePreviewNote(note: SpeakNotesNote): void {
		const modal = new NotePreviewModal(this.app, note, this.plugin, this.folders);
		modal.open();
	}
}

class NotePreviewModal extends Modal {
	note: SpeakNotesNote;
	plugin: SpeakNotesPlugin;
	folders: SpeakNotesFolder[];

	constructor(app: App, note: SpeakNotesNote, plugin: SpeakNotesPlugin, folders: SpeakNotesFolder[] = []) {
		super(app);
		this.note = note;
		this.plugin = plugin;
		this.folders = folders;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.addClass("speaknotes-preview-modal");

		// Title
		contentEl.createEl("h2", { text: this.note.title });

		// Metadata
		const meta = contentEl.createDiv("speaknotes-preview-meta");
		meta.createSpan({
			text: `Type: ${this.note.type}`,
		});
		meta.createSpan({
			text: `Created: ${new Date(this.note.dateCreated).toLocaleString()}`,
		});

		// Summary
		contentEl.createEl("h3", { text: "Summary" });
		contentEl.createDiv({
			cls: "speaknotes-preview-summary",
			text: this.note.summary,
		});

		// Transcription (collapsible, lazy-loaded on expand when omitted from sidebar list)
		const transcriptToggle = contentEl.createEl("details", {
			cls: "speaknotes-preview-transcript",
		});
		transcriptToggle.createEl("summary", { text: "Full transcription" });
		const transcriptBody = transcriptToggle.createDiv({
			text: this.note.originalTranscription || "Expand to load transcription...",
		});
		let transcriptLoaded = Boolean(this.note.originalTranscription);
		if (!transcriptLoaded) {
			transcriptToggle.addEventListener("toggle", () => {
				if (!transcriptToggle.open || transcriptLoaded) return;
				transcriptLoaded = true;
				transcriptBody.textContent = "Loading transcription...";
				void this.plugin.api
					.getNote(this.note.id)
					.then((full) => {
						this.note.originalTranscription = full.originalTranscription || "";
						transcriptBody.textContent =
							this.note.originalTranscription || "No transcription available.";
					})
					.catch(() => {
						transcriptLoaded = false;
						transcriptBody.textContent = "Failed to load transcription.";
					});
			});
		}

		// Actions
		const actions = contentEl.createDiv("speaknotes-preview-actions");

		const exportBtn = actions.createEl("button", {
			text: "Export to vault",
			cls: "mod-cta",
		});
		exportBtn.onclick = async () => {
			let folderMap: Map<string, { id: string; name: string; parentId?: string }>;
			if (!this.note.folderId || this.note.folderName) {
				folderMap = new Map();
			} else if (this.folders.length > 0) {
				folderMap = new Map(this.folders.map((f) => [f.id, f]));
			} else {
				const foldersResponse = await this.plugin.api.getObsidianFolders();
				folderMap = new Map(
					foldersResponse.data.map((f) => [f.id, { id: f.id, name: f.name, parentId: f.parentId }])
				);
			}

			if (this.plugin.settings.includeTranscription && !this.note.originalTranscription) {
				try {
					const full = await this.plugin.api.getNote(this.note.id);
					if (full.originalTranscription) {
						this.note.originalTranscription = full.originalTranscription;
					}
				} catch {
					// Continue exporting with available content.
				}
			}

			await this.plugin.syncService.exportNoteToVault(this.note, folderMap);
			this.close();
		};

		const closeBtn = actions.createEl("button", {
			text: "Close",
		});
		closeBtn.onclick = () => this.close();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
