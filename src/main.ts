/**
 * SpeakNotes Plugin for Obsidian
 * Main entry point
 */

import { Notice, Plugin, TFile, MarkdownView } from "obsidian";
import { SpeakNotesAPI } from "./api/client";
import { addBreadcrumb, captureException, initSentry, setSentryUser } from "./lib/sentry";
import { SidebarView, VIEW_TYPE_SIDEBAR } from "./views/sidebar";
import { RecorderModal } from "./views/recorder";
import { ExportModal } from "./views/export-modal";
import { BulkExportModal } from "./views/bulk-export-modal";
import { ImportModal } from "./views/import-modal";
import { StatusBarManager } from "./views/status-bar";
import { SyncService } from "./services/sync";
import { SettingsTab, DEFAULT_SETTINGS, type SpeakNotesSettings } from "./settings";
import type { SpeakNotesNote } from "./types/speaknotes";

const AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "wav", "ogg", "webm", "aac", "flac"]);
const VIDEO_EXTENSIONS = new Set(["mp4", "mov", "webm", "mkv", "avi"]);
const EMBED_CACHE_TTL_MS = 60_000;
const EMBED_CACHE_MAX = 50;
const FRONTMATTER_DEBOUNCE_MS = 2_000;
const SELF_WRITE_SUPPRESS_MS = 1_500;

export default class SpeakNotesPlugin extends Plugin {
	settings: SpeakNotesSettings = DEFAULT_SETTINGS;
	api!: SpeakNotesAPI;
	syncService!: SyncService;
	statusBarManager!: StatusBarManager;
	settingsTab!: SettingsTab;
	private startupSyncTimeoutId: number | null = null;
	private pendingFrontmatterTimers = new Map<string, number>();
	private recentlyTouchedPaths = new Map<string, number>();
	private embedCache = new Map<string, { note: SpeakNotesNote; fetchedAt: number }>();

