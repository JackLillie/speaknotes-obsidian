/**
 * Recording Modal for capturing voice memos
 * Records audio and uploads to SpeakNotes for transcription
 */

import { App, Modal, Notice } from "obsidian";
import { ApiError, type NoteStatusResponse } from "../api/client";
import type SpeakNotesPlugin from "../main";
import type { ContentFormat, SpeakNotesNote } from "../types/speaknotes";
import { CONTENT_FORMATS } from "../types/plugin";
import { captureException } from "../lib/sentry";

export class RecorderModal extends Modal {
	plugin: SpeakNotesPlugin;
	mediaRecorder: MediaRecorder | null = null;
	audioChunks: Blob[] = [];
	isRecording = false;
	isPaused = false;
	timer: HTMLElement | null = null;
	waveform: HTMLCanvasElement | null = null;
	analyser: AnalyserNode | null = null;
	audioContext: AudioContext | null = null;
	timerInterval: number | null = null;
	seconds = 0;
	animationFrameId: number | null = null;
	stream: MediaStream | null = null;
	private isClosed = false;

	constructor(app: App, plugin: SpeakNotesPlugin) {
		super(app);
		this.plugin = plugin;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.addClass("speaknotes-recorder-modal");

		contentEl.createEl("h2", { text: "Record voice memo" });

		// Waveform display
		this.waveform = contentEl.createEl("canvas", {
			cls: "speaknotes-waveform",
		});
		this.waveform.width = 400;
		this.waveform.height = 100;

		// Timer
		this.timer = contentEl.createDiv({
			cls: "speaknotes-timer",
			text: "00:00",
		});

		// Recording controls
		const controls = contentEl.createDiv("speaknotes-controls");

		const recordBtn = controls.createEl("button", {
			cls: "speaknotes-record-btn",
			text: "Start recording",
		});
		recordBtn.onclick = () => this.toggleRecording(recordBtn);

		// Title input
		const titleContainer = contentEl.createDiv("speaknotes-input-group");
		titleContainer.createEl("label", { text: "Title (optional)" });
		titleContainer.createEl("input", {
			type: "text",
			placeholder: "Voice memo",
			cls: "speaknotes-title-input",
		});

		// Format selector
		const formatContainer = contentEl.createDiv("speaknotes-input-group");
		formatContainer.createEl("label", { text: "Summary format" });
		const formatSelect = formatContainer.createEl("select", {
			cls: "speaknotes-format-select",
		});

		for (const format of CONTENT_FORMATS) {
			const option = formatSelect.createEl("option", {
				value: format.value,
				text: format.label,
			});
			if (format.value === this.plugin.settings.defaultFormat) {
				option.selected = true;
			}
		}

		// Store references for later use
		contentEl.setAttribute("data-title-input", "speaknotes-title-input");
		contentEl.setAttribute("data-format-select", "speaknotes-format-select");
	}

	async toggleRecording(btn: HTMLButtonElement): Promise<void> {
		if (this.isRecording) {
			await this.stopRecording(btn);
		} else {
			await this.startRecording(btn);
		}
	}

	async startRecording(btn: HTMLButtonElement): Promise<void> {
		try {
			this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });

			// Set up audio analysis for waveform
			this.audioContext = new AudioContext();
			const source = this.audioContext.createMediaStreamSource(this.stream);
			this.analyser = this.audioContext.createAnalyser();
			this.analyser.fftSize = 256;
			source.connect(this.analyser);

			// Start recording (10s timeslice avoids 1Hz Blob/GC churn during long voice memos)
			this.mediaRecorder = new MediaRecorder(this.stream, {
				mimeType: this.getSupportedMimeType(),
			});
			this.audioChunks = [];

			this.mediaRecorder.ondataavailable = (e) => {
				if (e.data.size > 0) {
					this.audioChunks.push(e.data);
				}
			};

			this.mediaRecorder.start(10_000);
			this.isRecording = true;
			this.drawWaveform();
			this.startTimer();

