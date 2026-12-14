/**
 * Markdown utilities for SpeakNotes
 * Converts structured content to Markdown for Obsidian export
 */

import type {
	SpeakNotesNote,
	ContentFormat,
	StructuredContent,
	NoteData,
	TranscriptData,
	BulletPointsData,
	BlogPostData,
	TweetThreadData,
	LinkedInArticleData,
	MeetingNotesData,
	NewsArticleData,
	QAFormatData,
	PresentationSlidesData,
	BookSummaryData,
	EmailNewsletterData,
	VideoScriptData,
	FlashCardsData,
} from "../types/speaknotes";

const FORMAT_LABELS: Record<ContentFormat, string> = {
	note: "Note",
	transcript: "Transcript",
	bulletpoints: "Bullet Points",
	"blog-post": "Blog Post",
	"tweet-thread": "Tweet Thread",
	"linkedin-article": "LinkedIn Article",
	"meeting-notes": "Meeting Notes",
	"news-article": "News Article",
	"qa-format": "Q&A Format",
	"presentation-slides": "Presentation Slides",
	"book-summary": "Book Summary",
	"email-newsletter": "Email Newsletter",
	"video-script": "Video Script",
	"flash-cards": "Flash Cards",
};

function pushBulletList(out: string[], items: readonly string[], trailing: string): void {
	for (let i = 0; i < items.length; i++) {
		if (i > 0) out.push("\n");
		out.push("- ", items[i]);
	}
	out.push(trailing);
}

/**
 * Convert structured content to Markdown based on format
 * Returns formatted markdown string for Obsidian
 */
export function structuredContentToMarkdown(content: StructuredContent): string {
	const { format, data } = content;

	switch (format) {
		case "note":
			return noteToMarkdown(data as NoteData);
		case "transcript":
			return transcriptToMarkdown(data as TranscriptData);
		case "bulletpoints":
			return bulletPointsToMarkdown(data as BulletPointsData);
		case "blog-post":
			return blogPostToMarkdown(data as BlogPostData);
		case "tweet-thread":
			return tweetThreadToMarkdown(data as TweetThreadData);
		case "linkedin-article":
			return linkedInArticleToMarkdown(data as LinkedInArticleData);
		case "meeting-notes":
			return meetingNotesToMarkdown(data as MeetingNotesData);
		case "news-article":
			return newsArticleToMarkdown(data as NewsArticleData);
		case "qa-format":
			return qaFormatToMarkdown(data as QAFormatData);
		case "presentation-slides":
			return presentationSlidesToMarkdown(data as PresentationSlidesData);
		case "book-summary":
			return bookSummaryToMarkdown(data as BookSummaryData);
		case "email-newsletter":
			return emailNewsletterToMarkdown(data as EmailNewsletterData);
		case "video-script":
			return videoScriptToMarkdown(data as VideoScriptData);
		case "flash-cards":
			return flashCardsToMarkdown(data as FlashCardsData);
		default:
			// Unknown format, return empty string (will fall back to summary)
			return "";
	}
}

/**
 * Note format - simple content with optional key points
 */
function noteToMarkdown(data: NoteData): string {
	if (!data.keyPoints || data.keyPoints.length === 0) {
		return `${data.content}\n`;
	}
	const out: string[] = [data.content, "\n\n### Key Points\n\n"];
	pushBulletList(out, data.keyPoints, "\n");
	return out.join("");
}

/**
 * Transcript format - segments with optional speakers and timestamps
 */
function transcriptToMarkdown(data: TranscriptData): string {
	const out: string[] = [];

	for (let i = 0; i < data.segments.length; i++) {
		const segment = data.segments[i];
		if (segment.speaker && segment.timestamp) {
			out.push(`**${segment.speaker}** *${segment.timestamp}*\n`);
		} else if (segment.speaker) {
			out.push(`**${segment.speaker}**\n`);
		} else if (segment.timestamp) {
			out.push(`*${segment.timestamp}*\n`);
		}
		out.push(segment.text, "\n\n");
	}

	return out.join("");
}

/**
 * Bullet points format - simple list or sectioned lists
 */
function bulletPointsToMarkdown(data: BulletPointsData): string {
	const out: string[] = [];

	if (data.sections && data.sections.length > 0) {
		for (let i = 0; i < data.sections.length; i++) {
			const section = data.sections[i];
			if (section.heading) {
				out.push(`### ${section.heading}\n\n`);
			}
			pushBulletList(out, section.points, "\n\n");
		}
	} else if (data.points && data.points.length > 0) {
		pushBulletList(out, data.points, "\n");
	}

	return out.join("");
}

/**
 * Blog post format - headline, intro, sections, conclusion
 */
function blogPostToMarkdown(data: BlogPostData): string {
	const out: string[] = [`## ${data.headline}\n\n`, `${data.introduction}\n\n`];

	for (let i = 0; i < data.sections.length; i++) {
		const section = data.sections[i];
		out.push(`### ${section.heading}\n\n`, `${section.content}\n\n`);
	}

	if (data.conclusion) {
		out.push(`### Conclusion\n\n${data.conclusion}\n`);
	}

	return out.join("");
}

