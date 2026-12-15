import { describe, expect, mock, test } from "bun:test";

// Lightweight runtime stubs for Obsidian classes (obsidian ships types only; runtime lives in the desktop/mobile app).
class MockTAbstractFile {
	path: string;
	name: string;
	constructor(path: string) {
		this.path = path;
		this.name = path.split("/").pop() ?? path;
	}
}

class MockTFile extends MockTAbstractFile {
	basename: string;
	extension: string;
	constructor(path: string) {
		super(path);
		const dot = this.name.lastIndexOf(".");
		this.basename = dot >= 0 ? this.name.slice(0, dot) : this.name;
		this.extension = dot >= 0 ? this.name.slice(dot + 1) : "";
	}
}

class MockTFolder extends MockTAbstractFile {
	children: MockTAbstractFile[] = [];
}

class MockNotice {
	message: string;
	constructor(message: string) {
		this.message = message;
	}
}

class MockPluginSettingTab {}
class MockSetting {}
class MockModal {}

interface RecordedRequest {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string | ArrayBuffer;
}

const requestUrlCalls: RecordedRequest[] = [];
let requestUrlHandler: (params: RecordedRequest) => {
	status: number;
	json: unknown;
	text: string;
} = () => ({ status: 200, json: { data: [] }, text: "{}" });

mock.module("obsidian", () => ({
	TAbstractFile: MockTAbstractFile,
	TFile: MockTFile,
	TFolder: MockTFolder,
	Notice: MockNotice,
	PluginSettingTab: MockPluginSettingTab,
	Setting: MockSetting,
	Modal: MockModal,
	requestUrl: async (params: RecordedRequest) => {
		requestUrlCalls.push({
			url: params.url,
			method: params.method,
			headers: params.headers,
			body: params.body,
		});
		return requestUrlHandler(params);
	},
}));

const { SyncService, deltaCursorFor } = await import("../src/services/sync");
const { SpeakNotesAPI, ApiError } = await import("../src/api/client");
const { webUrlFor } = await import("../src/settings");
const { getFormattedContent, structuredContentToMarkdown, getFormatLabel } = await import(
	"../src/utils/markdown"
);
const { initSentry, isSentryInitialized, pluginFailure, resetDiagnostics } = await import(
	"../src/lib/sentry"
);
const { DEFAULT_SETTINGS } = await import("../src/types/plugin");
import type { SpeakNotesNote } from "../src/types/speaknotes";
import type { App } from "obsidian";

function makeNote(overrides: Partial<SpeakNotesNote> & { id: string }): SpeakNotesNote {
	return {
		title: `Note ${overrides.id}`,
		summary: `Summary for ${overrides.id}`,
		originalTranscription: `Transcript for ${overrides.id}`,
		status: "Done",
		type: "audio",
		dateCreated: "2026-12-10T10:00:00.000Z",
		updatedAt: "2026-12-10T10:00:00.000Z",
		...overrides,
	};
}

function makeFakeVault() {
	const files = new Map<string, { file: MockTFile; content: string; frontmatter?: Record<string, unknown> }>();
	const folders = new Map<string, MockTFolder>();
	let readCount = 0;
	let cachedReadCount = 0;
	let getMarkdownFilesCount = 0;
	let modifyCount = 0;
	let createCount = 0;

	const ensureFolderObj = (folderPath: string): MockTFolder => {
		const existing = folders.get(folderPath);
		if (existing) return existing;
		const folder = new MockTFolder(folderPath);
		folders.set(folderPath, folder);
		const slash = folderPath.lastIndexOf("/");
		if (slash > 0) {
			const parent = ensureFolderObj(folderPath.slice(0, slash));
			if (!parent.children.includes(folder)) parent.children.push(folder);
		}
		return folder;
	};

	const addFile = (path: string, content: string, frontmatter?: Record<string, unknown>) => {
		const file = new MockTFile(path);
		files.set(path, { file, content, frontmatter });
		const slash = path.lastIndexOf("/");
		if (slash > 0) {
			const parent = ensureFolderObj(path.slice(0, slash));
			parent.children.push(file);
		}
		return file;
	};

	const app = {
		vault: {
			getAbstractFileByPath: (path: string) => files.get(path)?.file ?? folders.get(path) ?? null,
			getMarkdownFiles: () => {
				getMarkdownFilesCount++;
				return Array.from(files.values()).map((e) => e.file);
			},
			read: async (file: MockTFile) => {
				readCount++;
				return files.get(file.path)?.content ?? "";
			},
			cachedRead: async (file: MockTFile) => {
				cachedReadCount++;
				return files.get(file.path)?.content ?? "";
			},
			modify: async (file: MockTFile, content: string) => {
				modifyCount++;
				const entry = files.get(file.path);
				if (entry) entry.content = content;
			},
			create: async (path: string, content: string) => {
				createCount++;
				return addFile(path, content);
			},
			createFolder: async (path: string) => {
				ensureFolderObj(path);
			},
		},
		metadataCache: {
			getFileCache: (file: MockTFile) => {
				const fm = files.get(file.path)?.frontmatter;
				return fm ? { frontmatter: fm } : null;
			},
		},
	} as unknown as App;

	return {
		app,
		addFile,
		files,
		stats: () => ({
			readCount,
			cachedReadCount,
			getMarkdownFilesCount,
			modifyCount,
			createCount,
		}),
	};
}