			btn.textContent = "Stop recording";
			btn.addClass("recording");
		} catch (error) {
			console.error("Failed to start recording:", error);
			captureException(error, { stage: "start recording" });
			new Notice("Failed to access microphone. Please check permissions.");
		}
	}

	getSupportedMimeType(): string {
		const types = ["audio/webm", "audio/mp4", "audio/ogg", "audio/wav"];
		for (const type of types) {
			if (MediaRecorder.isTypeSupported(type)) {
				return type;
			}
		}
		return "audio/webm";
	}

	async stopRecording(btn: HTMLButtonElement): Promise<void> {
		if (!this.mediaRecorder) return;

		return new Promise<void>((resolve) => {
			if (!this.mediaRecorder) {
				resolve();
				return;
			}

			this.mediaRecorder.onstop = async () => {
				this.isRecording = false;
				this.stopTimer();
				this.stopWaveform();

				// Stop all tracks
				if (this.stream) {
					this.stream.getTracks().forEach((track) => track.stop());
				}

				// Close audio context
				if (this.audioContext) {
					await this.audioContext.close();
				}

				const mimeType = this.getSupportedMimeType();
				const audioBlob = new Blob(this.audioChunks, { type: mimeType });
				this.audioChunks = [];
				await this.uploadAndProcess(audioBlob);

				resolve();
			};

			this.mediaRecorder.stop();
			btn.textContent = "Start recording";
			btn.removeClass("recording");
		});
	}

	async uploadAndProcess(audioBlob: Blob): Promise<void> {
		const titleInput = this.contentEl.querySelector(".speaknotes-title-input") as HTMLInputElement;
		const formatSelect = this.contentEl.querySelector(
			".speaknotes-format-select"
		) as HTMLSelectElement;

		const title = titleInput?.value || `Voice Memo ${new Date().toLocaleString()}`;
		const format = (formatSelect?.value || this.plugin.settings.defaultFormat) as ContentFormat;

		// Show processing state
		this.contentEl.empty();
		this.contentEl.addClass("speaknotes-processing-state");

		const processingEl = this.contentEl.createDiv("speaknotes-processing");
		processingEl.createDiv({ cls: "speaknotes-spinner" });
		const statusEl = processingEl.createDiv({
			cls: "speaknotes-processing-status",
			text: "Uploading...",
		});

		try {
			// Check authentication
			if (!this.plugin.settings.apiKey) {
				throw new Error("Not authenticated. Please connect your SpeakNotes account.");
			}

			// Upload via API
			const result = await this.plugin.api.uploadAudio(audioBlob, {
				title,
				format,
				source: "obsidian",
			});

			statusEl.textContent = "Processing transcription...";

			// Wait for completion
			const completedNote = await this.waitForCompletion(result.noteId, statusEl);

			statusEl.textContent = "Creating summary in vault...";

			// Create note in vault
			await this.createNoteInVault(completedNote);

			new Notice(`Created "${completedNote.title}"`);
			this.close();
		} catch (error) {
			console.error("Upload failed:", error);
			captureException(error, { stage: "voice memo upload" });
			this.contentEl.empty();

			const errorEl = this.contentEl.createDiv("speaknotes-error");
			errorEl.createEl("h3", { text: "Error" });
			errorEl.createEl("p", { text: (error as Error).message });

			const retryBtn = errorEl.createEl("button", {
				text: "Close",
				cls: "mod-cta",
			});
			retryBtn.onclick = () => this.close();
		}
	}

	async waitForCompletion(noteId: string, statusEl: HTMLElement): Promise<SpeakNotesNote> {
		const maxWait = 300000; // 5 minutes
		const startTime = Date.now();

		while (Date.now() - startTime < maxWait) {
			if (this.isClosed) {
				throw new Error("Modal closed while waiting for transcription");
			}
			const elapsed = Date.now() - startTime;
			const pollDelayMs = elapsed < 20_000 ? 2_000 : elapsed < 60_000 ? 3_000 : 5_000;
			let statusResp: NoteStatusResponse;
			try {
				// Poll lightweight /status endpoint instead of fetching the full note payload every tick.
				statusResp = await this.plugin.api.getNoteStatus(noteId);
			} catch (err) {
				if (err instanceof ApiError && err.code === "AUTH_EXPIRED") {
					throw err;
				}
				// Note might not exist yet or transient error; retry
				await new Promise((resolve) => window.setTimeout(resolve, pollDelayMs));
				continue;
			}

			if (statusResp.status === "Done" || statusResp.isComplete) {
				return statusResp.note ?? (await this.plugin.api.getNote(noteId));
			}

			if (statusResp.status === "Error" || statusResp.hasError) {
				throw new Error(
					statusResp.errorMessage
						? `Transcription failed: ${statusResp.errorMessage}`
						: "Transcription failed"
				);
			}

			statusEl.textContent = `Status: ${statusResp.processingStage || statusResp.status}...`;

			await new Promise((resolve) => window.setTimeout(resolve, pollDelayMs));
		}

		throw new Error("Timeout waiting for transcription");
	}

	async createNoteInVault(note: SpeakNotesNote): Promise<void> {
		let folderMap: Map<string, { id: string; name: string; parentId?: string }>;
		if (!note.folderId || note.folderName) {
			folderMap = new Map();
		} else {
			const foldersResponse = await this.plugin.api.getObsidianFolders();
			folderMap = new Map(
				foldersResponse.data.map((f) => [f.id, { id: f.id, name: f.name, parentId: f.parentId }])
			);
		}
		await this.plugin.syncService.exportNoteToVault(note, folderMap);
	}

	drawWaveform(): void {
		if (!this.analyser || !this.waveform || !this.isRecording) return;

		const canvas = this.waveform;
		const ctx = canvas.getContext("2d");
		if (!ctx) return;

		// Resolve theme CSS variables once outside the rAF loop (Canvas 2D does not parse var(...)).
		const styles = getComputedStyle(canvas);
		const bgColor = styles.getPropertyValue("--background-secondary").trim() || "#1e1e1e";
		const strokeColor = styles.getPropertyValue("--interactive-accent").trim() || "#6366f1";
		const dataArray = new Uint8Array(this.analyser.frequencyBinCount);
		const sliceWidth = canvas.width / dataArray.length;
		const halfHeight = canvas.height / 2;
		let lastDraw = 0;

		ctx.lineWidth = 2;

		const draw = (now: number): void => {
			if (!this.isRecording || !this.analyser) return;

			this.animationFrameId = requestAnimationFrame(draw);
			// Cap waveform canvas repaints to ~30fps to cut CPU/GPU usage on 60-120Hz displays.
			if (now - lastDraw < 33) return;
			lastDraw = now;

			this.analyser.getByteTimeDomainData(dataArray);

			ctx.fillStyle = bgColor;
			ctx.fillRect(0, 0, canvas.width, canvas.height);

			ctx.strokeStyle = strokeColor;
			ctx.beginPath();

			let x = 0;
			for (let i = 0; i < dataArray.length; i++) {
				const v = dataArray[i] / 128.0;
				const y = v * halfHeight;

				if (i === 0) {
					ctx.moveTo(x, y);
				} else {
					ctx.lineTo(x, y);
				}

				x += sliceWidth;
			}

			ctx.lineTo(canvas.width, halfHeight);
			ctx.stroke();
		};

		this.animationFrameId = requestAnimationFrame(draw);
	}

	stopWaveform(): void {
		if (this.animationFrameId !== null) {
			cancelAnimationFrame(this.animationFrameId);
			this.animationFrameId = null;
		}
	}

	startTimer(): void {
		this.seconds = 0;
		this.timerInterval = window.setInterval(() => {
			this.seconds++;
			const mins = Math.floor(this.seconds / 60);
			const secs = this.seconds % 60;
			if (this.timer) {
				this.timer.textContent = `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
			}
		}, 1000);
	}

	stopTimer(): void {
		if (this.timerInterval !== null) {
			window.clearInterval(this.timerInterval);
			this.timerInterval = null;
		}
	}

	onClose(): void {
		this.isClosed = true;
		this.isRecording = false;
		// Cleanup without triggering unintended upload on modal dismiss
		if (this.mediaRecorder) {
			this.mediaRecorder.onstop = null;
			if (this.mediaRecorder.state !== "inactive") {
				this.mediaRecorder.stop();
			}
			this.mediaRecorder = null;
		}

		if (this.stream) {
			this.stream.getTracks().forEach((track) => track.stop());
			this.stream = null;
		}

		this.audioChunks = [];
		this.stopTimer();
		this.stopWaveform();

		if (this.audioContext) {
			void this.audioContext.close();
			this.audioContext = null;
		}

		this.contentEl.empty();
	}
}