/**
 * Tweet thread format - numbered tweets
 */
function tweetThreadToMarkdown(data: TweetThreadData): string {
	const out: string[] = [`**Thread: ${data.threadTopic}**\n\n`];

	for (let i = 0; i < data.tweets.length; i++) {
		const tweet = data.tweets[i];
		const prefix = tweet.isHook ? "🧵 " : "";
		out.push(`${i + 1}/ ${prefix}${tweet.content}\n\n`);
	}

	return out.join("");
}

/**
 * LinkedIn article format - professional content with key points
 */
function linkedInArticleToMarkdown(data: LinkedInArticleData): string {
	const out: string[] = [`## ${data.headline}\n\n`, `${data.hook}\n\n`];

	if (data.keyPoints && data.keyPoints.length > 0) {
		out.push("### Key Insights\n\n");
		for (let i = 0; i < data.keyPoints.length; i++) {
			const point = data.keyPoints[i];
			out.push(`**${point.point}**\n`);
			if (point.elaboration) {
				out.push(`${point.elaboration}\n`);
			}
			out.push("\n");
		}
	}

	out.push(`${data.conclusion}\n`);

	if (data.hashtags && data.hashtags.length > 0) {
		out.push("\n");
		for (let i = 0; i < data.hashtags.length; i++) {
			if (i > 0) out.push(" ");
			out.push(`#${data.hashtags[i]}`);
		}
		out.push("\n");
	}

	return out.join("");
}

/**
 * Meeting notes format - structured meeting documentation
 */
function meetingNotesToMarkdown(data: MeetingNotesData): string {
	const out: string[] = [];

	if (data.meetingTitle) {
		out.push(`## ${data.meetingTitle}\n\n`);
	}

	if (data.attendees && data.attendees.length > 0) {
		out.push("### Attendees\n");
		pushBulletList(out, data.attendees, "\n\n");
	}

	if (data.discussionPoints && data.discussionPoints.length > 0) {
		out.push("### Discussion Points\n\n");
		for (let i = 0; i < data.discussionPoints.length; i++) {
			const point = data.discussionPoints[i];
			out.push(`#### ${point.topic}\n`);
			pushBulletList(out, point.notes, "\n");
			if (point.decisions && point.decisions.length > 0) {
				out.push("\n**Decisions:**\n");
				pushBulletList(out, point.decisions, "\n");
			}
			out.push("\n");
		}
	}

	if (data.actionItems && data.actionItems.length > 0) {
		out.push("### Action Items\n");
		for (let i = 0; i < data.actionItems.length; i++) {
			const item = data.actionItems[i];
			out.push(`- [ ] ${item.task}`);
			if (item.assignee) out.push(` (@${item.assignee})`);
			if (item.dueDate) out.push(` - Due: ${item.dueDate}`);
			if (item.priority) out.push(` [${item.priority}]`);
			out.push("\n");
		}
		out.push("\n");
	}

	if (data.nextSteps && data.nextSteps.length > 0) {
		out.push("### Next Steps\n");
		pushBulletList(out, data.nextSteps, "\n");
	}

	return out.join("");
}

/**
 * News article format - journalistic structure
 */
function newsArticleToMarkdown(data: NewsArticleData): string {
	const out: string[] = [`## ${data.headline}\n\n`];

	if (data.subheadline) {
		out.push(`*${data.subheadline}*\n\n`);
	}

	out.push(`${data.lead}\n\n`);

	if (data.body && data.body.length > 0) {
		for (let i = 0; i < data.body.length; i++) {
			const section = data.body[i];
			if (section.heading) {
				out.push(`### ${section.heading}\n\n`);
			}
			out.push(section.paragraphs.join("\n\n"), "\n\n");
		}
	}

	if (data.quotes && data.quotes.length > 0) {
		out.push("### Notable Quotes\n\n");
		for (let i = 0; i < data.quotes.length; i++) {
			const quote = data.quotes[i];
			out.push(`> "${quote.text}"`);
			if (quote.attribution) {
				out.push(` — ${quote.attribution}`);
			}
			out.push("\n\n");
		}
	}

	return out.join("");
}

/**
 * Q&A format - question and answer pairs
 */
function qaFormatToMarkdown(data: QAFormatData): string {
	const out: string[] = [`## ${data.topic}\n\n`];

	for (let i = 0; i < data.pairs.length; i++) {
		const pair = data.pairs[i];
		out.push(`### Q: ${pair.question}\n\n`, `**A:** ${pair.answer}\n\n`);
		if (pair.followUp) {
			out.push(`*Follow-up: ${pair.followUp}*\n\n`);
		}
	}

	return out.join("");
}

/**
 * Presentation slides format - slide-by-slide breakdown
 */