	async onload(): Promise<void> {
		await this.loadSettings();
		await this.migrateLegacyAuth();

		initSentry(this.manifest.version);
		if (this.settings.userId) {
			setSentryUser({
				id: this.settings.userId,
				email: this.settings.userEmail || undefined,
			});
		}

		// Initialize API client
		this.api = new SpeakNotesAPI({
			baseUrl: this.settings.apiUrl || "https://api.speaknotes.io",
			apiKey: this.settings.apiKey,
		});

		// Initialize sync service (pass saveSettings so incremental sync cursor persists across restarts)
		this.syncService = new SyncService(this.app, this.api, this.settings, () => this.saveSettings());

		// Initialize status bar
		this.statusBarManager = new StatusBarManager(this, this.syncService);
		this.statusBarManager.setConnected(this.isConnected());
		this.statusBarManager.init();

		// Register sidebar view
		this.registerView(VIEW_TYPE_SIDEBAR, (leaf) => new SidebarView(leaf, this));

		// Add ribbon icon
		this.addRibbonIcon("microphone", "Record voice memo", () => {
			new RecorderModal(this.app, this).open();
		});

		// Add commands
		this.addCommand({
			id: "open-sidebar",
			name: "Open library",
			callback: () => {
				void this.activateSidebar();
			},
		});

		this.addCommand({
			id: "record-voice-memo",
			name: "Record voice memo",
			callback: () => new RecorderModal(this.app, this).open(),
		});

		this.addCommand({
			id: "export-current-note",
			name: "Export current note",
			editorCallback: (editor) => {
				const view = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (view) {
					new ExportModal(this.app, this, editor, view.file || undefined).open();
				}
			},
		});

		this.addCommand({
			id: "sync-library",
			name: "Sync library",
			callback: () => {
				void (async () => {
					this.statusBarManager.setStatus("syncing");
					try {
						await this.syncService.sync();
						this.statusBarManager.setStatus("success");
					} catch {
						this.statusBarManager.setStatus("error");
					}
				})();
			},
		});

		this.addCommand({
			id: "bulk-export",
			name: "Bulk export summaries",
			callback: () => new BulkExportModal(this.app, this).open(),
		});

		this.addCommand({
			id: "import-notes",
			name: "Import summaries",
			callback: () => new ImportModal(this.app, this).open(),
		});

		// Register custom code block for embeds
		this.registerMarkdownCodeBlockProcessor("speaknotes", async (source, el) => {
			await this.renderSpeakNotesEmbed(source, el);
		});

		// Context menu for audio files
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (file instanceof TFile && this.isAudioFile(file)) {
					menu.addItem((item) => {
						item
							.setTitle("Transcribe audio")
							.setIcon("microphone")
							.onClick(() => {
								new ExportModal(this.app, this, undefined, file).open();
							});
					});
				}
			})
		);

		// Track file modifications for two-way sync
		// When a synced file is edited, update its "updated" timestamp in frontmatter
		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				if (file instanceof TFile && this.settings.enableTwoWaySync) {
					void this.handleFileModification(file);
				}
			})
		);

		// Track file renames for two-way sync
		// When a synced file is renamed, update its "updated" timestamp in frontmatter
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				if (file instanceof TFile && this.settings.enableTwoWaySync) {
					void this.handleFileRename(file, oldPath);
				}
			})
		);

		// Settings tab
		this.settingsTab = new SettingsTab(this.app, this);
		this.addSettingTab(this.settingsTab);

		// Register protocol handler for OAuth callback
		this.registerObsidianProtocolHandler("speaknotes-auth-callback", (params) => {
			void this.handleAuthCallback(params);
		});

		// Auto-sync on startup after Obsidian layout is ready so startup indexing isn't contended
		if (this.settings.autoSync && this.isConnected()) {
			this.app.workspace.onLayoutReady(() => {
				this.startupSyncTimeoutId = window.setTimeout(() => {
					this.startupSyncTimeoutId = null;
					if (this.isConnected()) {
						void this.syncService.sync();
					}
				}, 5000);
			});
		}

		// Start periodic sync if configured
		if (this.settings.syncInterval > 0 && this.isConnected()) {
			this.syncService.startPeriodicSync();
		}

	}

	onunload(): void {
		if (this.startupSyncTimeoutId !== null) {
			window.clearTimeout(this.startupSyncTimeoutId);
			this.startupSyncTimeoutId = null;
		}
		for (const timerId of this.pendingFrontmatterTimers.values()) {
			window.clearTimeout(timerId);
		}
		this.pendingFrontmatterTimers.clear();
		this.recentlyTouchedPaths.clear();
		this.embedCache.clear();
		this.syncService.stopPeriodicSync();
		this.statusBarManager.destroy();
	}

	clearEmbedCache(): void {
		this.embedCache.clear();
	}

	async loadSettings(): Promise<void> {
		const data = (await this.loadData()) as Partial<SpeakNotesSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data ?? {});
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		this.syncService.updateSettings(this.settings);
		this.statusBarManager.setConnected(this.isConnected());
	}

	isConnected(): boolean {
		return Boolean(this.settings.apiKey && this.settings.userId);
	}

	/**
	 * Versions before 2.0 stored a Firebase ID token that the new API doesn't accept (and that expired hourly anyway):
	 * drop it so the settings tab asks for a new connect code.
	 */
	async migrateLegacyAuth(): Promise<void> {
		if (this.settings.firebaseToken === undefined) return;
		const wasConnected = Boolean(this.settings.firebaseToken) && !this.settings.apiKey;
		delete this.settings.firebaseToken;
		if (wasConnected) {
			this.settings.userId = "";
			this.settings.userEmail = "";
			this.settings.lastSyncCursor = "";
			new Notice("The plugin was updated. Reconnect your account in the plugin settings.");
		}
		await this.saveData(this.settings);
	}

	async activateSidebar(): Promise<void> {
		const { workspace } = this.app;

		let leaf = workspace.getLeavesOfType(VIEW_TYPE_SIDEBAR)[0];

		if (!leaf) {
			const rightLeaf = workspace.getRightLeaf(false);
			if (rightLeaf) {
				leaf = rightLeaf;
				await leaf.setViewState({
					type: VIEW_TYPE_SIDEBAR,
					active: true,
				});
			}
		}

		if (leaf) {
			await workspace.revealLeaf(leaf);
		}
	}

	async renderSpeakNotesEmbed(source: string, el: HTMLElement): Promise<void> {
		const noteId = source.trim();
		if (!noteId) return;

		try {
			const cached = this.embedCache.get(noteId);
			let note: SpeakNotesNote;
			if (cached && Date.now() - cached.fetchedAt < EMBED_CACHE_TTL_MS) {
				note = cached.note;
			} else {
				note = await this.api.getNote(noteId);
				if (this.embedCache.size >= EMBED_CACHE_MAX) {
					const oldestKey = this.embedCache.keys().next().value;
					if (oldestKey !== undefined) this.embedCache.delete(oldestKey);
				}
				this.embedCache.set(noteId, { note, fetchedAt: Date.now() });
			}

			const container = el.createDiv({ cls: "speaknotes-embed" });
			container.createEl("h4", { text: note.title });
			container.createEl("p", { text: note.summary });

			const meta = container.createDiv({ cls: "speaknotes-embed-meta" });
			meta.createSpan({ text: `Type: ${note.type}` });
			meta.createSpan({
				text: ` | Created: ${new Date(note.dateCreated).toLocaleDateString()}`,
			});
		} catch {
			el.createDiv({
				cls: "speaknotes-embed-error",
				text: "Failed to load SpeakNotes content",
			});
		}
	}

	isAudioFile(file: TFile): boolean {
		return AUDIO_EXTENSIONS.has(file.extension.toLowerCase());
	}

	isVideoFile(file: TFile): boolean {
		return VIDEO_EXTENSIONS.has(file.extension.toLowerCase());
	}

	/**
	 * obsidian://speaknotes-auth-callback?code=XXXXXXXX from speaknotes.io/auth/obsidian: the one-time connect code,
	 * exchanged here for this vault's API key. (The key itself never travels in a URL.)
	 */
	async handleAuthCallback(params: Record<string, string>): Promise<void> {
		const code = params.code;
		addBreadcrumb("auth callback received", { hasCode: !!code, hasLegacyToken: !!params.token });
		if (!code) {
			new Notice(params.token ? "Copy the code shown on speaknotes.io into the plugin settings to connect." : "Login failed, please try again.");
			return;
		}
		try {
			const result = await this.api.exchangeConnectCode(code.trim().toUpperCase(), this.app.vault.getName(), this.manifest.version);
			await this.completeConnection(result);
		} catch (error) {
			captureException(error, { stage: "exchange connect code" });
			new Notice((error as Error).message || "Login failed, please try again.");
		}
	}

	/** Stores the vault's key, registers the connection and runs the first sync. */
	async completeConnection(result: { apiKey: string; userId: string; email: string }): Promise<void> {
		const { apiKey, userId, email } = result;
		try {
			const switchedAccount = Boolean(this.settings.userId && this.settings.userId !== userId);
			this.settings.apiKey = apiKey;
			this.settings.userId = userId;
			this.settings.userEmail = email || "";
			if (switchedAccount) {
				this.settings.lastSyncTimestamp = 0;
				this.settings.lastSyncCursor = "";
			}

			await this.saveSettings();
			this.clearEmbedCache();
			setSentryUser({ id: userId, email: email || undefined });

			this.api.setApiKey(apiKey);

			try {
				await this.api.connectObsidian(this.app.vault.getName());
			} catch (error) {
				console.error("Failed to register Obsidian integration:", error);
				captureException(error, { stage: "connectObsidian", userId });
			}

			this.statusBarManager.setConnected(true);
			this.statusBarManager.setStatus("syncing");

			try {
				await this.syncService.sync();
				this.statusBarManager.setStatus("success");
			} catch (error) {
				this.statusBarManager.setStatus("error");
				captureException(error, { stage: "initial sync", userId });
			}

			if (this.settings.syncInterval > 0) {
				this.syncService.startPeriodicSync();
			}

			// eslint-disable-next-line @typescript-eslint/no-deprecated -- required for Obsidian minAppVersion 1.7.2
			this.settingsTab.display();
			new Notice("Successfully connected!");
		} catch (error) {
			captureException(error, { stage: "completeConnection", userId });
			new Notice("Login failed, please try again.");
		}
	}

	openSettings(): void {
		// Open the settings tab
		const { setting } = this.app as unknown as {
			setting: { open: () => void; openTabById: (id: string) => void };
		};
		if (setting) {
			setting.open();
			setting.openTabById(this.manifest.id);
		}
	}

	/**
	 * Handle file modification for two-way sync.
	 * Uses metadataCache to skip non-synced files with zero disk I/O, ignores SyncService writes,
	 * and debounces per-file frontmatter timestamp updates so typing never thrashes disk.
	 */
	private isSelfTriggeredModify(path: string): boolean {
		if (this.syncService.isWritingPath(path)) return true;
		const touchedAt = this.recentlyTouchedPaths.get(path);
		if (touchedAt === undefined) return false;
		if (Date.now() - touchedAt < SELF_WRITE_SUPPRESS_MS) return true;
		this.recentlyTouchedPaths.delete(path);
		return false;
	}

	async handleFileModification(file: TFile): Promise<void> {
		if (file.extension !== "md") return;
		if (!this.syncService.isInExportFolder(file.path)) return;
		if (this.isSelfTriggeredModify(file.path)) return;

		await this.scheduleFrontmatterTimestampUpdate(file);
	}

	/**
	 * Handle file rename for two-way sync.
	 * Updates the "updated" timestamp when a synced file is renamed (title change).
	 */
	async handleFileRename(file: TFile, oldPath: string): Promise<void> {
		if (file.extension !== "md") return;

		const inExportFolder =
			this.syncService.isInExportFolder(file.path) ||
			this.syncService.isInExportFolder(oldPath);
		if (!inExportFolder) return;
		if (this.isSelfTriggeredModify(file.path)) return;

		// Transfer any pending timer from oldPath to new path
		const prevTimer = this.pendingFrontmatterTimers.get(oldPath);
		if (prevTimer !== undefined) {
			window.clearTimeout(prevTimer);
			this.pendingFrontmatterTimers.delete(oldPath);
		}

		await this.scheduleFrontmatterTimestampUpdate(file);
	}

	private async scheduleFrontmatterTimestampUpdate(file: TFile): Promise<void> {
		// Fast O(1) check via Obsidian metadataCache before touching disk
		const cache = this.app.metadataCache.getFileCache(file);
		let noteId: string | undefined;
		if (cache) {
			const rawId: unknown = cache.frontmatter?.speaknotes_id;
			const parsedId =
				typeof rawId === "string"
					? rawId.trim()
					: typeof rawId === "number"
						? String(rawId)
						: "";
			if (!parsedId) return;
			noteId = parsedId;
		} else {
			const meta = await this.syncService.readFrontmatterMeta(file);
			if (!meta.id) return;
			noteId = meta.id;
		}

		this.syncService.markLocalChange(noteId);

		const existingTimer = this.pendingFrontmatterTimers.get(file.path);
		if (existingTimer !== undefined) {
			window.clearTimeout(existingTimer);
		}

		const path = file.path;
		const timerId = window.setTimeout(() => {
			this.pendingFrontmatterTimers.delete(path);
			void this.flushFrontmatterTimestamp(file);
		}, FRONTMATTER_DEBOUNCE_MS);
		this.pendingFrontmatterTimers.set(path, timerId);
	}

	private async flushFrontmatterTimestamp(file: TFile): Promise<void> {
		if (this.syncService.isWritingPath(file.path)) return;
		try {
			this.recentlyTouchedPaths.set(file.path, Date.now());
			await this.app.fileManager.processFrontMatter(
				file,
				(frontmatter: Record<string, unknown>) => {
					if (!frontmatter.speaknotes_id) return;
					if ("updated" in frontmatter) {
						frontmatter.updated = new Date().toISOString();
					}
				}
			);
			this.recentlyTouchedPaths.set(file.path, Date.now());
		} catch (error) {
			console.error("Failed to update frontmatter timestamp:", error);
		}
	}
}
