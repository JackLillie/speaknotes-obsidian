/**
 * SpeakNotes API client for the Obsidian plugin (API v1).
 *
 * Authentication: a long-lived API key (`sn_live_...`) that the connect code is exchanged for, sent as
 * `Authorization: Bearer <key>`. It replaces the Firebase ID token earlier versions stored, which expired every hour.
 * Uploads go straight to storage through /v1/uploads (presigned PUT, or 16 MiB multipart parts for big files);
 * the old /upload-audio and /upload-video endpoints never existed on the server.
 *
 * Uses Obsidian's requestUrl helper instead of fetch (required by Community Plugin policy).
 */

import { requestUrl, type RequestUrlParam } from "obsidian";
import type { SpeakNotesNote } from "../types/speaknotes";
import type { UploadOptions, UploadResponse } from "../types/plugin";

interface APIClientConfig {
	baseUrl: string;
	apiKey: string;
}

interface JsonRequestOptions {
	method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	body?: string;
	headers?: Record<string, string>;
	auth?: boolean;
}

interface UploadSession {
	uploadId: string;
	noteId: string;
	uploadType: "single" | "multipart";
	uploadUrl?: string;
	headers?: Record<string, string>;
	partSize?: number | null;
}

export interface ConnectResult {
	apiKey: string;
	userId: string;
	email: string;
}