function presentationSlidesToMarkdown(data: PresentationSlidesData): string {
	const out: string[] = [`## Presentation (${data.totalSlides} slides)\n\n`];

	for (let i = 0; i < data.slides.length; i++) {
		const slide = data.slides[i];
		out.push(`### Slide ${slide.slideNumber}: ${slide.title}\n\n`);
		if (slide.subtitle) {
			out.push(`*${slide.subtitle}*\n\n`);
		}
		if (slide.bullets && slide.bullets.length > 0) {
			pushBulletList(out, slide.bullets, "\n\n");
		}
		if (slide.speakerNotes) {
			out.push(`> **Speaker Notes:** ${slide.speakerNotes}\n\n`);
		}
	}

	return out.join("");
}

/**
 * Book summary format - comprehensive book overview
 */
function bookSummaryToMarkdown(data: BookSummaryData): string {
	const out: string[] = [];

	if (data.bookTitle) {
		out.push(`## ${data.bookTitle}\n\n`);
	}
	if (data.author) {
		out.push(`*by ${data.author}*\n\n`);
	}

	out.push(`### Overview\n\n${data.overview}\n\n`);

	if (data.mainThemes && data.mainThemes.length > 0) {
		out.push("### Main Themes\n\n");
		for (let i = 0; i < data.mainThemes.length; i++) {
			const theme = data.mainThemes[i];
			out.push(`**${theme.theme}**\n${theme.description}\n\n`);
		}
	}

	if (data.keyTakeaways && data.keyTakeaways.length > 0) {
		out.push("### Key Takeaways\n\n");
		pushBulletList(out, data.keyTakeaways, "\n\n");
	}

	if (data.quotes && data.quotes.length > 0) {
		out.push("### Notable Quotes\n\n");
		for (let i = 0; i < data.quotes.length; i++) {
			const quote = data.quotes[i];
			out.push(`> "${quote.text}"`);
			if (quote.context) {
				out.push(` *(${quote.context})*`);
			}
			out.push("\n\n");
		}
	}

	return out.join("");
}

/**
 * Email newsletter format - email-style content
 */
function emailNewsletterToMarkdown(data: EmailNewsletterData): string {
	const out: string[] = [`## ${data.subject}\n\n`];

	if (data.greeting) {
		out.push(`${data.greeting}\n\n`);
	}

	for (let i = 0; i < data.sections.length; i++) {
		const section = data.sections[i];
		if (section.heading) {
			out.push(`### ${section.heading}\n\n`);
		}
		out.push(`${section.content}\n\n`);
	}

	if (data.ctaText) {
		out.push(`**${data.ctaText}**\n\n`);
	}

	out.push(`${data.signOff}\n`);

	return out.join("");
}

/**
 * Video script format - scene-by-scene breakdown
 */
function videoScriptToMarkdown(data: VideoScriptData): string {
	const out: string[] = [`## ${data.title}\n\n`];

	if (data.duration) {
		out.push(`*Duration: ${data.duration}*\n\n`);
	}

	for (let i = 0; i < data.scenes.length; i++) {
		const scene = data.scenes[i];
		out.push(`### Scene ${scene.sceneNumber}`);
		if (scene.timestamp) {
			out.push(` (${scene.timestamp})`);
		}
		out.push("\n\n", `**Narration:**\n${scene.narration}\n\n`);

		if (scene.visualCues) {
			out.push(`**Visual Cues:**\n${scene.visualCues}\n\n`);
		}
	}

	if (data.callToAction) {
		out.push(`### Call to Action\n\n${data.callToAction}\n`);
	}

	return out.join("");
}

/**
 * Flash cards format - study cards with Q&A
 */
function flashCardsToMarkdown(data: FlashCardsData): string {
	const out: string[] = [`## ${data.topic}\n\n`, `*${data.totalCards} cards*\n\n`];

	for (let i = 0; i < data.cards.length; i++) {
		const card = data.cards[i];
		out.push(`### Card ${card.id}`);
		if (card.category) {
			out.push(` (${card.category})`);
		}
		out.push("\n\n", `**Q:** ${card.front}\n\n`, `**A:** ${card.back}\n\n`);
		if (card.hint) {
			out.push(`*Hint: ${card.hint}*\n\n`);
		}
		out.push("---\n\n");
	}

	return out.join("");
}

/**
 * Get the formatted content for a note
 * Uses structuredContent if available, otherwise falls back to summary
 */
export function getFormattedContent(note: SpeakNotesNote): string {
	// If we have structured content, use the formatter
	if (note.structuredContent && note.structuredContent.data) {
		const formatted = structuredContentToMarkdown(note.structuredContent);
		if (formatted) {
			return formatted;
		}
	}

	// Fall back to summary field
	return note.summary || "";
}

/**
 * Get format label for display
 */
export function getFormatLabel(format: ContentFormat): string {
	return FORMAT_LABELS[format] || format;
}