describe("obsidian SyncService performance & incremental sync", () => {
	test("findSyncedNotes uses TFolder + metadataCache with ZERO disk reads and ignores sibling prefix folders", async () => {
		const fake = makeFakeVault();
		fake.addFile("SpeakNotes/Note A.md", "---\nspeaknotes_id: a\n---\nbody", {
			speaknotes_id: "a",
			updated: "2026-12-10T10:00:00.000Z",
		});
		fake.addFile("SpeakNotes/Work/Note B.md", "---\nspeaknotes_id: b\n---\nbody", {
			speaknotes_id: "b",
			updated: "2026-12-10T10:00:00.000Z",
		});
		// Sibling folder starting with "SpeakNotes" MUST be ignored!
		fake.addFile("SpeakNotesArchive/Old.md", "---\nspeaknotes_id: old\n---\nbody", {
			speaknotes_id: "old",
		});
		// Unrelated vault files (simulate large vault)
		for (let i = 0; i < 100; i++) {
			fake.addFile(`Journal/day-${i}.md`, "daily note");
		}

		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com", apiKey: "sn_live_test" });
		const sync = new SyncService(fake.app, api, { ...DEFAULT_SETTINGS, exportFolder: "SpeakNotes" });

		const synced = await sync.findSyncedNotes();
		expect(Array.from(synced.keys()).sort()).toEqual(["a", "b"]);
		expect(sync.isInExportFolder("SpeakNotesArchive/Old.md")).toBe(false);
		expect(sync.isInExportFolder("SpeakNotes/Work/Note B.md")).toBe(true);

		const stats = fake.stats();
		expect(stats.readCount).toBe(0);
		expect(stats.cachedReadCount).toBe(0);
		expect(stats.getMarkdownFilesCount).toBe(0);
	});

	test("sync() performs ONE notes fetch (not two), uses incremental updatedAfter + includeTranscript=false, and persists cursor", async () => {
		const fake = makeFakeVault();
		fake.addFile("SpeakNotes/Note 1.md", "---\nspeaknotes_id: n1\nupdated: 2026-12-10T10:00:00.000Z\n---\nSummary 1", {
			speaknotes_id: "n1",
			updated: "2026-12-10T10:00:00.000Z",
			pinned: false,
		});

		const calls: Array<{ method: string; params?: unknown }> = [];
		const serverNotes = [
			makeNote({ id: "n1", title: "Note 1", updatedAt: "2026-12-10T10:00:00.000Z" }),
			makeNote({ id: "n2", title: "Note 2", updatedAt: "2026-12-14T12:00:00.000Z" }),
		];

		const mockApi = {
			getObsidianFolders: async () => {
				calls.push({ method: "folders" });
				return { data: [] };
			},
			getObsidianNotes: async (params?: unknown) => {
				calls.push({ method: "notes", params });
				const p = params as { updatedAfter?: string } | undefined;
				return {
					data: p?.updatedAfter ? [] : serverNotes,
					count: p?.updatedAfter ? 0 : serverNotes.length,
					hasMore: false,
				};
			},
			getNote: async (id: string) => {
				calls.push({ method: "getNote", params: id });
				return serverNotes[0];
			},
			updateNote: async (id: string, patch: unknown) => {
				calls.push({ method: "updateNote", params: { id, patch } });
				return { success: true, note: serverNotes[0] };
			},
			recordSync: async () => {
				calls.push({ method: "recordSync" });
				return { success: true };
			},
		} as unknown as InstanceType<typeof SpeakNotesAPI>;

		let persistedCount = 0;
		const settings = {
			...DEFAULT_SETTINGS,
			userId: "u1",
			apiKey: "sn_live_123",
			includeTranscription: false,
			enableTwoWaySync: true,
			lastSyncCursor: "",
			lastSyncTimestamp: 0,
		};

		const sync = new SyncService(fake.app, mockApi, settings, async () => {
			persistedCount++;
		});

		// First sync (cold): fetches notes ONCE even with enableTwoWaySync=true, omits transcripts, creates n2
		await sync.sync();
		const noteCalls1 = calls.filter((c) => c.method === "notes");
		expect(noteCalls1.length).toBe(1);
		expect((noteCalls1[0]?.params as { includeTranscript?: boolean }).includeTranscript).toBe(false);
		expect((noteCalls1[0]?.params as { updatedAfter?: string }).updatedAfter).toBeUndefined();
		expect(settings.lastSyncCursor).toBe("2026-12-14T12:00:00.000Z");
		expect(persistedCount).toBe(1);
		expect(fake.stats().createCount).toBe(1);
		// Zero disk reads for already-cached n1 during initial sync!
		expect(fake.stats().readCount).toBe(0);
		expect(fake.stats().cachedReadCount).toBe(0);

		// Second sync (incremental): sends updatedAfter with 2s overlap and performs 0 getNote/updateNote/disk-read work!
		calls.length = 0;
		await sync.sync();
		const noteCalls2 = calls.filter((c) => c.method === "notes");
		expect(noteCalls2.length).toBe(1);
		expect((noteCalls2[0]?.params as { updatedAfter?: string }).updatedAfter).toBe(
			deltaCursorFor("2026-12-14T12:00:00.000Z")
		);
		expect(calls.filter((c) => c.method === "getNote").length).toBe(0);
		expect(calls.filter((c) => c.method === "updateNote").length).toBe(0);
	});

	test("applyTemplate performs safe single-pass substitution (handles $& and {{summary}} in title)", () => {
		const fake = makeFakeVault();
		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com", apiKey: "sn_live_test" });
		const sync = new SyncService(fake.app, api, {
			...DEFAULT_SETTINGS,
			exportTemplate: "# {{title}}\n\n{{summary}}\n\n{{transcription}}",
			includeTranscription: false,
		});

		const rendered = sync.applyTemplate(
			makeNote({
				id: "n1",
				title: "Budget $& {{summary}} $$100",
				summary: "Revenue grew $& by 20%",
				originalTranscription: "Should not appear",
			})
		);

		expect(rendered).toBe("# Budget $& {{summary}} $$100\n\nRevenue grew $& by 20%\n\n");
	});

	test("incremental two-way sync pushes ONLY locally edited notes without touching untouched files", async () => {
		const fake = makeFakeVault();
		fake.addFile(
			"SpeakNotes/Untouched.md",
			"---\nspeaknotes_id: n1\nupdated: 2026-12-10T10:00:00.000Z\n---\nOld body",
			{ speaknotes_id: "n1", updated: "2026-12-10T10:00:00.000Z", pinned: false }
		);
		fake.addFile(
			"SpeakNotes/Edited.md",
			"---\nspeaknotes_id: n2\nupdated: 2026-12-14T13:00:00.000Z\n---\nUpdated local summary",
			{ speaknotes_id: "n2", updated: "2026-12-14T13:00:00.000Z", pinned: false }
		);

		const getNoteIds: string[] = [];
		const pushed: Array<{ id: string; data: unknown }> = [];
		const mockApi = {
			getObsidianFolders: async () => ({ data: [] }),
			getObsidianNotes: async () => ({ data: [], count: 0, hasMore: false }),
			getNote: async (id: string) => {
				getNoteIds.push(id);
				return makeNote({
					id,
					title: "Edited",
					summary: "Old server summary",
					updatedAt: "2026-12-14T11:00:00.000Z",
				});
			},
			updateNote: async (id: string, data: unknown) => {
				pushed.push({ id, data });
				return { success: true, note: makeNote({ id }) };
			},
			recordSync: async () => ({ success: true }),
		} as unknown as InstanceType<typeof SpeakNotesAPI>;

		const settings = {
			...DEFAULT_SETTINGS,
			userId: "u1",
			apiKey: "sn_live_tok",
			enableTwoWaySync: true,
			lastSyncCursor: "2026-12-14T12:00:00.000Z",
			lastSyncTimestamp: Date.parse("2026-12-14T12:00:00.000Z"),
		};
		const sync = new SyncService(fake.app, mockApi, settings);
		sync.markLocalChange("n2");

		await sync.sync();

		expect(getNoteIds).toEqual(["n2"]);
		expect(pushed).toEqual([{ id: "n2", data: { summary: "Updated local summary" } }]);
		// Only Edited.md was read from disk (1 cachedRead); Untouched.md had 0 reads!
		expect(fake.stats().cachedReadCount).toBe(1);
		expect(fake.stats().readCount).toBe(0);
	});

	test("batch exportNoteToVault with ExportContext avoids O(N^2) vault scans", async () => {
		const fake = makeFakeVault();
		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com", apiKey: "sn_live_tok" });
		const sync = new SyncService(fake.app, api, { ...DEFAULT_SETTINGS, exportFolder: "SpeakNotes" });

		const localNotes = await sync.findSyncedNotes();
		const ensuredFolders = new Set<string>();
		const folderMap = new Map<string, { id: string; name: string }>();

		for (let i = 0; i < 20; i++) {
			await sync.exportNoteToVault(makeNote({ id: `batch-${i}`, title: `Batch Note ${i}` }), folderMap, {
				localNotes,
				ensuredFolders,
			});
		}

		expect(localNotes.size).toBe(20);
		expect(fake.stats().createCount).toBe(20);
		expect(fake.stats().readCount).toBe(0);
		expect(fake.stats().cachedReadCount).toBe(0);
		expect(fake.stats().getMarkdownFilesCount).toBe(0);
	});
	test("getFormat falls back to styleId for notes returned by GET /v1/notes/:id", () => {
		const fake = makeFakeVault();
		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com", apiKey: "sn_live_tok" });
		const sync = new SyncService(fake.app, api, { ...DEFAULT_SETTINGS });

		expect(sync.getFormat(makeNote({ id: "n1", format: "bulletpoints", styleId: "blog-post" }))).toBe("bulletpoints");
		expect(sync.getFormat(makeNote({ id: "n2", styleId: "meeting-notes" }))).toBe("meeting-notes");
		expect(sync.getFormat(makeNote({ id: "n3" }))).toBe("note");
	});
});

