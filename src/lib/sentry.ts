import { BrowserClient, Scope, defaultStackParser, makeFetchTransport } from "@sentry/browser";
import { requestUrl } from "obsidian";

declare const __OBSIDIAN_DSN__: string;
let scope: Scope | null = null;
let configuredRelease = "";

/**
 * Expected "please connect / reconnect" UX — not product bugs.
 * Matches the recorder not-authenticated throw, sync "Not connected"
 * notice, and API AUTH_EXPIRED / session-expired reconnect prompts.
 */
const EXPECTED_AUTH_ERROR =
	/not (?:authenticated|connected)|please (?:re)?connect|session expired/i;

/**
 * Expected transcription wait UX — not product bugs.
 * Matches waitForCompletion timeout (5 min) and note.status === "Error".
 */
const EXPECTED_TRANSCRIPTION_ERROR =
	/timeout waiting for transcription|transcription failed/i;

function isExpectedError(error: unknown): boolean {
	if (error && typeof error === "object" && "code" in error) {
		if ((error as { code?: string }).code === "AUTH_EXPIRED") {
			return true;
		}
	}
	const message =
		error instanceof Error ? error.message : typeof error === "string" ? error : "";
	return EXPECTED_AUTH_ERROR.test(message) || EXPECTED_TRANSCRIPTION_ERROR.test(message);
}

// No global integrations, identity, vault paths, breadcrumbs, request data or arbitrary error strings.
export function resetDiagnostics(): void {
	scope = null;
}

export function initSentry(release: string): void {
	resetDiagnostics();
	configuredRelease = /^\d+\.\d+\.\d+$/.test(release) ? release : "";
}

export function isSentryInitialized(): boolean {
	return scope !== null;
}

const stages = new Set(["connectObsidian", "sync", "load sidebar notes", "exchange connect code",
	"initial sync", "completeConnection", "start recording", "voice memo upload", "import single file"]);

// Normalize the CLI's registration stack and error frames identically. This keeps
// the source map association without passing a filesystem path to Sentry.
function pluginFrames(stack: string) {
	return defaultStackParser(stack)
		.filter(f => f.filename === "plugin:speaknotes" || f.filename?.endsWith("/speaknotes/main.js"))
		.map(f => ({ filename: "app:///main.js", lineno: f.lineno, colno: f.colno, in_app: true }));
}

export function pluginFailure(error: unknown, stage: unknown) {
	const operation = typeof stage === "string" && stages.has(stage) ? stage : "plugin";
	const frames = error instanceof Error && error.stack ? pluginFrames(error.stack) : [];
	return {
		tags: { source: "obsidian", operation },
		exception: { values: [{ type: "PluginError", value: operation, stacktrace: frames.length ? { frames } : undefined }] },
	};
}

export function captureException(error: unknown, context?: { stage?: string }): void {
	if (isExpectedError(error) || !configuredRelease || typeof __OBSIDIAN_DSN__ === "undefined" || !__OBSIDIAN_DSN__) return;
	if (!scope) {
		const client = new BrowserClient({
			dsn: __OBSIDIAN_DSN__, release: `speaknotes-obsidian@${configuredRelease}`, environment: "production",
			integrations: [], transport: makeFetchTransport, stackParser: pluginFrames,
			transportOptions: { fetchOptions: { credentials: "omit", referrerPolicy: "no-referrer" } },
			maxBreadcrumbs: 0, sendClientReports: false,
			beforeSend: e => ({ type: undefined, event_id: e.event_id, timestamp: e.timestamp, release: e.release,
				environment: "production", platform: "javascript", level: "error",
				debug_meta: { images: e.debug_meta?.images?.filter(image => image.type === "sourcemap" && image.code_file === "app:///main.js" && /^[a-f0-9-]{36}$/i.test(image.debug_id)) },
				tags: { source: "obsidian", operation: e.tags?.operation }, exception: e.exception }),
		});
		scope = new Scope();
		scope.setClient(client);
		client.init();
	}
	const id = scope.captureEvent(pluginFailure(error, context?.stage));
	void requestUrl({
		url: "https://api.speaknotes.io/events", method: "POST", contentType: "application/json",
		body: JSON.stringify({ events: [{ name: "error", source: "obsidian", app_version: configuredRelease,
			properties: { context: "plugin", sentry_event_id: id } }] }),
	}).catch(() => { /* An offline vault must still work. */ });
}
