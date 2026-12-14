/**
 * Bulk Export Modal
 * Export multiple or all notes from SpeakNotes to Obsidian vault
 */

import { App, Modal, Notice, Setting, TFile } from "obsidian";
import type SpeakNotesPlugin from "../main";
import type { SpeakNotesNote, SpeakNotesFolder } from "../types/speaknotes";

const DATE_FORMATTER = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
	year: "numeric",
});

export class BulkExportModal extends Modal {
	plugin: SpeakNotesPlugin;
	notes: SpeakNotesNote[] = [];
	folders: SpeakNotesFolder[] = [];
	selectedNotes: Set<string> = new Set();
	isLoading = true;
	isExporting = false;
	filterFolder: string | null = null;
	filterStatus: string = "Done";
	selectAll = false;

	private exportedById = new Map<string, TFile>();
	private exportedBasenames = new Set<string>();
	private itemCheckboxes = new Map<string, HTMLInputElement>();
	private selectAllCheckboxEl: HTMLInputElement | null = null;
	private selectionCountEl: HTMLElement | null = null;
	private exportBtnEl: HTMLButtonElement | null = null;
	private visibleNoteIds: string[] = [];

	constructor(app: App, plugin: SpeakNotesPlugin) {
		super(app);
		this.plugin = plugin;
	}

	async onOpen(): Promise<void> {
		const { contentEl } = this;
		contentEl.addClass("speaknotes-bulk-export-modal");

		contentEl.createEl("h2", { text: "Bulk export summaries" });

		// Loading state
		const loadingEl = contentEl.createDiv("speaknotes-loading");
		loadingEl.createEl("p", { text: "Loading summaries..." });

		await this.loadNotes(true);
		this.render();
	}

	async loadNotes(includeFolders = false): Promise<void> {
		try {
			const [foldersResponse, notesResponse, exportedIndex] = await Promise.all([
				includeFolders || this.folders.length === 0
					? this.plugin.api.getObsidianFolders()
					: Promise.resolve(null),
				this.plugin.api.getObsidianNotes({
					status: this.filterStatus || undefined,
					includeTranscript: this.plugin.settings.includeTranscription,
				}),
				this.plugin.syncService.getExportedIndex(),
			]);

			if (foldersResponse) {
				const now = new Date();
				this.folders = foldersResponse.data.map((f) => ({
					id: f.id,
					name: f.name,
					parentId: f.parentId,
					createdAt: now,
					updatedAt: now,
				}));
			}

			this.notes = notesResponse.data;
			this.exportedById = exportedIndex.byId;
			this.exportedBasenames = exportedIndex.basenames;
			this.isLoading = false;
		} catch (error) {
			console.error("Failed to load notes:", error);
			this.isLoading = false;
		}
	}

	render(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("speaknotes-bulk-export-modal");
		this.itemCheckboxes.clear();

		contentEl.createEl("h2", { text: "Bulk export summaries" });

		if (this.isLoading) {
			contentEl.createDiv({
				cls: "speaknotes-loading",
				text: "Loading summaries...",
			});
			return;
		}

		// Filters
		const filtersEl = contentEl.createDiv("speaknotes-bulk-filters");

		// Folder filter
		new Setting(filtersEl).setName("Filter by folder").addDropdown((dropdown) => {
			dropdown.addOption("", "All folders");
			for (const folder of this.folders) {
				dropdown.addOption(folder.id, folder.name);
			}
			dropdown.setValue(this.filterFolder || "");
			dropdown.onChange((value) => {
				this.filterFolder = value || null;
				this.render();
			});
		});

		// Status filter
		new Setting(filtersEl).setName("Filter by status").addDropdown((dropdown) => {
			dropdown.addOption("Done", "Completed");
			dropdown.addOption("", "All statuses");
			dropdown.setValue(this.filterStatus);
			dropdown.onChange(async (value) => {
				this.filterStatus = value;
				this.isLoading = true;
				this.render();
				await this.loadNotes(false);
				this.render();
			});
		});

		// Filter notes
		const filteredNotes = this.filterFolder
			? this.notes.filter((n) => n.folderId === this.filterFolder)
			: this.notes;
		this.visibleNoteIds = filteredNotes.map((n) => n.id);
		this.selectAll =
			filteredNotes.length > 0 && filteredNotes.every((n) => this.selectedNotes.has(n.id));

		// Select all checkbox
		const selectAllEl = contentEl.createDiv("speaknotes-select-all");
		const selectAllCheckbox = selectAllEl.createEl("input", {
			type: "checkbox",
			attr: { id: "select-all" },
		});
		this.selectAllCheckboxEl = selectAllCheckbox;
		selectAllCheckbox.checked = this.selectAll;
		selectAllCheckbox.onchange = () => {
			this.selectAll = selectAllCheckbox.checked;
			if (this.selectAll) {
				for (const id of this.visibleNoteIds) {
					this.selectedNotes.add(id);
					const cb = this.itemCheckboxes.get(id);
					if (cb) cb.checked = true;
				}
			} else {
				for (const id of this.visibleNoteIds) {
					this.selectedNotes.delete(id);
					const cb = this.itemCheckboxes.get(id);
					if (cb) cb.checked = false;
				}
			}
			this.updateSelectionUi();
		};
		selectAllEl.createEl("label", {
			text: `Select all (${filteredNotes.length} summaries)`,
			attr: { for: "select-all" },
		});

		// Notes list
		const listEl = contentEl.createDiv("speaknotes-bulk-list");

		if (filteredNotes.length === 0) {
			listEl.createDiv({
				cls: "speaknotes-empty",
				text: "No summaries found",
			});
		} else {
			const frag = createFragment();
			for (let i = 0; i < filteredNotes.length; i++) {
				frag.appendChild(this.createNoteItemEl(filteredNotes[i]));
			}
			listEl.appendChild(frag);
		}

		// Selection count and export button
		const actionsEl = contentEl.createDiv("speaknotes-bulk-actions");

		this.selectionCountEl = actionsEl.createSpan({
			cls: "speaknotes-selection-count",
			text: `${this.selectedNotes.size} summaries selected`,
		});

		const exportBtn = actionsEl.createEl("button", {
			cls: "mod-cta",
			text: this.isExporting ? "Exporting..." : "Export selected",
		});
		this.exportBtnEl = exportBtn;
		exportBtn.disabled = this.selectedNotes.size === 0 || this.isExporting;
		exportBtn.onclick = () => this.exportSelected();

		const cancelBtn = actionsEl.createEl("button", {
			text: "Cancel",
		});
		cancelBtn.onclick = () => this.close();
	}