describe("obsidian SpeakNotesAPI v1 routes, auth & caching", () => {
	test("getObsidianFolders uses /v1 route, normalizes null parentId, caches within TTL, deduplicates, and invalidates", async () => {
		requestUrlCalls.length = 0;
		requestUrlHandler = () => ({
			status: 200,
			json: { data: [{ id: "f1", name: "Meetings", parentId: null }] },
			text: "{}",
		});

		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com/", apiKey: "sn_live_tok" });
		const [a, b] = await Promise.all([api.getObsidianFolders(), api.getObsidianFolders()]);
		expect(a.data).toEqual([{ id: "f1", name: "Meetings", parentId: undefined }]);
		expect(b.data).toEqual([{ id: "f1", name: "Meetings", parentId: undefined }]);
		expect(requestUrlCalls.length).toBe(1);
		expect(requestUrlCalls[0]?.url).toBe("https://api.example.com/v1/integrations/obsidian/folders");
		expect(requestUrlCalls[0]?.headers?.Authorization).toBe("Bearer sn_live_tok");

		const c = await api.getObsidianFolders();
		expect(c.data[0]?.name).toBe("Meetings");
		expect(requestUrlCalls.length).toBe(1);

		await api.getObsidianFolders({ force: true });
		expect(requestUrlCalls.length).toBe(2);

		// Changing API key or base URL invalidates cache
		api.setApiKey("sn_live_other");
		await api.getObsidianFolders();
		expect(requestUrlCalls.length).toBe(3);
		expect(requestUrlCalls[2]?.headers?.Authorization).toBe("Bearer sn_live_other");

		api.setBaseUrl("https://api-staging.example.com/");
		await api.getObsidianFolders();
		expect(requestUrlCalls.length).toBe(4);
		expect(requestUrlCalls[3]?.url).toBe("https://api-staging.example.com/v1/integrations/obsidian/folders");
	});

	test("getObsidianNotes uses /v1 route and emits status, limit, updatedAfter, includeTranscript=false", async () => {
		requestUrlCalls.length = 0;
		requestUrlHandler = () => ({
			status: 200,
			json: { data: [], count: 0, hasMore: false },
			text: "{}",
		});
		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com", apiKey: "sn_live_tok" });
		await api.getObsidianNotes({
			status: "Done",
			limit: 500,
			updatedAfter: "2026-12-14T10:00:00.000Z",
			includeTranscript: false,
		});
		expect(requestUrlCalls[0]?.url).toStartWith("https://api.example.com/v1/integrations/obsidian/notes?");
		expect(requestUrlCalls[0]?.url).toContain("status=Done");
		expect(requestUrlCalls[0]?.url).toContain("limit=500");
		expect(requestUrlCalls[0]?.url).toContain("includeTranscript=false");
		expect(requestUrlCalls[0]?.url).toContain("updatedAfter=2026-12-14T10%3A00%3A00.000Z");
		expect(requestUrlCalls[0]?.headers?.Authorization).toBe("Bearer sn_live_tok");
	});

	test("missing apiKey and 401 responses throw ApiError with AUTH_EXPIRED", async () => {
		requestUrlCalls.length = 0;
		const unauthed = new SpeakNotesAPI({ baseUrl: "https://api.example.com", apiKey: "" });
		let missingErr: unknown;
		try {
			await unauthed.getObsidianStatus();
		} catch (err) {
			missingErr = err;
		}
		expect(missingErr).toBeInstanceOf(ApiError);
		expect((missingErr as InstanceType<typeof ApiError>).status).toBe(401);
		expect((missingErr as InstanceType<typeof ApiError>).code).toBe("AUTH_EXPIRED");
		expect(requestUrlCalls.length).toBe(0);

		requestUrlHandler = () => ({
			status: 401,
			json: { error: { code: "unauthorized", message: "Bad key" } },
			text: JSON.stringify({ error: { code: "unauthorized", message: "Bad key" } }),
		});
		const expired = new SpeakNotesAPI({ baseUrl: "https://api.example.com", apiKey: "sn_live_bad" });
		let expiredErr: unknown;
		try {
			await expired.getObsidianStatus();
		} catch (err) {
			expiredErr = err;
		}
		expect(expiredErr).toBeInstanceOf(ApiError);
		expect((expiredErr as InstanceType<typeof ApiError>).code).toBe("AUTH_EXPIRED");
	});

	test("exchangeConnectCode calls /v1/integrations/obsidian/exchange-code without auth header and maps errors", async () => {
		requestUrlCalls.length = 0;
		requestUrlHandler = () => ({
			status: 200,
			json: { apiKey: "sn_live_abc", userId: "u1", email: "user@example.com" },
			text: "{}",
		});
		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com", apiKey: "" });
		const res = await api.exchangeConnectCode("ABCD2345", "MyVault", "2.0.0");
		expect(res).toEqual({ apiKey: "sn_live_abc", userId: "u1", email: "user@example.com" });
		expect(requestUrlCalls[0]?.url).toBe("https://api.example.com/v1/integrations/obsidian/exchange-code");
		expect(requestUrlCalls[0]?.method).toBe("POST");
		expect(requestUrlCalls[0]?.headers?.Authorization).toBeUndefined();
		expect(JSON.parse(requestUrlCalls[0]?.body as string)).toEqual({
			code: "ABCD2345",
			vaultName: "MyVault",
			pluginVersion: "2.0.0",
		});

		requestUrlHandler = () => ({ status: 404, json: {}, text: "{}" });
		await expect(api.exchangeConnectCode("BAD12345")).rejects.toThrow("Code not found");
		requestUrlHandler = () => ({ status: 410, json: {}, text: "{}" });
		await expect(api.exchangeConnectCode("OLD12345")).rejects.toThrow("Code expired or already used");
		requestUrlHandler = () => ({ status: 429, json: {}, text: "{}" });
		await expect(api.exchangeConnectCode("LIM12345")).rejects.toThrow("Too many attempts");
	});

	test("v1 notes, obsidian integration, and key revocation endpoints match server contract", async () => {
		requestUrlCalls.length = 0;
		requestUrlHandler = (params) => {
			if (params.url.includes("/v1/notes?")) {
				return { status: 200, json: { data: [makeNote({ id: "n1" })] }, text: "{}" };
			}
			if (params.url.endsWith("/v1/integrations/keys/current")) {
				return { status: 204, json: null, text: "" };
			}
			return { status: 200, json: { success: true, status: "Done", isComplete: true }, text: "{}" };
		};

		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com", apiKey: "sn_live_123" });

		const notes = await api.getNotes({
			updatedAfter: "2026-12-14T00:00:00.000Z",
			folderId: "f1",
			status: "Done",
			limit: 50,
			includeStructured: false,
			includeDeleted: true,
		});
		expect(notes.length).toBe(1);
		expect(requestUrlCalls[0]?.url).toContain("/v1/notes?");
		expect(requestUrlCalls[0]?.url).toContain("includeStructured=false");
		expect(requestUrlCalls[0]?.url).toContain("includeDeleted=true");

		await api.getNote("note/1");
		expect(requestUrlCalls[1]?.url).toBe("https://api.example.com/v1/notes/note%2F1");

		await api.getNoteStatus("note/1");
		expect(requestUrlCalls[2]?.url).toBe("https://api.example.com/v1/notes/note%2F1/status");

		await api.importNote({ title: "Doc", content: "Hello", format: "note", folderId: "f1" });
		expect(requestUrlCalls[3]?.url).toBe("https://api.example.com/v1/notes");
		expect(requestUrlCalls[3]?.method).toBe("POST");
		expect(JSON.parse(requestUrlCalls[3]?.body as string)).toEqual({
			title: "Doc",
			content: "Hello",
			format: "note",
			folderId: "f1",
			source: "obsidian",
		});

		await api.connectObsidian("Vault");
		expect(requestUrlCalls[4]?.url).toBe("https://api.example.com/v1/integrations/obsidian/connect");
		expect(requestUrlCalls[4]?.method).toBe("POST");

		await api.getObsidianStatus();
		expect(requestUrlCalls[5]?.url).toBe("https://api.example.com/v1/integrations/obsidian/status");

		await api.updateObsidianSettings({ autoSync: true, syncInterval: 15 });
		expect(requestUrlCalls[6]?.url).toBe("https://api.example.com/v1/integrations/obsidian/settings");
		expect(requestUrlCalls[6]?.method).toBe("PUT");

		await api.markNoteExported("n1");
		expect(requestUrlCalls[7]?.url).toBe("https://api.example.com/v1/integrations/obsidian/export");

		await api.bulkExportToObsidian({ includeAlreadyExported: false });
		expect(requestUrlCalls[8]?.url).toBe("https://api.example.com/v1/integrations/obsidian/export-all");

		await api.recordSync();
		expect(requestUrlCalls[9]?.url).toBe("https://api.example.com/v1/integrations/obsidian/sync");

		await api.updateNote("n1", { title: "New", summary: "Body", isPinned: true });
		expect(requestUrlCalls[10]?.url).toBe("https://api.example.com/v1/integrations/obsidian/notes/n1");
		expect(requestUrlCalls[10]?.method).toBe("PATCH");

		await api.revokeKey();
		expect(requestUrlCalls[11]?.url).toBe("https://api.example.com/v1/integrations/keys/current");
		expect(requestUrlCalls[11]?.method).toBe("DELETE");

		await api.disconnectObsidian();
		expect(requestUrlCalls[12]?.url).toBe("https://api.example.com/v1/integrations/obsidian");
		expect(requestUrlCalls[12]?.method).toBe("DELETE");
	});

	test("uploadAudio handles single-PUT and multipart /v1/uploads flows", async () => {
		requestUrlCalls.length = 0;
		requestUrlHandler = (params) => {
			if (params.url.endsWith("/v1/uploads")) {
				return {
					status: 201,
					json: {
						uploadId: "up_1",
						noteId: "note_1",
						uploadType: "single",
						uploadUrl: "https://r2.example.com/signed-put",
						headers: { "Content-Type": "audio/webm" },
					},
					text: "{}",
				};
			}
			if (params.url === "https://r2.example.com/signed-put") {
				return { status: 200, json: null, text: "" };
			}
			if (params.url.endsWith("/v1/uploads/up_1/complete")) {
				return { status: 202, json: { noteId: "note_1", status: "Summarizing" }, text: "{}" };
			}
			return { status: 500, json: {}, text: "{}" };
		};

		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com", apiKey: "sn_live_123" });
		const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" });
		const singleRes = await api.uploadAudio(blob, {
			title: "Standup",
			format: "meeting-notes",
			source: "obsidian",
		});
		expect(singleRes).toEqual({ noteId: "note_1", status: "Summarizing" });
		expect(requestUrlCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
			"POST https://api.example.com/v1/uploads",
			"PUT https://r2.example.com/signed-put",
			"POST https://api.example.com/v1/uploads/up_1/complete",
		]);
		expect(JSON.parse(requestUrlCalls[0]?.body as string)).toEqual({
			fileName: "Standup.webm",
			contentType: "audio/webm",
			fileSize: 4,
			title: "Standup",
			styleId: "meeting-notes",
			source: "obsidian",
		});

		// Multipart flow
		requestUrlCalls.length = 0;
		requestUrlHandler = (params) => {
			if (params.url.endsWith("/v1/uploads")) {
				return {
					status: 201,
					json: { uploadId: "up_2", noteId: "note_2", uploadType: "multipart", partSize: 2 },
					text: "{}",
				};
			}
			if (params.url.endsWith("/v1/uploads/up_2/parts")) {
				return {
					status: 200,
					json: {
						parts: [
							{ partNumber: 1, url: "https://r2.example.com/p1" },
							{ partNumber: 2, url: "https://r2.example.com/p2" },
						],
					},
					text: "{}",
				};
			}
			if (params.url.startsWith("https://r2.example.com/p")) {
				return { status: 200, json: null, text: "" };
			}
			if (params.url.endsWith("/v1/uploads/up_2/complete")) {
				return { status: 202, json: { noteId: "note_2", status: "Summarizing" }, text: "{}" };
			}
			return { status: 500, json: {}, text: "{}" };
		};

		const multiRes = await api.uploadVideo(new Blob([new Uint8Array([1, 2, 3, 4])], { type: "video/mp4" }), {
			title: "Demo",
			format: "note",
			source: "obsidian",
			fileName: "demo.mp4",
		});
		expect(multiRes).toEqual({ noteId: "note_2", status: "Summarizing" });
		expect(requestUrlCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
			"POST https://api.example.com/v1/uploads",
			"POST https://api.example.com/v1/uploads/up_2/parts",
			"PUT https://r2.example.com/p1",
			"PUT https://r2.example.com/p2",
			"POST https://api.example.com/v1/uploads/up_2/complete",
		]);
	});

	test("webUrlFor maps API hosts to web hosts", () => {
		expect(webUrlFor("https://api.speaknotes.io")).toBe("https://speaknotes.io");
		expect(webUrlFor("https://api-staging.speaknotes.io")).toBe("https://staging.speaknotes.io");
		expect(webUrlFor("http://localhost:3000")).toBe("http://localhost:5173");
		expect(webUrlFor("")).toBe("https://speaknotes.io");
	});
});

