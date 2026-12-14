import {
	BrowserClient,
	Scope,
	defaultStackParser,
	getDefaultIntegrations,
	makeFetchTransport,
} from "@sentry/browser";

const DSN =
	"https://8d34b5fb91f08be40a51eee79adc86ee@o4510858594484224.ingest.de.sentry.io/4511043803742288";
const MAX_BUFFERED_BREADCRUMBS = 20;

let scope: Scope | null = null;
let configuredRelease: string | null = null;
let pendingUser: { id?: string; email?: string } | null = null;
const pendingBreadcrumbs: Array<{ message: string; data?: Record<string, unknown> }> = [];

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

function ensureScope(): Scope | null {
	if (scope) return scope;
	if (!configuredRelease) return null;

	// Strip integrations that would auto-instrument or hijack global handlers.
	// We only want explicit captureException calls so we don't accidentally
	// report Obsidian's own runtime errors or other plugins' bugs.
	const integrations = getDefaultIntegrations({}).filter(
		(i) =>
			i.name !== "GlobalHandlers" &&
			i.name !== "TryCatch" &&
			i.name !== "Breadcrumbs" &&
			i.name !== "BrowserApiErrors"
	);

	const client = new BrowserClient({
		dsn: DSN,
		release: `speaknotes-obsidian@${configuredRelease}`,
		environment: "production",
		integrations,
		transport: makeFetchTransport,
		stackParser: defaultStackParser,
		// Don't send personally identifiable info from the URL/UA by default.
		sendDefaultPii: false,
	});

	scope = new Scope();
	scope.setClient(client);
	client.init();
	scope.setTag("source", "obsidian-plugin");
	if (pendingUser) scope.setUser(pendingUser);
	for (const crumb of pendingBreadcrumbs) {
		scope.addBreadcrumb({ message: crumb.message, data: crumb.data, level: "info" });
	}
	pendingBreadcrumbs.length = 0;
	return scope;
}

/**
 * Records release metadata without eagerly instantiating Sentry's BrowserClient at plugin startup.
 * The client is initialized lazily on the first captureException() call.
 */
export function initSentry(release: string): void {
	configuredRelease = release;
}

export function isSentryInitialized(): boolean {
	return scope !== null;
}

export function setSentryUser(user: { id?: string; email?: string } | null): void {
	pendingUser = user;
	if (scope) {
		scope.setUser(user);
	}
}

export function captureException(
	error: unknown,
	context?: Record<string, unknown>
): void {
	if (isExpectedError(error)) {
		return;
	}
	const activeScope = ensureScope();
	if (!activeScope) {
		console.error("[speaknotes] sentry not initialised:", error);
		return;
	}
	if (context) {
		const child = activeScope.clone();
		child.setExtras(context);
		child.captureException(error);
	} else {
		activeScope.captureException(error);
	}
}

export function addBreadcrumb(
	message: string,
	data?: Record<string, unknown>
): void {
	if (scope) {
		scope.addBreadcrumb({ message, data, level: "info" });
		return;
	}
	if (pendingBreadcrumbs.length >= MAX_BUFFERED_BREADCRUMBS) {
		pendingBreadcrumbs.shift();
	}
	pendingBreadcrumbs.push({ message, data });
}