	private updateSelectionUi(): void {
		if (this.selectionCountEl) {
			this.selectionCountEl.textContent = `${this.selectedNotes.size} summaries selected`;
		}
		if (this.exportBtnEl) {
			this.exportBtnEl.disabled = this.selectedNotes.size === 0 || this.isExporting;
			this.exportBtnEl.textContent = this.isExporting ? "Exporting..." : "Export selected";
		}
		if (this.selectAllCheckboxEl) {
			this.selectAll =
				this.visibleNoteIds.length > 0 &&
				this.visibleNoteIds.every((id) => this.selectedNotes.has(id));
			this.selectAllCheckboxEl.checked = this.selectAll;
		}
	}

	private createNoteItemEl(note: SpeakNotesNote): HTMLElement {
		const itemEl = createDiv("speaknotes-bulk-item");

		const checkbox = itemEl.createEl("input", {
			type: "checkbox",
			attr: { id: `note-${note.id}` },
		});
		checkbox.checked = this.selectedNotes.has(note.id);
		this.itemCheckboxes.set(note.id, checkbox);
		checkbox.onchange = () => {
			if (checkbox.checked) {
				this.selectedNotes.add(note.id);
			} else {
				this.selectedNotes.delete(note.id);
			}
			this.updateSelectionUi();
		};

		const labelEl = itemEl.createEl("label", {
			attr: { for: `note-${note.id}` },
		});

		labelEl.createSpan({
			cls: "speaknotes-bulk-item-title",
			text: note.title,
		});

		const metaEl = labelEl.createSpan({
			cls: "speaknotes-bulk-item-meta",
		});
		metaEl.createSpan({ text: note.type });
		metaEl.createSpan({ text: " • " });
		metaEl.createSpan({
			text: DATE_FORMATTER.format(new Date(note.dateCreated)),
		});

		// O(1) check against pre-indexed export folder contents
		if (this.checkIfExported(note)) {
			itemEl.createSpan({
				cls: "speaknotes-bulk-item-exists",
				text: "Already in vault",
			});
		}

		return itemEl;
	}

	checkIfExported(note: SpeakNotesNote): boolean {
		if (this.exportedById.has(note.id)) return true;
		const sanitizedTitle = this.plugin.syncService.sanitizeFilename(note.title);
		return this.exportedBasenames.has(sanitizedTitle);
	}

	async exportSelected(): Promise<void> {
		if (this.selectedNotes.size === 0 || this.isExporting) return;

		this.isExporting = true;
		this.updateSelectionUi();

		const folderMap = new Map(this.folders.map((f) => [f.id, f]));
		const notesById = new Map(this.notes.map((n) => [n.id, n]));
		const exportContext = {
			localNotes: this.exportedById,
			ensuredFolders: new Set<string>(),
		};
		let successCount = 0;
		let errorCount = 0;

		for (const noteId of this.selectedNotes) {
			const note = notesById.get(noteId);
			if (!note) continue;

			try {
				await this.plugin.syncService.exportNoteToVault(note, folderMap, exportContext);
				successCount++;
			} catch (error) {
				console.error(`Failed to export note ${noteId}:`, error);
				errorCount++;
			}
		}

		this.isExporting = false;

		if (errorCount > 0) {
			new Notice(`Exported ${successCount} summaries, ${errorCount} failed`);
		} else {
			new Notice(`Successfully exported ${successCount} summaries`);
		}

		this.close();
	}

	onClose(): void {
		this.itemCheckboxes.clear();
		this.selectAllCheckboxEl = null;
		this.selectionCountEl = null;
		this.exportBtnEl = null;
		this.contentEl.empty();
	}
}