describe("obsidian markdown generation", () => {
	test("renders structured formats cleanly with identical output", () => {
		const noteMd = structuredContentToMarkdown({
			format: "note",
			version: 1,
			data: { content: "Main idea", keyPoints: ["One", "Two"] },
		});
		expect(noteMd).toBe("Main idea\n\n### Key Points\n\n- One\n- Two\n");

		const transcriptMd = structuredContentToMarkdown({
			format: "transcript",
			version: 1,
			data: {
				segments: [
					{ speaker: "Alice", timestamp: "00:01", text: "Hello" },
					{ text: "World" },
				],
			},
		});
		expect(transcriptMd).toBe("**Alice** *00:01*\nHello\n\nWorld\n\n");

		const meetingMd = structuredContentToMarkdown({
			format: "meeting-notes",
			version: 1,
			data: {
				meetingTitle: "Standup",
				attendees: ["Alice", "Bob"],
				discussionPoints: [{ topic: "Perf", notes: ["Shipped"], decisions: ["Keep it"] }],
				actionItems: [{ task: "Test", assignee: "Alice", dueDate: "Fri", priority: "high" }],
				nextSteps: ["Deploy"],
			},
		});
		expect(meetingMd).toContain("## Standup");
		expect(meetingMd).toContain("- [ ] Test (@Alice) - Due: Fri [high]");
		expect(meetingMd).toContain("### Next Steps\n- Deploy\n");

		const fallback = getFormattedContent(makeNote({ id: "x", summary: "Plain summary" }));
		expect(fallback).toBe("Plain summary");
		expect(getFormatLabel("flash-cards")).toBe("Flash Cards");

		expect(
			structuredContentToMarkdown({
				format: "bulletpoints",
				version: 1,
				data: { points: [], sections: [{ heading: "Sec", points: ["A", "B"] }] },
			})
		).toBe("### Sec\n\n- A\n- B\n\n");

		expect(
			structuredContentToMarkdown({
				format: "blog-post",
				version: 1,
				data: {
					headline: "Title",
					introduction: "Intro",
					sections: [{ heading: "H1", content: "Body" }],
					conclusion: "End",
				},
			})
		).toBe("## Title\n\nIntro\n\n### H1\n\nBody\n\n### Conclusion\n\nEnd\n");

		expect(
			structuredContentToMarkdown({
				format: "tweet-thread",
				version: 1,
				data: { threadTopic: "Topic", tweets: [{ content: "Hook", isHook: true }, { content: "Next" }] },
			})
		).toBe("**Thread: Topic**\n\n1/ 🧵 Hook\n\n2/ Next\n\n");

		expect(
			structuredContentToMarkdown({
				format: "linkedin-article",
				version: 1,
				data: {
					headline: "LI",
					hook: "Hook",
					keyPoints: [{ point: "P1", elaboration: "E1" }],
					conclusion: "C",
					hashtags: ["ai", "notes"],
				},
			})
		).toContain("#ai #notes\n");

		expect(
			structuredContentToMarkdown({
				format: "news-article",
				version: 1,
				data: {
					headline: "News",
					subheadline: "Sub",
					lead: "Lead",
					body: [{ heading: "B1", paragraphs: ["P1", "P2"] }],
					quotes: [{ text: "Q", attribution: "A" }],
				},
			})
		).toContain('> "Q" — A\n\n');

		expect(
			structuredContentToMarkdown({
				format: "qa-format",
				version: 1,
				data: { topic: "FAQ", pairs: [{ id: 1, question: "Why?", answer: "Fast", followUp: "More" }] },
			})
		).toContain("*Follow-up: More*\n\n");

		expect(
			structuredContentToMarkdown({
				format: "presentation-slides",
				version: 1,
				data: {
					totalSlides: 1,
					slides: [{ slideNumber: 1, title: "Intro", subtitle: "Sub", bullets: ["B1"], speakerNotes: "Say hi" }],
				},
			})
		).toContain("> **Speaker Notes:** Say hi\n\n");

		expect(
			structuredContentToMarkdown({
				format: "book-summary",
				version: 1,
				data: {
					bookTitle: "Book",
					author: "Author",
					overview: "Over",
					mainThemes: [{ theme: "T", description: "D" }],
					keyTakeaways: ["K1"],
					quotes: [{ text: "Q", context: "Ch 1" }],
				},
			})
		).toContain('> "Q" *(Ch 1)*\n\n');

		expect(
			structuredContentToMarkdown({
				format: "email-newsletter",
				version: 1,
				data: {
					subject: "Subj",
					greeting: "Hi",
					sections: [{ heading: "News", content: "Text" }],
					ctaText: "Click",
					signOff: "Bye",
				},
			})
		).toContain("**Click**\n\nBye\n");

		expect(
			structuredContentToMarkdown({
				format: "video-script",
				version: 1,
				data: {
					title: "Vid",
					duration: "2m",
					scenes: [{ sceneNumber: 1, timestamp: "0:00", narration: "Hi", visualCues: "Wave" }],
					callToAction: "Sub",
				},
			})
		).toContain("### Scene 1 (0:00)\n\n**Narration:**\nHi\n\n**Visual Cues:**\nWave\n\n### Call to Action\n\nSub\n");

		expect(
			structuredContentToMarkdown({
				format: "flash-cards",
				version: 1,
				data: {
					topic: "Study",
					totalCards: 1,
					cards: [{ id: 1, category: "Core", front: "F", back: "B", hint: "H" }],
				},
			})
		).toContain("### Card 1 (Core)\n\n**Q:** F\n\n**A:** B\n\n*Hint: H*\n\n---\n\n");
	});
});

describe("obsidian sentry lazy startup", () => {
	test("initialization stays lazy and failures omit private fields", () => {
		initSentry("2.0.0");
		const e = new Error("private");
		e.stack = "private\n    at f (plugin:speaknotes:2:6)\n    at private (file:///private/notes.js:1:3)";
		const event = pluginFailure(e, "private");
		expect(JSON.stringify(event)).not.toContain("private");
		expect(event.tags).toEqual({ source: "obsidian", operation: "plugin" });
		expect(event.exception.values[0]?.stacktrace?.frames).toEqual([
			{ filename: "app:///main.js", lineno: 2, colno: 6, in_app: true },
		]);
		resetDiagnostics();
		expect(isSentryInitialized()).toBe(false);
	});
});
