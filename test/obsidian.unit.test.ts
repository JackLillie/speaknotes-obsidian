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

const requestUrlCalls: Array<{ url: string; method?: string }> = [];
let requestUrlHandler: (params: { url: string; method?: string }) => {
	status: number;
	json: unknown;
	text: string;
} = () => ({ status: 200, json: { data: [] }, text: "{}" });

mock.module("obsidian", () => ({
	TAbstractFile: MockTAbstractFile,
	TFile: MockTFile,
	TFolder: MockTFolder,
	Notice: MockNotice,
	requestUrl: async (params: { url: string; method?: string }) => {
		requestUrlCalls.push({ url: params.url, method: params.method });
		return requestUrlHandler(params);
	},
}));

const { SyncService, deltaCursorFor } = await import("../src/services/sync");
const { SpeakNotesAPI } = await import("../src/api/client");
const { getFormattedContent, structuredContentToMarkdown, getFormatLabel } = await import(
	"../src/utils/markdown"
);
const { initSentry, isSentryInitialized, setSentryUser, addBreadcrumb } = await import(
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

		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com", token: "sn_test" });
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
			firebaseToken: "sn_live_123",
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
		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com", token: "sn_test" });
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
			firebaseToken: "tok",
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
		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com", token: "tok" });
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
});

describe("obsidian SpeakNotesAPI folder cache & query params", () => {
	test("getObsidianFolders caches within TTL and deduplicates concurrent requests", async () => {
		requestUrlCalls.length = 0;
		requestUrlHandler = () => ({
			status: 200,
			json: { data: [{ id: "f1", name: "Meetings" }] },
			text: "{}",
		});

		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com", token: "tok" });
		const [a, b] = await Promise.all([api.getObsidianFolders(), api.getObsidianFolders()]);
		expect(a.data.length).toBe(1);
		expect(b.data.length).toBe(1);
		expect(requestUrlCalls.length).toBe(1);

		const c = await api.getObsidianFolders();
		expect(c.data[0]?.name).toBe("Meetings");
		expect(requestUrlCalls.length).toBe(1);

		await api.getObsidianFolders({ force: true });
		expect(requestUrlCalls.length).toBe(2);
	});

	test("getObsidianNotes emits includeTranscript=false and updatedAfter", async () => {
		requestUrlCalls.length = 0;
		requestUrlHandler = () => ({
			status: 200,
			json: { data: [], count: 0, hasMore: false },
			text: "{}",
		});
		const api = new SpeakNotesAPI({ baseUrl: "https://api.example.com", token: "tok" });
		await api.getObsidianNotes({
			status: "Done",
			updatedAfter: "2026-12-14T10:00:00.000Z",
			includeTranscript: false,
		});
		expect(requestUrlCalls[0]?.url).toContain("includeTranscript=false");
		expect(requestUrlCalls[0]?.url).toContain("updatedAfter=2026-12-14T10%3A00%3A00.000Z");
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
	test("initSentry, setSentryUser, and addBreadcrumb do not eagerly instantiate BrowserClient", () => {
		initSentry("1.0.10");
		setSentryUser({ id: "u1", email: "test@example.com" });
		addBreadcrumb("startup");
		expect(isSentryInitialized()).toBe(false);
	});
});
