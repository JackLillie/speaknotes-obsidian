/**
 * Import Modal
 * Import markdown notes from Obsidian to SpeakNotes
 */

import { App, Modal, Notice, TFile, Setting, requestUrl } from "obsidian";
import type SpeakNotesPlugin from "../main";
import type { ContentFormat, SpeakNotesFolder } from "../types/speaknotes";
import { CONTENT_FORMATS } from "../types/plugin";
import { captureException } from "../lib/sentry";

const IMPORT_CONCURRENCY = 3;
const FRONTMATTER_STRIP_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n/;

export class ImportModal extends Modal {
	plugin: SpeakNotesPlugin;
	file: TFile | null = null;
	files: TFile[] = [];
	folders: SpeakNotesFolder[] = [];
	selectedFormat: ContentFormat;
	selectedFolderId: string | null = null;
	isImporting = false;
	importMode: "single" | "multiple" = "single";
	selectedFiles: Set<string> = new Set();

	private isClosed = false;
	private folderSelectEl: HTMLSelectElement | null = null;
	private selectionCountEl: HTMLElement | null = null;
	private importBtnEl: HTMLButtonElement | null = null;
	private selectAllCbEl: HTMLInputElement | null = null;
	private fileCheckboxes = new Map<string, HTMLInputElement>();

	constructor(app: App, plugin: SpeakNotesPlugin, file?: TFile) {
		super(app);
		this.plugin = plugin;
		this.file = file || null;
		this.selectedFormat = plugin.settings.defaultFormat;
	}

	onOpen(): void {
		this.isClosed = false;

		// Compute local file list synchronously and render immediately (no blank modal while fetching folders).
		this.files = this.app.vault.getMarkdownFiles().filter((f) => {
			return !this.plugin.syncService.isInExportFolder(f.path);
		});

		this.render();

		// Load folders in the background and populate the dropdown in place.
		void this.plugin.api
			.getObsidianFolders()
			.then((foldersResponse) => {
				if (this.isClosed) return;
				const now = new Date();
				this.folders = foldersResponse.data.map((f) => ({
					id: f.id,
					name: f.name,
					parentId: f.parentId,
					createdAt: now,
					updatedAt: now,
				}));
				this.populateFolderDropdown();
			})
			.catch((error) => {
				console.error("Failed to load folders:", error);
			});
	}

	private populateFolderDropdown(): void {
		const selectEl = this.folderSelectEl;
		if (!selectEl) return;
		const prev = this.selectedFolderId || "";
		selectEl.empty();
		selectEl.createEl("option", { value: "", text: "No folder" });
		for (const folder of this.folders) {
			selectEl.createEl("option", { value: folder.id, text: folder.name });
		}
		selectEl.value = prev;
	}

	render(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("speaknotes-import-modal");
		this.fileCheckboxes.clear();
		this.folderSelectEl = null;
		this.selectionCountEl = null;
		this.importBtnEl = null;
		this.selectAllCbEl = null;

		contentEl.createEl("h2", { text: "Import to cloud" });

		if (this.file) {
			this.renderSingleFileMode();
		} else {
			this.renderMultipleFileMode();
		}
	}

	renderSingleFileMode(): void {
		const { contentEl } = this;
		if (!this.file) return;

		// File info
		const fileInfo = contentEl.createDiv("speaknotes-import-file-info");
		fileInfo.createEl("p", { text: `File: ${this.file.name}` });
		fileInfo.createEl("p", {
			cls: "speaknotes-file-path",
			text: this.file.path,
		});

		// Format selector
		new Setting(contentEl)
			.setName("Content format")
			.setDesc("How should the content be processed?")
			.addDropdown((dropdown) => {
				for (const format of CONTENT_FORMATS) {
					dropdown.addOption(format.value, format.label);
				}
				dropdown.setValue(this.selectedFormat);
				dropdown.onChange((value) => {
					this.selectedFormat = value as ContentFormat;
				});
			});

		// Folder selector
		new Setting(contentEl)
			.setName("Target folder")
			.setDesc("Which folder to import to")
			.addDropdown((dropdown) => {
				this.folderSelectEl = dropdown.selectEl;
				this.populateFolderDropdown();
				dropdown.onChange((value) => {
					this.selectedFolderId = value || null;
				});
			});

		// Actions
		const actionsEl = contentEl.createDiv("speaknotes-import-actions");

		const importBtn = actionsEl.createEl("button", {
			cls: "mod-cta",
			text: this.isImporting ? "Importing..." : "Import to cloud",
		});
		this.importBtnEl = importBtn;
		importBtn.disabled = this.isImporting;
		importBtn.onclick = () => this.importSingleFile();

		const cancelBtn = actionsEl.createEl("button", {
			text: "Cancel",
		});
		cancelBtn.onclick = () => this.close();
	}