export class ApiError extends Error {
	code: string;
	status: number;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

const MIME_EXTENSIONS: Record<string, string> = {
	"audio/webm": "webm",
	"audio/mp4": "m4a",
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/ogg": "ogg",
	"audio/wav": "wav",
	"audio/x-wav": "wav",
	"audio/aac": "aac",
	"audio/flac": "flac",
	"video/webm": "webm",
	"video/mp4": "mp4",
	"video/quicktime": "mov",
	"video/x-matroska": "mkv",
	"video/x-msvideo": "avi",
};

function extensionFromMime(contentType: string): string {
	const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
	return MIME_EXTENSIONS[mime] ?? "webm";
}

function fileNameFromTitle(title: string, contentType: string): string {
	const ext = extensionFromMime(contentType);
	const base = title
		.replace(/[\\/:*?"<>|]+/g, "-")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 180);
	return `${base || "recording"}.${ext}`;
}

function errorFromResponse(status: number, text: string): ApiError {
	try {
		const body = JSON.parse(text) as { error?: { code?: string; reason?: string; message?: string } | string };
		if (body.error && typeof body.error === "object") {
			return new ApiError(status, body.error.reason ?? body.error.code ?? `http_${status}`, body.error.message ?? `API error ${status}`);
		}
		if (typeof body.error === "string") return new ApiError(status, body.error, `API error ${status}: ${body.error}`);
	} catch {
		// not JSON
	}
	return new ApiError(status, `http_${status}`, `API error ${status}`);
}

const FOLDERS_CACHE_TTL_MS = 60_000;

export interface ObsidianFolderSummary {
	id: string;
	name: string;
	parentId?: string;
}

export interface NoteStatusResponse {
	id?: string;
	status: string;
	state?: string;
	processingStage?: string | null;
	isComplete?: boolean;
	hasError?: boolean;
	errorMessage?: string | null;
	errorCode?: string | null;
	note?: SpeakNotesNote;
}

export class SpeakNotesAPI {
	private baseUrl: string;
	private apiKey: string;
	private foldersCache: { data: ObsidianFolderSummary[]; fetchedAt: number } | null = null;
	private foldersInFlight: Promise<{ data: ObsidianFolderSummary[] }> | null = null;

	constructor(config: APIClientConfig) {
		this.baseUrl = config.baseUrl.replace(/\/$/, "");
		this.apiKey = config.apiKey;
	}

	setApiKey(apiKey: string): void {
		this.apiKey = apiKey;
		this.invalidateFoldersCache();
	}

	setBaseUrl(baseUrl: string): void {
		this.baseUrl = baseUrl.replace(/\/$/, "");
		this.invalidateFoldersCache();
	}

	invalidateFoldersCache(): void {
		this.foldersCache = null;
		this.foldersInFlight = null;
	}

	private async request<T>(endpoint: string, options: JsonRequestOptions = {}): Promise<T> {
		const headers: Record<string, string> = { "Content-Type": "application/json", ...(options.headers ?? {}) };
		if (options.auth !== false) {
			if (!this.apiKey) {
				const err = new ApiError(401, "AUTH_EXPIRED", "Not connected. Please connect your SpeakNotes account.");
				throw err;
			}
			headers.Authorization = `Bearer ${this.apiKey}`;
		}
		const params: RequestUrlParam = {
			url: `${this.baseUrl}${endpoint}`,
			method: options.method ?? "GET",
			headers,
			body: options.body,
			throw: false,
		};

		const response = await requestUrl(params);
		if (response.status === 401 && options.auth !== false) {
			throw new ApiError(401, "AUTH_EXPIRED", "Session expired. Please reconnect your account.");
		}
		if (response.status < 200 || response.status >= 300) {
			throw errorFromResponse(response.status, response.text);
		}
		if (response.status === 204 || !response.text) return undefined as T;
		return response.json as T;
	}

	// ===== Uploads =====

	async uploadAudio(audioBlob: Blob, options: UploadOptions): Promise<UploadResponse> {
		return this.uploadMedia(audioBlob, options);
	}

	async uploadVideo(videoBlob: Blob, options: UploadOptions): Promise<UploadResponse> {
		return this.uploadMedia(videoBlob, options);
	}

	/** POST /v1/uploads, PUT the bytes to storage (one request, or 16 MiB parts), then POST .../complete. */
	private async uploadMedia(fileBlob: Blob, options: UploadOptions): Promise<UploadResponse> {
		const contentType = fileBlob.type || "application/octet-stream";
		const fileName = options.fileName || fileNameFromTitle(options.title, contentType);

		const session = await this.request<UploadSession>("/v1/uploads", {
			method: "POST",
			body: JSON.stringify({
				fileName,
				contentType,
				fileSize: fileBlob.size,
				title: options.title,
				styleId: options.format,
				source: "obsidian",
			}),
		});

		if (session.uploadType === "single") {
			if (!session.uploadUrl) throw new Error("Failed to get upload URL");
			const put = await requestUrl({
				url: session.uploadUrl,
				method: "PUT",
				headers: session.headers ?? { "Content-Type": contentType },
				body: await fileBlob.arrayBuffer(),
				throw: false,
			});
			if (put.status < 200 || put.status >= 300) throw new Error(`Upload failed: ${put.status}`);
		} else {
			const partSize = session.partSize ?? 16 * 1024 * 1024;
			const count = Math.max(1, Math.ceil(fileBlob.size / partSize));
			for (let first = 1; first <= count; first += 50) {
				const numbers = Array.from({ length: Math.min(50, count - first + 1) }, (_, i) => first + i);
				const signed = await this.request<{ parts: Array<{ partNumber: number; url: string }> }>(`/v1/uploads/${session.uploadId}/parts`, {
					method: "POST",
					body: JSON.stringify({ partNumbers: numbers }),
				});
				for (const part of signed.parts) {
					const chunk = fileBlob.slice((part.partNumber - 1) * partSize, Math.min(fileBlob.size, part.partNumber * partSize));
					const body = await chunk.arrayBuffer();
					let ok = false;
					for (let attempt = 0; attempt < 3 && !ok; attempt++) {
						const put = await requestUrl({ url: part.url, method: "PUT", body, throw: false });
						ok = put.status >= 200 && put.status < 300;
					}
					if (!ok) throw new Error(`Upload failed on part ${part.partNumber}`);
				}
			}
		}

		await this.request(`/v1/uploads/${session.uploadId}/complete`, { method: "POST", body: "{}" });
		return { noteId: session.noteId, status: "Summarizing" };
	}

	// ===== Notes =====

	async getNotes(params?: {
		updatedAfter?: string;
		folderId?: string;
		status?: string;
		limit?: number;
		includeStructured?: boolean;
		includeDeleted?: boolean;
	}): Promise<SpeakNotesNote[]> {
		const queryParams = new URLSearchParams();
		if (params?.updatedAfter) queryParams.set("updatedAfter", params.updatedAfter);
		if (params?.folderId) queryParams.set("folderId", params.folderId);
		if (params?.status) queryParams.set("status", params.status);
		if (params?.limit) queryParams.set("limit", params.limit.toString());
		if (params?.includeStructured === false) queryParams.set("includeStructured", "false");
		if (params?.includeDeleted) queryParams.set("includeDeleted", "true");

		const query = queryParams.toString();
		const res = await this.request<{ data: SpeakNotesNote[] }>(`/v1/notes${query ? `?${query}` : ""}`);
		return res.data;
	}

	async getNote(noteId: string): Promise<SpeakNotesNote> {
		return this.request(`/v1/notes/${encodeURIComponent(noteId)}`);
	}

	async getNoteStatus(noteId: string): Promise<NoteStatusResponse> {
		return this.request(`/v1/notes/${encodeURIComponent(noteId)}/status`);
	}

	/** A finished note from text (Markdown) that already exists, e.g. a vault file. */
	async importNote(data: { title: string; content: string; format?: string; folderId?: string | null }): Promise<SpeakNotesNote> {
		return this.request("/v1/notes", {
			method: "POST",
			body: JSON.stringify({ ...data, source: "obsidian" }),
		});
	}

	// ===== Connection =====

	/** Exchanges the one-time code from speaknotes.io for this vault's API key. */
	async exchangeConnectCode(code: string, vaultName?: string, pluginVersion?: string): Promise<ConnectResult> {
		const response = await requestUrl({
			url: `${this.baseUrl}/v1/integrations/obsidian/exchange-code`,
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code, vaultName, pluginVersion }),
			throw: false,
		});
		if (response.status === 404) throw new Error("Code not found. Generate a new code on speaknotes.io.");
		if (response.status === 410) throw new Error("Code expired or already used. Generate a new code.");
		if (response.status === 429) throw new Error("Too many attempts. Try again later.");
		if (response.status < 200 || response.status >= 300) throw errorFromResponse(response.status, response.text);
		const body = response.json as { apiKey?: string; token?: string; userId: string; email: string | null };
		const apiKey = body.apiKey ?? body.token;
		if (!apiKey) throw new Error("The server didn't return a key. Try again.");
		return { apiKey, userId: body.userId, email: body.email ?? "" };
	}

	async connectObsidian(vaultName?: string): Promise<{ success: boolean; message: string }> {
		return this.request("/v1/integrations/obsidian/connect", { method: "POST", body: JSON.stringify({ vaultName }) });
	}

	/** Signs this vault out: revokes only this vault's key (other vaults stay connected). */
	async revokeKey(): Promise<void> {
		this.invalidateFoldersCache();
		await this.request("/v1/integrations/keys/current", { method: "DELETE" });
	}

	async getObsidianStatus(): Promise<{
		connected: boolean;
		settings?: { autoExport?: boolean; autoSync?: boolean; syncInterval?: number };
		connectedAt?: string;
		lastSyncAt?: string;
	}> {
		return this.request("/v1/integrations/obsidian/status");
	}

	async updateObsidianSettings(settings: {
		autoSync?: boolean;
		syncInterval?: number;
		defaultFormat?: string;
		autoExport?: boolean;
	}): Promise<{ success: boolean; message: string }> {
		return this.request("/v1/integrations/obsidian/settings", { method: "PUT", body: JSON.stringify(settings) });
	}

	/** Disconnects Obsidian for the whole account and signs out every vault. */
	async disconnectObsidian(): Promise<{ success: boolean; message: string }> {
		this.invalidateFoldersCache();
		return this.request("/v1/integrations/obsidian", { method: "DELETE" });
	}

	async getObsidianNotes(params?: {
		updatedAfter?: string;
		status?: string;
		limit?: number;
		includeTranscript?: boolean;
	}): Promise<{
		data: SpeakNotesNote[];
		count: number;
		hasMore: boolean;
	}> {
		const queryParams = new URLSearchParams();
		if (params?.updatedAfter) queryParams.set("updatedAfter", params.updatedAfter);
		if (params?.status) queryParams.set("status", params.status);
		if (params?.limit) queryParams.set("limit", params.limit.toString());
		if (params?.includeTranscript === false) queryParams.set("includeTranscript", "false");

		const query = queryParams.toString();
		return this.request(`/v1/integrations/obsidian/notes${query ? `?${query}` : ""}`);
	}

	async getObsidianFolders(opts?: { force?: boolean }): Promise<{
		data: ObsidianFolderSummary[];
	}> {
		if (!opts?.force && this.foldersCache && Date.now() - this.foldersCache.fetchedAt < FOLDERS_CACHE_TTL_MS) {
			return { data: this.foldersCache.data };
		}
		if (!opts?.force && this.foldersInFlight) {
			return this.foldersInFlight;
		}
		const req = this.request<{ data: Array<{ id: string; name: string; parentId?: string | null }> }>("/v1/integrations/obsidian/folders")
			.then((res) => {
				const normalized: ObsidianFolderSummary[] = res.data.map((f) => ({
					id: f.id,
					name: f.name,
					parentId: f.parentId ?? undefined,
				}));
				this.foldersCache = { data: normalized, fetchedAt: Date.now() };
				return { data: normalized };
			})
			.finally(() => {
				if (this.foldersInFlight === req) this.foldersInFlight = null;
			});
		this.foldersInFlight = req;
		return req;
	}

	async markNoteExported(noteId: string): Promise<{ success: boolean; note: SpeakNotesNote }> {
		return this.request("/v1/integrations/obsidian/export", { method: "POST", body: JSON.stringify({ noteId }) });
	}

	async bulkExportToObsidian(params?: { includeAlreadyExported?: boolean; updatedAfter?: string }): Promise<{
		success: boolean;
		exported: number;
		skipped: number;
		notes: SpeakNotesNote[];
		folders: Array<{ id: string; name: string; parentId?: string }>;
	}> {
		return this.request("/v1/integrations/obsidian/export-all", { method: "POST", body: JSON.stringify(params || {}) });
	}

	async recordSync(): Promise<{ success: boolean }> {
		return this.request("/v1/integrations/obsidian/sync", { method: "POST", body: "{}" });
	}

	async updateNote(noteId: string, data: { title?: string; summary?: string; isPinned?: boolean }): Promise<{ success: boolean; note: SpeakNotesNote }> {
		return this.request(`/v1/integrations/obsidian/notes/${encodeURIComponent(noteId)}`, { method: "PATCH", body: JSON.stringify(data) });
	}
}