	renderMultipleFileMode(): void {
		const { contentEl } = this;

		contentEl.createEl("p", {
			text: "Select Markdown files to import",
			cls: "speaknotes-import-desc",
		});

		// Format selector
		new Setting(contentEl)
			.setName("Content format")
			.setDesc("Format to apply to all imported notes")
			.addDropdown((dropdown) => {
				for (const format of CONTENT_FORMATS) {
					dropdown.addOption(format.value, format.label);
				}
				dropdown.setValue(this.selectedFormat);
				dropdown.onChange((value) => {
					this.selectedFormat = value as ContentFormat;
				});
			});

		// Folder selector
		new Setting(contentEl).setName("Target folder").addDropdown((dropdown) => {
			this.folderSelectEl = dropdown.selectEl;
			this.populateFolderDropdown();
			dropdown.onChange((value) => {
				this.selectedFolderId = value || null;
			});
		});

		// File list
		const listEl = contentEl.createDiv("speaknotes-import-list");

		if (this.files.length === 0) {
			listEl.createEl("p", {
				cls: "speaknotes-empty",
				text: "No Markdown files found outside the export folder",
			});
		} else {
			// Select all
			const selectAllEl = listEl.createDiv("speaknotes-select-all");
			const selectAllCb = selectAllEl.createEl("input", {
				type: "checkbox",
				attr: { id: "select-all-import" },
			});
			this.selectAllCbEl = selectAllCb;
			selectAllCb.checked =
				this.files.length > 0 && this.selectedFiles.size === this.files.length;
			selectAllCb.onchange = () => {
				if (selectAllCb.checked) {
					for (const f of this.files) this.selectedFiles.add(f.path);
					for (const cb of this.fileCheckboxes.values()) cb.checked = true;
				} else {
					this.selectedFiles.clear();
					for (const cb of this.fileCheckboxes.values()) cb.checked = false;
				}
				this.updateMultiSelectionUi();
			};
			selectAllEl.createEl("label", {
				text: `Select all (${this.files.length} files)`,
				attr: { for: "select-all-import" },
			});

			// Files (batched with DocumentFragment)
			const filesContainer = listEl.createDiv("speaknotes-import-files");
			const frag = createFragment();
			const visibleLimit = Math.min(this.files.length, 50);
			for (let i = 0; i < visibleLimit; i++) {
				const file = this.files[i];
				const itemEl = createDiv("speaknotes-import-item");

				const checkbox = itemEl.createEl("input", {
					type: "checkbox",
					attr: { id: `import-${file.path}` },
				});
				checkbox.checked = this.selectedFiles.has(file.path);
				this.fileCheckboxes.set(file.path, checkbox);
				checkbox.onchange = () => {
					if (checkbox.checked) {
						this.selectedFiles.add(file.path);
					} else {
						this.selectedFiles.delete(file.path);
					}
					this.updateMultiSelectionUi();
				};

				itemEl.createEl("label", {
					text: file.basename,
					attr: { for: `import-${file.path}` },
				});
				frag.appendChild(itemEl);
			}
			filesContainer.appendChild(frag);

			if (this.files.length > 50) {
				filesContainer.createEl("p", {
					cls: "speaknotes-import-more",
					text: `... and ${this.files.length - 50} more files`,
				});
			}
		}

		// Actions
		const actionsEl = contentEl.createDiv("speaknotes-import-actions");

		this.selectionCountEl = actionsEl.createSpan({
			text: `${this.selectedFiles.size} files selected`,
		});

		const importBtn = actionsEl.createEl("button", {
			cls: "mod-cta",
			text: this.isImporting ? "Importing..." : "Import selected",
		});
		this.importBtnEl = importBtn;
		importBtn.disabled = this.selectedFiles.size === 0 || this.isImporting;
		importBtn.onclick = () => this.importMultipleFiles();

		const cancelBtn = actionsEl.createEl("button", {
			text: "Cancel",
		});
		cancelBtn.onclick = () => this.close();
	}

	private updateMultiSelectionUi(): void {
		if (this.selectionCountEl) {
			this.selectionCountEl.textContent = `${this.selectedFiles.size} files selected`;
		}
		if (this.importBtnEl) {
			this.importBtnEl.disabled = this.selectedFiles.size === 0 || this.isImporting;
			this.importBtnEl.textContent = this.isImporting ? "Importing..." : "Import selected";
		}
		if (this.selectAllCbEl) {
			this.selectAllCbEl.checked =
				this.files.length > 0 && this.selectedFiles.size === this.files.length;
		}
	}

	async importSingleFile(): Promise<void> {
		if (!this.file || this.isImporting) return;

		this.isImporting = true;
		if (this.importBtnEl) {
			this.importBtnEl.disabled = true;
			this.importBtnEl.textContent = "Importing...";
		}

		try {
			const content = await this.app.vault.cachedRead(this.file);
			await this.importContent(this.file.basename, content);
			new Notice(`Imported "${this.file.basename}" to SpeakNotes`);
			this.close();
		} catch (error) {
			console.error("Import failed:", error);
			captureException(error, { stage: "import single file" });
			new Notice(`Import failed: ${(error as Error).message}`);
			this.isImporting = false;
			if (this.importBtnEl) {
				this.importBtnEl.disabled = false;
				this.importBtnEl.textContent = "Import to cloud";
			}
		}
	}

	async importMultipleFiles(): Promise<void> {
		if (this.selectedFiles.size === 0 || this.isImporting) return;

		this.isImporting = true;
		this.updateMultiSelectionUi();

		const paths = Array.from(this.selectedFiles);
		let nextIndex = 0;
		let successCount = 0;
		let errorCount = 0;

		const worker = async (): Promise<void> => {
			while (nextIndex < paths.length) {
				const filePath = paths[nextIndex++];
				const file = this.app.vault.getAbstractFileByPath(filePath);
				if (!(file instanceof TFile)) continue;

				try {
					const content = await this.app.vault.cachedRead(file);
					await this.importContent(file.basename, content);
					successCount++;
				} catch (error) {
					console.error(`Failed to import ${filePath}:`, error);
					errorCount++;
				}
			}
		};

		const workers = Math.min(IMPORT_CONCURRENCY, paths.length);
		await Promise.all(Array.from({ length: workers }, worker));

		this.isImporting = false;

		if (errorCount > 0) {
			new Notice(`Imported ${successCount} files, ${errorCount} failed`);
		} else {
			new Notice(`Successfully imported ${successCount} files`);
		}

		this.close();
	}

	async importContent(title: string, content: string): Promise<void> {
		const cleanContent = this.removeFrontmatter(content);

		const response = await requestUrl({
			url: `${this.plugin.settings.apiUrl}/api/v1/notes/import`,
			method: "POST",
			headers: {
				Authorization: `Bearer ${this.plugin.settings.firebaseToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				title,
				content: cleanContent,
				format: this.selectedFormat,
				folderId: this.selectedFolderId,
				source: "obsidian-import",
			}),
			throw: false,
		});

		if (response.status < 200 || response.status >= 300) {
			throw new Error(`API error: ${response.status} - ${response.text}`);
		}
	}

	removeFrontmatter(content: string): string {
		const frontmatterMatch = content.match(FRONTMATTER_STRIP_RE);
		if (frontmatterMatch) {
			return content.slice(frontmatterMatch[0].length).trim();
		}
		return content.trim();
	}

	onClose(): void {
		this.isClosed = true;
		this.fileCheckboxes.clear();
		this.folderSelectEl = null;
		this.selectionCountEl = null;
		this.importBtnEl = null;
		this.selectAllCbEl = null;
		this.contentEl.empty();
	}
}
