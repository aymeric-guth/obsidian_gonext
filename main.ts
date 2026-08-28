// @ts-ignore
import {
	App,
	Component,
	Editor,
	FuzzyMatch,
	FuzzySuggestModal,
	Plugin,
	Workspace,
	// @ts-ignore
	HTMLElement,
	addIcon,
	CachedMetadata,
	MarkdownRenderer,
	MarkdownView,
	Modal,
	TFile,
	parseFrontMatterAliases,
	parseLinktext,
	Notice,
	setIcon,
} from "obsidian";
import { v4 as uuidv4, v1 as uuidv1 } from "uuid";
const Astronomy = require("astronomy-engine");

const {
	Body,
	Observer,
	SearchRiseSet,
	SearchAltitude,
	SearchHourAngle,
	Illumination,
} = Astronomy;

const INDEX_NOTE_PATH = "Notes/eec0a297-982c-471c-9748-4943ec45fe94.md";
const LINK_TOPIC_TO_NODE_EXCLUDED_UUIDS = new Set<string>([
	// Add node UUIDs here.
]);

interface IndexLinkEntry {
	target: string;
	alias: string;
}

interface DatedNote {
	file: TFile;
	date: string;
	cache: CachedMetadata;
}

interface Note {
	file: TFile;
	cache: CachedMetadata;
}

interface GepetoLogEntry {
	headline: string;
	file: TFile;
}

interface GepetoTopic {
	topic: string;
	logs: GepetoLogEntry[];
}

const NAMED_LINK_TYPES = [
	"asset",
	"source",
	"push",
	"pull",
	"resource",
] as const;

type NamedLinkType = (typeof NAMED_LINK_TYPES)[number];

interface WikiLinkMatch {
	text: string;
	line: number;
	from: number;
	to: number;
}

interface MarkdownHeading {
	level: number;
	heading: string;
	line: number;
}

interface MarkdownSection {
	headingLine: number;
	contentStartLine: number;
	contentEndLine: number;
}

interface TaskWikiLink {
	link: string;
	checked: boolean;
}

interface ParsedWikiLink {
	target: string;
	alias: string | undefined;
}

/**
 * Calcule les principaux événements solaires et lunaires.
 *
 * @param {number} latitude         Latitude en degrés, nord positif.
 * @param {number} longitude        Longitude en degrés, est positif.
 * @param {Date} date              Date/instant appartenant au jour à calculer.
 * @param {number} utcOffsetHours  Offset UTC total, ex. +2 pour UTC+2.
 *
 * @returns {{
 *   sun: {
 *     firstLight: Date|null,
 *     rise: Date|null,
 *     zenith: Date|null,
 *     set: Date|null,
 *     lastLight: Date|null
 *   },
 *   moon: {
 *     rise: Date|null,
 *     zenith: Date|null,
 *     set: Date|null,
 *     phase: number
 *   }
 * }}
 */
function astronomyDay(latitude, longitude, date, utcOffsetHours) {
	const HOUR = 3600_000;
	const DAY = 24 * HOUR;
	const offset = utcOffsetHours * HOUR;

	/*
	 * Détermine la date civile locale à partir de `date`
	 * et de l'offset fourni.
	 */
	const localDate = new Date(date.getTime() + offset);

	const year = localDate.getUTCFullYear();
	const month = localDate.getUTCMonth();
	const day = localDate.getUTCDate();

	/*
	 * Minuit local converti en instant UTC.
	 *
	 * Exemple:
	 *   2026-08-22 00:00 UTC+2
	 *   -> 2026-08-21 22:00 UTC
	 */
	const start = new Date(Date.UTC(year, month, day) - offset);

	const end = new Date(start.getTime() + DAY);

	const observer = new Observer(
		latitude,
		longitude,
		0, // altitude en mètres
	);

	function astroTimeToDate(value) {
		return value ? new Date(value.date.getTime()) : null;
	}

	function hourAngleToDate(value) {
		return value ? new Date(value.time.date.getTime()) : null;
	}

	function insideDay(value) {
		if (!value) {
			return null;
		}

		const d = value.date;

		if (d >= start && d < end) {
			return new Date(d.getTime());
		}

		return null;
	}

	function hourAngleInsideDay(value) {
		if (!value) {
			return null;
		}

		const d = value.time.date;

		if (d >= start && d < end) {
			return new Date(d.getTime());
		}

		return null;
	}

	/*
	 * Soleil
	 *
	 * -6° = crépuscule civil :
	 *   firstLight = début de l'aube civile
	 *   lastLight  = fin du crépuscule civil
	 */

	const firstLight = insideDay(
		SearchAltitude(Body.Sun, observer, +1, start, 1, -6),
	);

	const sunRise = insideDay(SearchRiseSet(Body.Sun, observer, +1, start, 1));

	const sunZenith = hourAngleInsideDay(
		SearchHourAngle(Body.Sun, observer, 0, start, +1),
	);

	const sunSet = insideDay(SearchRiseSet(Body.Sun, observer, -1, start, 1));

	const lastLight = insideDay(
		SearchAltitude(Body.Sun, observer, -1, start, 1, -6),
	);

	/*
	 * Lune
	 *
	 * Convention importante :
	 *
	 * on recherche d'abord le lever ayant lieu pendant
	 * la date locale demandée.
	 *
	 * Puis :
	 *
	 *     rise -> zenith -> set
	 *
	 * Le coucher peut donc légitimement avoir lieu
	 * le lendemain civil.
	 */

	const moonRiseAstro = SearchRiseSet(Body.Moon, observer, +1, start, 1);

	let moonRise = null;
	let moonZenith = null;
	let moonSet = null;

	if (
		moonRiseAstro &&
		moonRiseAstro.date >= start &&
		moonRiseAstro.date < end
	) {
		moonRise = astroTimeToDate(moonRiseAstro);

		/*
		 * Cherche la culmination qui suit ce lever.
		 */
		const zenithEvent = SearchHourAngle(
			Body.Moon,
			observer,
			0,
			moonRise,
			+1,
		);

		moonZenith = hourAngleToDate(zenithEvent);

		/*
		 * Cherche ensuite le coucher qui suit
		 * cette culmination.
		 *
		 * Il peut être situé le lendemain.
		 */
		const moonSetAstro = SearchRiseSet(
			Body.Moon,
			observer,
			-1,
			moonZenith,
			2,
		);

		moonSet = astroTimeToDate(moonSetAstro);
	}

	/*
	 * Phase lunaire à midi local.
	 *
	 * phase_fraction :
	 *     0.0 = nouvelle lune
	 *     0.5 = demi-disque éclairé
	 *     1.0 = pleine lune
	 */
	const localNoon = new Date(start.getTime() + 12 * HOUR);

	const phase = Illumination(Body.Moon, localNoon).phase_fraction * 100;

	return {
		sun: {
			firstLight,
			rise: sunRise,
			zenith: sunZenith,
			set: sunSet,
			lastLight,
		},

		moon: {
			rise: moonRise,
			zenith: moonZenith,
			set: moonSet,
			phase,
		},
	};
}

function normalizeHeadingText(heading: string): string {
	return heading
		.trim()
		.replace(/[ \t]+#+[ \t]*$/, "")
		.trim();
}

function getMarkdownHeadings(markdown: string): MarkdownHeading[] {
	const lines = markdown.split(/\r?\n/);
	const headings: MarkdownHeading[] = [];
	let frontmatter = lines[0]?.trim() === "---";
	let fenceCharacter: "`" | "~" | undefined;
	let fenceLength = 0;

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];

		if (frontmatter) {
			if (index > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line)) {
				frontmatter = false;
			}
			continue;
		}

		const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (fenceCharacter !== undefined) {
			if (
				fence !== null &&
				fence[1][0] === fenceCharacter &&
				fence[1].length >= fenceLength &&
				fence[2].trim() === ""
			) {
				fenceCharacter = undefined;
				fenceLength = 0;
			}
			continue;
		}

		if (fence !== null) {
			fenceCharacter = fence[1][0] as "`" | "~";
			fenceLength = fence[1].length;
			continue;
		}

		const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?)[ \t]*|[ \t]*)$/.exec(line);
		if (match === null) {
			continue;
		}

		headings.push({
			level: match[1].length,
			heading: normalizeHeadingText(match[2] ?? ""),
			line: index,
		});
	}

	return headings;
}

function appendTopicHeading(markdown: string, topic: string): string {
	const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
	let separator = "";

	if (markdown.length > 0 && !markdown.endsWith(newline + newline)) {
		separator = markdown.endsWith(newline) ? newline : newline + newline;
	}

	return `${markdown}${separator}### ${topic}${newline}`;
}

function getMarkdownSections(
	markdown: string,
	level: number,
	heading: string,
): MarkdownSection[] {
	const headings = getMarkdownHeadings(markdown);
	return headings
		.filter(
			(candidate) =>
				candidate.level === level && candidate.heading === heading,
		)
		.map((candidate) => {
			const nextHeading = headings.find(
				(next) =>
					next.line > candidate.line && next.level <= candidate.level,
			);
			return {
				headingLine: candidate.line,
				contentStartLine: candidate.line + 1,
				contentEndLine:
					nextHeading?.line ?? markdown.split(/\r?\n/).length,
			};
		});
}

function getContentSections(markdown: string): MarkdownSection[] {
	return [
		...getMarkdownSections(markdown, 2, "content"),
		...getMarkdownSections(markdown, 2, "Content"),
	].sort((left, right) => left.headingLine - right.headingLine);
}

function getMarkdownSectionContent(
	markdown: string,
	section: MarkdownSection,
): string {
	const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
	const lines = markdown
		.split(/\r?\n/)
		.slice(section.contentStartLine, section.contentEndLine);

	while (lines.length > 0 && lines[0].trim() === "") {
		lines.shift();
	}
	while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
		lines.pop();
	}
	return lines.join(newline);
}

function parseTaskWikiLinkList(lines: string[]): TaskWikiLink[] | null {
	const links: TaskWikiLink[] = [];
	for (const line of lines) {
		if (line.trim() === "") {
			continue;
		}

		const task = /^- \[( |x)\] (\[\[[^\]\r\n]+\]\])$/.exec(line);
		if (task === null) {
			return null;
		}
		links.push({ link: task[2], checked: task[1] === "x" });
	}

	return links;
}

function parseWikiLink(link: string): ParsedWikiLink | null {
	const match = /^\[\[([^\]\r\n]+)\]\]$/.exec(link);
	if (match === null) {
		return null;
	}

	const separator = match[1].indexOf("|");
	if (separator === -1) {
		return { target: match[1].trim(), alias: undefined };
	}

	return {
		target: match[1].slice(0, separator).trim(),
		alias: match[1].slice(separator + 1).trim(),
	};
}

function replaceMarkdownSectionContent(
	markdown: string,
	section: MarkdownSection,
	replacement: string[],
): string {
	const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
	const hadFinalNewline = markdown.endsWith(newline);
	const lines = markdown.split(/\r?\n/);
	if (hadFinalNewline) {
		lines.pop();
	}

	const contentEndLine = Math.min(section.contentEndLine, lines.length);
	const nextLines = [...replacement];
	if (contentEndLine < lines.length) {
		nextLines.push("");
	}
	lines.splice(
		section.contentStartLine,
		contentEndLine - section.contentStartLine,
		...nextLines,
	);

	const result = lines.join(newline);
	return hadFinalNewline ? `${result}${newline}` : result;
}

function appendLogsSection(markdown: string, links: string[]): string {
	const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
	let separator = "";
	if (markdown.length > 0 && !markdown.endsWith(newline + newline)) {
		separator = markdown.endsWith(newline) ? newline : newline + newline;
	}
	return `${markdown}${separator}## logs${newline}${links.join(newline)}${newline}`;
}

function findFirstWikiLink(
	line: string,
	lineNumber: number,
): WikiLinkMatch | null {
	const match = /!?\[\[[^\]\r\n]+\]\]/.exec(line);
	if (match === null) {
		return null;
	}

	return {
		text: match[0],
		line: lineNumber,
		from: match.index,
		to: match.index + match[0].length,
	};
}

class NamedLinkSuggestModal extends FuzzySuggestModal<NamedLinkType> {
	constructor(
		app: App,
		private editor: Editor,
		private link: WikiLinkMatch,
	) {
		super(app);
		this.setPlaceholder("Select a link name...");
		this.emptyStateText = "No matching link name";
		this.setInstructions([
			{ command: "↑↓", purpose: "navigate" },
			{ command: "↵", purpose: "select" },
			{ command: "esc", purpose: "dismiss" },
		]);
	}

	getItems(): NamedLinkType[] {
		return [...NAMED_LINK_TYPES];
	}

	getItemText(item: NamedLinkType): string {
		return item;
	}

	onChooseItem(item: NamedLinkType): void {
		const from = { line: this.link.line, ch: this.link.from };
		const to = { line: this.link.line, ch: this.link.to };
		if (this.editor.getRange(from, to) !== this.link.text) {
			new Notice("The wikilink changed before it could be named");
			return;
		}

		const replacement = `[${item}::${this.link.text}]`;
		this.editor.replaceRange(replacement, from, to);
		this.editor.setCursor({
			line: this.link.line,
			ch: this.link.from + replacement.length,
		});
		this.editor.focus();
	}
}

interface NativeLinkSuggestion {
	type?: string;
	alias?: string;
	file?: TFile;
	downranked?: boolean;
}

interface NativeLinkSuggest {
	onTrigger?: (...args: any[]) => unknown;
	getSuggestions: (...args: any[]) => any;
	suggestManager?: {
		getFileSuggestions?: (...args: any[]) => unknown;
	};
}

class IndexLinkSuggestModal extends FuzzySuggestModal<IndexLinkEntry> {
	constructor(
		app: App,
		private entries: IndexLinkEntry[],
		private sourcePath: string,
		private onChooseEntry?: (entry: IndexLinkEntry) => void,
	) {
		super(app);
		this.setPlaceholder("Search index links...");
		this.emptyStateText = "No matching index link";
	}

	getItems(): IndexLinkEntry[] {
		return this.entries;
	}

	getItemText(item: IndexLinkEntry): string {
		return item.alias;
	}

	getFileFromLeaf(leaf): TFile {
		let file = undefined;
		try {
			// @ts-ignore
			file = leaf.view.file;
		} catch {
			return undefined;
		}
		// @ts-ignore
		return this.app.vault.getAbstractFileByPath(file);
	}

	openViewInNewTabIfNotOpened(name: string) {
		const f = this.app.vault.getAbstractFileByPath(name);
		if (f === undefined || f === null) {
			console.warn(`file not found ${name}`);
			return;
		}

		const active = this.app.workspace.getLeaf();
		// @ts-ignore
		const root = active.parent;
		// rechercher si pas déja ouvert dans les onglets actifs
		// sinon créer un nouvel onglet, ouvrir le fichier, et en faire l'onglet actif
		let found = false;
		let node = undefined;
		const emptyTabs = [];

		for (const leaf of root.children) {
			const file = this.getFileFromLeaf(leaf);
			if (file === undefined || file === null) {
				emptyTabs.push(leaf);
				continue;
			}

			if (file.name === f.name) {
				found = true;
				node = leaf;
			}
		}

		if (!found) {
			if (emptyTabs.length > 0) {
				node = emptyTabs[0];
			} else {
				this.app.workspace.createLeafInParent(
					root,
					root.children.length + 1,
				);
				node = root.children[root.children.length - 1];
			}
		}

		node.openFile(f, { active: true });
	}

	onChooseItem(item: IndexLinkEntry): void {
		if (this.onChooseEntry !== undefined) {
			this.onChooseEntry(item);
			return;
		}
		this.openViewInNewTabIfNotOpened(`${item.target}.md`);
	}
}

class TopicSuggestModal extends FuzzySuggestModal<string> {
	constructor(
		app: App,
		private topics: string[],
		private onChooseTopic: (topic: string) => void,
		private allowCreate = false,
	) {
		super(app);
		this.setPlaceholder(
			allowCreate ? "Find or create a topic..." : "Select a topic...",
		);
		this.emptyStateText = allowCreate
			? "Type a topic to create it"
			: "No matching topic";
	}

	getItems(): string[] {
		return this.topics;
	}

	getItemText(topic: string): string {
		return topic;
	}

	getSuggestions(query: string): FuzzyMatch<string>[] {
		const topic = normalizeHeadingText(query);
		const suggestions = super.getSuggestions(topic);
		if (
			!this.allowCreate ||
			topic.length === 0 ||
			this.topics.includes(topic)
		) {
			return suggestions;
		}

		return [
			{
				item: topic,
				match: { score: 0, matches: [[0, topic.length]] },
			},
			...suggestions,
		];
	}

	onChooseItem(topic: string): void {
		this.onChooseTopic(topic);
	}
}

class GepetoTopicsModal extends Modal {
	private markdownComponent: Component | undefined;
	private renderGeneration = 0;

	constructor(
		app: App,
		private topics: GepetoTopic[],
		private openFileInEditor: (path: string) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText("Fuck You Gepeto");
		this.modalEl.addClass("gonext-gepeto-modal");
		this.showTopics();
	}

	onClose(): void {
		this.renderGeneration += 1;
		this.unloadMarkdown();
		this.contentEl.empty();
	}

	private unloadMarkdown(): void {
		this.markdownComponent?.unload();
		this.markdownComponent = undefined;
	}

	private scrollToTopic(markdownEl: HTMLElement, topic: string): void {
		const headings = markdownEl.querySelectorAll<HTMLHeadingElement>("h3");
		for (let index = 0; index < headings.length; index += 1) {
			const heading = headings.item(index);
			const renderedTopic = normalizeHeadingText(
				heading.getAttribute("data-heading") ??
				heading.textContent ??
				"",
			);
			if (renderedTopic === topic) {
				heading.scrollIntoView({ block: "start" });
				return;
			}
		}
	}

	private startScreen(
		back:
			| {
				label: string;
				onClick: () => void;
			}
			| undefined = undefined,
	): {
		body: HTMLElement;
		generation: number;
		toolbar: HTMLElement | undefined;
	} {
		this.renderGeneration += 1;
		this.unloadMarkdown();
		this.contentEl.empty();

		const screen = this.contentEl.createDiv({
			cls: "gonext-gepeto-screen",
		});
		let toolbar: HTMLElement | undefined;
		if (back !== undefined) {
			toolbar = screen.createDiv({
				cls: "gonext-gepeto-toolbar",
			});
			const backButton = toolbar.createEl("button", {
				cls: "gonext-gepeto-back clickable-icon",
				attr: {
					type: "button",
					"aria-label": `Back to ${back.label}`,
				},
			});
			setIcon(backButton, "arrow-left");
			backButton.createSpan({ text: back.label });
			backButton.addEventListener("click", back.onClick);
		}

		return {
			body: screen.createDiv({ cls: "gonext-gepeto-body" }),
			generation: this.renderGeneration,
			toolbar,
		};
	}

	private showTopics(): void {
		const { body } = this.startScreen();
		body.createEl("h2", { text: "Topics" });

		if (this.topics.length === 0) {
			body.createDiv({
				cls: "gonext-gepeto-empty",
				text: "No topics found.",
			});
			return;
		}

		const list = body.createDiv({ cls: "gonext-gepeto-topic-list" });
		for (const topic of this.topics) {
			const button = list.createEl("button", {
				cls: "gonext-gepeto-topic",
				attr: { type: "button" },
			});
			button.createSpan({
				cls: "gonext-gepeto-topic-name",
				text: topic.topic,
			});
			button.createSpan({
				cls: "gonext-gepeto-topic-count",
				text: `${topic.logs.length} ${topic.logs.length === 1 ? "log" : "logs"
					}`,
			});
			button.addEventListener("click", () => this.showTopic(topic));
		}
	}

	private showTopic(topic: GepetoTopic): void {
		const { body } = this.startScreen({
			label: "Topics",
			onClick: () => this.showTopics(),
		});
		body.createEl("h2", { text: topic.topic });

		const list = body.createDiv({ cls: "gonext-gepeto-topic-list" });
		for (const log of topic.logs) {
			const button = list.createEl("button", {
				cls: "gonext-gepeto-topic gonext-gepeto-log",
				attr: { type: "button" },
			});
			button.createSpan({
				cls: "gonext-gepeto-topic-name",
				text: log.headline,
			});
			button.addEventListener("click", () => {
				void this.showLog(topic, log);
			});
		}
	}

	private async showLog(
		topic: GepetoTopic,
		log: GepetoLogEntry,
	): Promise<void> {
		const { body, generation, toolbar } = this.startScreen({
			label: topic.topic,
			onClick: () => this.showTopic(topic),
		});
		if (toolbar !== undefined) {
			const editButton = toolbar.createEl("button", {
				cls: "gonext-gepeto-edit clickable-icon",
				attr: {
					type: "button",
					"aria-label": "Edit note",
				},
			});
			setIcon(editButton, "pencil");
			editButton.createSpan({ text: "Edit" });
			editButton.addEventListener("click", () => {
				this.close();
				this.openFileInEditor(log.file.path);
			});
		}
		const markdownEl = body.createDiv({
			cls: [
				"gonext-gepeto-markdown",
				"gonext-gepeto-preview",
				"markdown-preview-view",
				"markdown-rendered",
			],
		});
		markdownEl.createDiv({
			cls: "gonext-gepeto-loading",
			text: "Loading note…",
		});

		let markdown: string;
		try {
			markdown = await this.app.vault.cachedRead(log.file);
		} catch (error) {
			if (generation !== this.renderGeneration) {
				return;
			}
			console.error(`Unable to read note: ${log.file.path}`, error);
			markdownEl.empty();
			markdownEl.createDiv({
				cls: "gonext-gepeto-empty",
				text: `Unable to read note: ${log.file.path}`,
			});
			return;
		}

		if (generation !== this.renderGeneration) {
			return;
		}

		markdownEl.empty();
		const component = new Component();
		component.load();
		this.markdownComponent = component;
		try {
			await MarkdownRenderer.render(
				this.app,
				markdown,
				markdownEl,
				log.file.path,
				component,
			);
		} catch (error) {
			if (generation !== this.renderGeneration) {
				return;
			}
			console.error(`Unable to render note: ${log.file.path}`, error);
			markdownEl.empty();
			markdownEl.createDiv({
				cls: "gonext-gepeto-empty",
				text: `Unable to render note: ${log.file.path}`,
			});
			return;
		}

		if (generation === this.renderGeneration) {
			this.scrollToTopic(markdownEl, topic.topic);
		}
	}
}

const dayShort = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const monthShort = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];

// Remember to rename these classes and interfaces!
interface MyPluginSettings {
	mySetting: string;
	managedHeadingAliases: { [path: string]: string };
}

const DEFAULT_SETTINGS: MyPluginSettings = {
	mySetting: "default",
	managedHeadingAliases: {},
};

export default class MyPlugin extends Plugin {
	settings: MyPluginSettings;
	workspace: Workspace;
	metadataCache: any;
	dv: any;
	// @ts-ignore
	render: Render;
	debug: boolean;
	taskInStatusBar: HTMLElement;
	api: any;
	vaultContent: TFile[] = [];
	vaultContentDict: { [id: string]: TFile } = {};
	headingAliasTimers: Map<string, number> = new Map();
	headingAliasSyncs: Map<string, Promise<void>> = new Map();
	aliasSettingsSaveTimer: number = undefined;
	restoreNativeLinkSuggestionSort: (() => void) | undefined;

	openViewInNewTabIfNotOpened(name: string, mode?: "source" | "preview") {
		const f = this.app.vault.getAbstractFileByPath(name);
		if (f === undefined || f === null) {
			console.warn(`file not found ${name}`);
			return;
		}

		const active = this.app.workspace.getLeaf();
		// @ts-ignore
		const root = active.parent;
		// rechercher si pas déja ouvert dans les onglets actifs
		// sinon créer un nouvel onglet, ouvrir le fichier, et en faire l'onglet actif
		let found = false;
		let node = undefined;
		const emptyTabs = [];

		for (const leaf of root.children) {
			const file = this.getFileFromLeaf(leaf);
			if (file === undefined || file === null) {
				emptyTabs.push(leaf);
				continue;
			}

			if (file.name === f.name) {
				found = true;
				node = leaf;
			}
		}
		if (!found) {
			if (emptyTabs.length > 0) {
				node = emptyTabs[0];
			} else {
				this.app.workspace.createLeafInParent(
					root,
					root.children.length + 1,
				);
				node = root.children[root.children.length - 1];
			}
		}

		node.openFile(f, {
			active: true,
			state: mode === undefined ? undefined : { mode },
		});
	}

	getFileFromLeaf(leaf): TFile {
		let file = undefined;
		try {
			// @ts-ignore
			file = leaf.view.file;
		} catch {
			return undefined;
		}
		// @ts-ignore
		return this.app.vault.getAbstractFileByPath(file);
	}

	extractUUIDFromLink(link: string) {
		Assert.True(
			link.length >= 36,
			`extractUUIDFromLink: Invalid parameter type: link: "${link}"`,
		);

		// at this point link is either form uuid#heading || invalid
		// we can safely assume 0:36 is the uuid
		Assert.True(
			Helper.isUUID(link.slice(0, 36)),
			`extractUUIDFromLink: Invalid parameter type: link: "${link}"`,
		);
		if (link.length === 36) {
			return link;
		} else {
			return link.slice(0, 36);
		}
	}

	getFileFromUUID(_id: string): TFile {
		return this.vaultContentDict[_id];
	}

	getFileCacheFromUUID(_id: string): CachedMetadata {
		const f = this.vaultContentDict[_id];
		if (f === undefined) {
			return undefined;
		}

		return this.app.metadataCache.getFileCache(f);
	}

	getIndexLinkEntries(): IndexLinkEntry[] | null {
		const indexFile = this.app.vault.getAbstractFileByPath(INDEX_NOTE_PATH);
		if (!(indexFile instanceof TFile)) {
			new Notice(`Index note not found: ${INDEX_NOTE_PATH}`);
			return null;
		}

		const cache = this.app.metadataCache.getFileCache(indexFile);
		if (cache === null || cache === undefined) {
			new Notice(`Index note metadata is not ready: ${INDEX_NOTE_PATH}`);
			return null;
		}

		const entries = new Map<string, IndexLinkEntry>();
		for (const link of cache.links ?? []) {
			const alias = link.displayText?.trim();
			if (alias === undefined || alias === "") {
				continue;
			}

			const entry = { target: link.link, alias };
			entries.set(`${entry.target}\u0000${entry.alias}`, entry);
		}

		return Array.from(entries.values());
	}

	buildNotesGraph() {
		const graph = {};
		const candidates = [];

		for (const f of this.app.vault.getFiles()) {
			if (f.extension != "md") {
				continue;
			}

			if (f.path.split("/")[0] != "Notes") {
				continue;
			}

			const cache = this.app.metadataCache.getFileCache(f);
			if (cache === null || cache === undefined) {
				console.warn(`Note metadata is not ready: ${f} `);
				continue;
			}

			if (cache.headings.length < 1) {
				continue;
			}

			const headline = this.getResourceName(cache);
			if (Helper.isDate(headline)) {
				continue;
			}

			for (const heading of cache.headings) {
				if (heading.level != 2) {
					continue;
				}

				if (
					["refs", "Refs", "index", "Index"].contains(heading.heading)
				) {
					candidates.push([f, cache]);
					break;
				}
			}
		}

		for (const [f, cache] of candidates) {
			const uuid = cache.frontmatter.uuid;
			if (uuid === undefined || uuid === null) {
				console.warn(`uuid undefined for: ${f.path} `);
				continue;
			}

			let inPos = undefined;
			let outPos = undefined;
			let i = 0;
			for (const heading of cache.headings) {
				if (cache.links === undefined || cache.links.length === 0) {
					continue;
				}

				if (heading.heading === "refs" || heading.heading === "Refs") {
					if (cache.headings.length === i + 1) {
						// dernier heading du document, donc fin du doc = fin du scope
						inPos = {
							start:
								heading.position.start.offset +
								heading.heading.length,
							end: f.stat.size,
						};
					} else if (cache.headings[i + 1].level === 2) {
						// heading suivant = zone, donc fin du scope
						inPos = {
							start:
								heading.position.start.offset +
								heading.heading.length,
							end:
								cache.headings[i + 1].position.start.offset - 1,
						};
					} else {
						// on assume fin du scope au heading suivant, car pas de support pour topic dans zone refs, index
						inPos = {
							start:
								heading.position.start.offset +
								heading.heading.length,
							end:
								cache.headings[i + 1].position.start.offset - 1,
						};
					}
				} else if (
					heading.heading === "index" ||
					heading.heading === "Index"
				) {
					// vilain copié collé
					if (cache.headings.length === i + 1) {
						// dernier heading du document, donc fin du doc = fin du scope
						outPos = {
							start:
								heading.position.start.offset +
								heading.heading.length,
							end: f.stat.size,
						};
					} else if (cache.headings[i + 1].level === 2) {
						// heading suivant = zone, donc fin du scope
						outPos = {
							start:
								heading.position.start.offset +
								heading.heading.length,
							end:
								cache.headings[i + 1].position.start.offset - 1,
						};
					} else {
						// on assume fin du scope au heading suivant, car pas de support pour topic dans zone refs, index
						outPos = {
							start:
								heading.position.start.offset +
								heading.heading.length,
							end:
								cache.headings[i + 1].position.start.offset - 1,
						};
					}
				}

				i++;
			}

			if (inPos === undefined && outPos === undefined) {
				continue;
			}

			if (graph[uuid] === undefined) {
				graph[uuid] = {
					in: [],
					out: [],
				};
			}

			const processLinks = function(cache, f, graph, tPos, direction) {
				for (const link of cache.links) {
					// if (uuid === "29210764-5593-497e-8888-d6b925b9c199") {
					// 	console.log(
					// 		`\nlink.original: ${link.original}\noutPos.start: ${outPos.start}\noutPos.end: ${outPos.end}\nlink.position.start ${link.position.start.offset}\nlink.position.end: ${link.position.end.offset}\n\n`,
					// 	);
					// }
					Assert.True(cache !== undefined, "cache is undefined");
					Assert.True(f !== undefined, "f is undefined");
					Assert.True(graph !== undefined, "graph is undefined");
					Assert.True(tPos !== undefined, "tPos is undefined");
					Assert.True(direction !== undefined, "direction is undefined");

					if (
						link.position.start.offset > tPos.start &&
						link.position.end.offset <= tPos.end
					) {
						const linktext = parseLinktext(link.link);
						const file =
							this.app.metadataCache.getFirstLinkpathDest(
								linktext.path,
								f.path,
							);
						// les fichiers non markdown sont ignorés
						if (
							!(file instanceof TFile) ||
							file.extension !== "md"
						) {
							continue;
						}
						// Verbatims/ et Actions/ sont ignorés
						if (file.path.split("/")[0] != "Notes") {
							continue;
						}

						if (file.basename === uuid) {
							continue;
						}

						if (!graph[uuid][direction].contains(file.basename)) {
							graph[uuid][direction].push(file.basename);
						}
					}
				}

				processLinks(cache, f, graph, outPos, "out");
				processLinks(cache, f, graph, inPos, "in");

				// if (outPos !== undefined) {
				// 	for (const link of cache.links) {
				// 		// if (uuid === "29210764-5593-497e-8888-d6b925b9c199") {
				// 		// 	console.log(
				// 		// 		`\nlink.original: ${link.original}\noutPos.start: ${outPos.start}\noutPos.end: ${outPos.end}\nlink.position.start ${link.position.start.offset}\nlink.position.end: ${link.position.end.offset}\n\n`,
				// 		// 	);
				// 		// }

				// 		if (
				// 			link.position.start.offset > outPos.start &&
				// 			link.position.end.offset <= outPos.end
				// 		) {
				// 			const linktext = parseLinktext(link.link);
				// 			const file =
				// 				this.app.metadataCache.getFirstLinkpathDest(
				// 					linktext.path,
				// 					f.path,
				// 				);
				// 			// les fichiers non markdown sont ignorés
				// 			if (
				// 				!(file instanceof TFile) ||
				// 				file.extension !== "md"
				// 			) {
				// 				continue;
				// 			}
				// 			// Verbatims/ et Actions/ sont ignorés
				// 			if (file.path.split("/")[0] != "Notes") {
				// 				continue;
				// 			}

				// 			if (file.basename === uuid) {
				// 				continue;
				// 			}

				// 			if (!graph[uuid]["out"].contains(file.basename)) {
				// 				graph[uuid]["out"].push(file.basename);
				// 			}
				// 		}
				// 	}
				// }

				// if (inPos !== undefined) {
				// 	for (const link of cache.links) {
				// 		// if (uuid === "29210764-5593-497e-8888-d6b925b9c199") {
				// 		// 	console.log(
				// 		// 		`\nlink.original: ${link.original}\ninPos.start: ${outPos.start}\ninPos.end: ${outPos.end}\nlink.position.start ${link.position.start.offset}\nlink.position.end: ${link.position.end.offset}\n\n`,
				// 		// 	);
				// 		// }
				// 		if (
				// 			link.position.start.offset > inPos.start &&
				// 			link.position.end.offset <= inPos.end
				// 		) {
				// 			const linktext = parseLinktext(link.link);
				// 			const file =
				// 				this.app.metadataCache.getFirstLinkpathDest(
				// 					linktext.path,
				// 					f.path,
				// 				);
				// 			// les fichiers non markdown sont ignorés
				// 			if (
				// 				!(file instanceof TFile) ||
				// 				file.extension !== "md"
				// 			) {
				// 				continue;
				// 			}
				// 			// Verbatims/ et Actions/ sont ignorés
				// 			if (file.path.split("/")[0] != "Notes") {
				// 				continue;
				// 			}

				// 			if (file.basename === uuid) {
				// 				continue;
				// 			}

				// 			if (!graph[uuid]["in"].contains(file.basename)) {
				// 				graph[uuid]["in"].push(file.basename);
				// 			}
				// 		}
				// 	}
				// }
			}

			// un 2e passage pour croiser les inLink -> outlink et outlink -> inlink?
			for (const id of Object.keys(graph)) {
				for (const node of graph[id]["in"]) {
					if (graph[node] === undefined) {
						graph[node] = {
							in: [],
							out: [],
						};
					}
				}

				for (const node of graph[id]["out"]) {
					if (graph[node] === undefined) {
						graph[node] = {
							in: [],
							out: [],
						};
					}
				}
			}

			return graph;
		}

		findClosestResource(file: TFile, next: boolean = false) {
			// @ts-ignore
			const uuid = file.basename;
			const parent = file.parent.name;
			const cache = this.getFileCacheFromUUID(uuid);
			if (cache === undefined) {
				console.warn(`Possible invalid frontmatter for: ${uuid}`);
				return;
			}

			if (parent !== Paths.Actions && parent !== Paths.Notes) {
				new Notice(`Unsuported type: ${parent}`);
				return;
			}

			let name = this.getResourceName(cache);
			if (name === undefined) {
				new Notice(`Expected format yyyy-mm-dd, got: "${name}"`);
				return;
			}

			let _closestUuid = undefined;

			if (Helper.isDate(name)) {
				const dtIn = new Date(name);
				let dtOut = undefined;

				if (next) {
					dtOut = new Date(dtIn.getTime() + 24 * 60 * 60 * 1000);
				} else {
					dtOut = new Date(dtIn.getTime() - 24 * 60 * 60 * 1000);
				}

				let fLog = undefined;
				let cacheLog = undefined;
				if (parent === Paths.Actions) {
					[fLog, cacheLog] = this.findPlanningEntryByDate(
						dtOut.toISOString().substring(0, 10),
					);
				} else {
					[fLog, cacheLog] = this.findLogEntryByDate(
						dtOut.toISOString().substring(0, 10),
					);
				}

				if (fLog === undefined || cacheLog === undefined) {
					console.warn(
						`There was a problem with date: ${name}, next day: ${dtOut.toISOString().substring(0, 10)}`,
					);
					return;
				}
				_closestUuid = fLog.basename;
			} else {
				if (parent === Paths.Actions) {
					new Notice(
						`Revision is not supported for missions and operations`,
					);
					return;
				}

				let revisions = undefined;
				if (next) {
					revisions = this.findRevisions(name, false);
				} else {
					revisions = this.findRevisions(name, true);
				}
				Assert.True(
					revisions !== undefined,
					`Unexpected error, no revision found for ${name}, this should not have happened`,
				);

				if (revisions.length === 1) {
					new Notice(`No previous revision found for: ${name}`);
					return;
				}

				let currentPos = 0;
				// locate current position
				for (const [fRev, cacheRev] of revisions) {
					if (uuid === fRev.basename) {
						break;
					}
					currentPos++;
				}

				if (currentPos === revisions.length - 1) {
					new Notice(`Already at last Revision`);
					return;
				}

				Assert.True(currentPos < revisions.length - 1, `Array OOB access`);

				const [fTarget, cacheTarget] = revisions[currentPos + 1];
				_closestUuid = fTarget.basename;
			}

			return _closestUuid;
		}

		findByName(name: string, path: string) {
			if (path !== undefined) {
				console.log("findByName is not implemented for Actions");
				return;
			}

			const revisions = this.findRevisions(name, true);
			if (revisions === undefined) {
				return;
			}

			Assert.True(
				revisions.length > 0,
				"revisions should contain at least 1 element at this point",
			);

			return revisions[0];
		}

		resolveIndexNode(entry: IndexLinkEntry): TFile | null {
			const linktext = parseLinktext(entry.target);
			const file = this.app.metadataCache.getFirstLinkpathDest(
				linktext.path,
				INDEX_NOTE_PATH,
			);
			if (!(file instanceof TFile) || file.extension !== "md") {
				new Notice(`Index node not found: ${entry.alias}`);
				return null;
			}
			return file;
		}

		findRevisions(name: string, reverse: boolean = true): Any {
			const candidates = [];

			for (const f of this.app.vault.getFiles()) {
				if (f.extension != "md") {
					continue;
				}

				if (f.path.split("/")[0] != "Notes") {
					continue;
				}

				const cache = this.app.metadataCache.getFileCache(f);
				if (cache === null || cache === undefined) {
					console.warn(`Note metadata is not ready: ${f} `);
					continue;
				}

				if (cache.headings.length < 1) {
					continue;
				}

				const headline = this.getResourceName(cache);
				if (Helper.isDate(headline)) {
					continue;
				}

				if (headline !== name) {
					continue;
				}

				candidates.push([f, cache]);
			}

			if (candidates.length === 0) {
				new Notice(`Could not find a "template planning"`);
				return;
			}

			candidates.sort((a, b) => {
				const [fA, cacheA] = a;
				const [fB, cacheB] = b;
				const dtARaw = cacheA?.frontmatter?.created_at;
				const dtBRaw = cacheB?.frontmatter?.created_at;

				if (dtARaw === undefined) {
					console.warn(`Invalid frontmatter for ${fA.basename}`);
					return -1;
				} else if (dtBRaw === undefined) {
					console.warn(`Invalid frontmatter for ${fB.basename}`);
					return 1;
				}

				const dtA = new Date(dtARaw);
				const dtB = new Date(dtBRaw);

				if (reverse) {
					return dtB.getTime() - dtA.getTime();
				} else {
					return dtA.getTime() - dtB.getTime();
				}
			});

			return candidates;
		}

		findAllLogs(
			year: string = undefined,
			month: string = undefined,
			reverse: boolean = false,
		): Any {
			const candidates = [];

			for (const f of this.app.vault.getFiles()) {
				if (f.extension != "md") {
					continue;
				}

				if (f.path.split("/")[0] != "Notes") {
					continue;
				}

				const cache = this.app.metadataCache.getFileCache(f);
				if (cache === null || cache === undefined) {
					console.warn(`Note metadata is not ready: ${f} `);
					continue;
				}

				if (cache.headings.length < 1) {
					continue;
				}

				const headline = this.getResourceName(cache);
				if (!Helper.isDate(headline)) {
					continue;
				}

				if (year !== undefined && headline.substring(0, 4) !== year) {
					continue;
				}

				if (month !== undefined && headline.substring(5, 7) !== month) {
					continue;
				}

				candidates.push([f.basename, headline, f, cache]);
			}

			if (candidates.length === 0) {
				return;
			}

			candidates.sort((a, b) => {
				const [uuidA, headlineA, fA, cacheA] = a;
				const [uuidB, headlineB, fB, cacheB] = b;

				let dtA = undefined;
				let dtB = undefined;

				try {
					dtA = new Date(headlineA);
				} catch {
					console.warn(`Invalid date ${fA.basename}`);
					return -1;
				}

				try {
					dtB = new Date(headlineB);
				} catch {
					console.warn(`Invalid date ${fB.basename}`);
					return -1;
				}

				if (reverse) {
					return dtB.getTime() - dtA.getTime();
				} else {
					return dtA.getTime() - dtB.getTime();
				}
			});

			return candidates;
		}

		findLastRevisionOf(name: string) {
			return this.findRevisions(name, true);
		}

		findResourceByDate(date: string, path: string) {
			for (const f of this.app.vault.getFiles()) {
				if (f.extension != "md") {
					continue;
				}

				if (f.path.split("/")[0] != path) {
					continue;
				}

				const cache = this.app.metadataCache.getFileCache(f);
				if (cache === null || cache === undefined) {
					console.warn(`Note metadata is not ready: ${f} `);
					continue;
				}

				if (cache.headings.length < 1) {
					continue;
				}

				const headline = this.getResourceName(cache);
				if (!Helper.isDate(headline)) {
					continue;
				}

				if (headline === date) {
					return [f, cache];
				}
			}

			return [undefined, undefined];
		}

		findLogEntryByDate(date: string) {
			return this.findResourceByDate(date, "Notes");
		}

		findPlanningEntryByDate(date: string) {
			return this.findResourceByDate(date, "Actions");
		}

		isExcludedIndexNode(entry: IndexLinkEntry): boolean {
			const linktext = parseLinktext(entry.target);
			const file = this.app.metadataCache.getFirstLinkpathDest(
				linktext.path,
				INDEX_NOTE_PATH,
			);
			if (file instanceof TFile) {
				return LINK_TOPIC_TO_NODE_EXCLUDED_UUIDS.has(file.basename);
			}

			const filename = linktext.path.split("/").pop() ?? "";
			const basename = filename.replace(/\.md$/i, "");
			return LINK_TOPIC_TO_NODE_EXCLUDED_UUIDS.has(basename);
		}

	async insertIndexTemplate(templateFile: TFile): Promise < void> {
			const view = this.app.workspace.getActiveViewOfType(MarkdownView);
			const actionFile = view?.file;
			if(
				view === null ||
			!(actionFile instanceof TFile) ||
			actionFile.extension !== "md" ||
			!actionFile.path.startsWith(`${Paths.Actions}/`)
		) {
			new Notice(
				"This command must be run from a Markdown action under Actions/",
			);
			return;
		}

		const templateAlias = templateFile.basename;

		const templateMarkdown = await this.app.vault.cachedRead(templateFile);
		const templateSections = getContentSections(templateMarkdown);
		if (templateSections.length === 0) {
			new Notice(
				`Template does not contain ## content or ## Content: ${templateAlias}`,
			);
			return;
		}
		if (templateSections.length > 1) {
			new Notice(
				`Template contains multiple content sections: ${templateAlias}`,
			);
			return;
		}
		const templateContent = getMarkdownSectionContent(
			templateMarkdown,
			templateSections[0],
		);

		const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (activeView !== view || activeView.file?.path !== actionFile.path) {
			new Notice("The active action changed before template insertion");
			return;
		}

		const editor = view.editor;
		const actionMarkdown = editor.getValue();
		const actionSections = getContentSections(actionMarkdown);
		if (actionSections.length === 0) {
			new Notice("The current action does not contain ## content");
			return;
		}
		if (actionSections.length > 1) {
			new Notice("The current action contains multiple content sections");
			return;
		}

		const headingLine = actionSections[0].headingLine;
		const newline = actionMarkdown.includes("\r\n") ? "\r\n" : "\n";
		const content = templateContent.replace(/\r?\n/g, newline);
		if (headingLine < editor.lastLine()) {
			editor.replaceRange(
				content.length > 0 ? `${newline}${content}${newline}` : newline,
				{ line: headingLine + 1, ch: 0 },
			);
		} else {
			editor.replaceRange(
				content.length > 0
					? `${newline}${newline}${content}`
					: `${newline}${newline}`,
				{ line: headingLine, ch: editor.getLine(headingLine).length },
			);
		}

		const cursor = { line: headingLine - 1, ch: 2 };
		editor.setCursor(cursor);
		editor.scrollIntoView({ from: cursor, to: cursor }, true);
		editor.focus();
	}

	getLogLinkDate(link: string, sourcePath: string): string | undefined {
		const parsed = parseWikiLink(link);
		if (parsed === null) {
			return undefined;
		}
		if (parsed.alias !== undefined && Helper.isDate(parsed.alias)) {
			return parsed.alias;
		}

		const linktext = parseLinktext(parsed.target);
		const file = this.app.metadataCache.getFirstLinkpathDest(
			linktext.path,
			sourcePath,
		);
		if (!(file instanceof TFile)) {
			return undefined;
		}

		const cache = this.app.metadataCache.getFileCache(file);
		const date =
			cache === null || cache === undefined
				? undefined
				: this.getFirstHeadingAlias(cache);
		return date !== undefined && Helper.isDate(date) ? date : undefined;
	}

	updateNodeLogs(
		nodeFile: TFile,
		markdown: string,
		newLink: string,
		newLinkDate: string,
	): string {
		const sections = getMarkdownSections(markdown, 2, "logs");
		if (sections.length > 1) {
			throw new ValidationError(
				"Multiple ## logs sections found; the node was not changed",
			);
		}

		let existingLinks: TaskWikiLink[] = [];
		if (sections.length === 1) {
			const lines = markdown
				.split(/\r?\n/)
				.slice(
					sections[0].contentStartLine,
					sections[0].contentEndLine,
				);
			const parsedList = parseTaskWikiLinkList(lines);
			if (parsedList === null) {
				throw new ValidationError(
					"Every item under ## logs must be exactly '- [ ] [[wikilink]]' or '- [x] [[wikilink]]'; the node was not changed",
				);
			}
			existingLinks = parsedList;
		}

		const linksByTarget = new Map<
			string,
			{ text: string; date: string; checked: boolean }
		>();
		for (const task of existingLinks) {
			const parsed = parseWikiLink(task.link);
			const date = this.getLogLinkDate(task.link, nodeFile.path);
			if (parsed === null || date === undefined) {
				throw new ValidationError(
					`Unable to determine the date of log link: ${task.link}`,
				);
			}
			linksByTarget.set(parsed.target, {
				text: task.link,
				date,
				checked: task.checked,
			});
		}

		const parsedNewLink = parseWikiLink(newLink);
		Assert.True(parsedNewLink !== null, `Invalid log link: ${newLink}`);
		const existingNewLink = linksByTarget.get(parsedNewLink.target);
		linksByTarget.set(parsedNewLink.target, {
			text: newLink,
			date: newLinkDate,
			checked: existingNewLink?.checked ?? false,
		});

		const renderedLinks = Array.from(linksByTarget.values())
			.sort(
				(left, right) =>
					right.date.localeCompare(left.date) ||
					left.text.localeCompare(right.text),
			)
			.map((entry) => `- [${entry.checked ? "x" : " "}] ${entry.text}`);

		if (sections.length === 0) {
			return appendLogsSection(markdown, renderedLinks);
		}
		return replaceMarkdownSectionContent(
			markdown,
			sections[0],
			renderedLinks,
		);
	}

	async linkTopicToNode(
		logFile: TFile,
		logDate: string,
		topic: string,
		node: IndexLinkEntry,
	): Promise<void> {
		const logMarkdown = await this.app.vault.read(logFile);
		if (this.getLogEntryDate(logFile, logMarkdown) !== logDate) {
			new Notice("The current log entry is no longer valid");
			return;
		}
		if (!this.getTopicsFromMarkdown(logMarkdown).includes(topic)) {
			new Notice(`Topic no longer exists in the log entry: ${topic}`);
			return;
		}
		if (!Helper.isUUID(logFile.basename)) {
			new Notice(`Log entry filename is not a UUID: ${logFile.basename}`);
			return;
		}
		if (topic.includes("|") || topic.includes("]")) {
			new Notice(`Topic cannot be used in a wikilink: ${topic}`);
			return;
		}

		const nodeFile = this.resolveIndexNode(node);
		if (nodeFile === null) {
			return;
		}
		if (LINK_TOPIC_TO_NODE_EXCLUDED_UUIDS.has(nodeFile.basename)) {
			return;
		}

		const newLink = `[[${logFile.basename}#${topic}|${logDate}]]`;
		await this.app.vault.process(nodeFile, (markdown) =>
			this.updateNodeLogs(nodeFile, markdown, newLink, logDate),
		);
		new Notice(`Linked topic "${topic}" to "${node.alias}"`);
	}

	async showLinkTopicToNodePicker(): Promise<void> {
		const logFile = this.app.workspace.getActiveFile();
		if (!(logFile instanceof TFile)) {
			new Notice("This command must be run from a log entry");
			return;
		}

		const logMarkdown = await this.app.vault.cachedRead(logFile);
		const logDate = this.getLogEntryDate(logFile, logMarkdown);
		if (logDate === undefined) {
			new Notice(
				"A log entry must be a dated Markdown note under Notes/",
			);
			return;
		}

		const topics = this.getTopicsFromMarkdown(logMarkdown);
		if (topics.length === 0) {
			new Notice("No topics found in the current log entry");
			return;
		}

		new TopicSuggestModal(this.app, topics, (topic) => {
			const indexEntries = this.getIndexLinkEntries();
			if (indexEntries === null) {
				return;
			}
			const nodes = indexEntries.filter(
				(entry) => !this.isExcludedIndexNode(entry),
			);
			if (nodes.length === 0) {
				new Notice("No nodes found in the index");
				return;
			}

			new IndexLinkSuggestModal(
				this.app,
				nodes,
				INDEX_NOTE_PATH,
				(node) => {
					this.linkTopicToNode(logFile, logDate, topic, node).catch(
						(error) => {
							console.error(
								"Unable to link topic to node",
								error,
							);
							new Notice(
								error instanceof Error
									? error.message
									: "Unable to link topic to node",
							);
						},
					);
				},
			).open();
		}).open();
	}

	async generateTopicIndex(startDate: string, topic: string): Promise<TFile> {
		Assert.True(
			Helper.isDate(startDate),
			`Expected date format yyyy-mm-dd, got: ${startDate}`,
		);

		const normalizedTopic = topic.trim();
		Assert.True(normalizedTopic.length > 0, "Topic cannot be empty");

		const matchingNotes = this.getDatedNotes(
			(date) => date >= startDate,
		).filter(({ cache }) =>
			cache.headings?.some(
				(heading) =>
					heading.level === 3 &&
					heading.heading.trim() === normalizedTopic,
			),
		);

		matchingNotes.sort(
			(left, right) =>
				right.date.localeCompare(left.date) ||
				left.file.basename.localeCompare(right.file.basename),
		);

		const content = matchingNotes
			.map(
				({ file, date }) =>
					`[[${file.basename}#${normalizedTopic}|${date}]]`,
			)
			.join("\n");
		const output = content.length === 0 ? "" : `${content}\n`;
		const outputPath = `${uuidv4()}.md`;
		return this.app.vault.create(outputPath, output);
	}

	getDatedNotes(predicate: (date: string) => boolean): DatedNote[] {
		const datedNotes: DatedNote[] = [];
		const notes = this.app.vault
			.getMarkdownFiles()
			.filter((file) => file.path.startsWith(`${Paths.Notes}/`));

		for (const file of notes) {
			const cache = this.app.metadataCache.getFileCache(file);
			if (cache === null || cache === undefined) {
				console.warn(`Metadata is not ready for: ${file.path}`);
				continue;
			}

			const date = this.getFirstHeadingAlias(cache);
			if (
				date === undefined ||
				!Helper.isDate(date) ||
				!predicate(date)
			) {
				continue;
			}

			datedNotes.push({ file, date, cache });
		}
		return datedNotes;
	}

	getGepetoTopics(): GepetoTopic[] {
		const topics = new Map<string, GepetoLogEntry[]>();

		for (const file of this.app.vault.getMarkdownFiles()) {
			if (!file.path.startsWith(`${Paths.Notes}/`)) {
				continue;
			}

			const cache = this.app.metadataCache.getFileCache(file);
			if (cache === null || cache === undefined) {
				console.warn(`Metadata is not ready for: ${file.path}`);
				continue;
			}

			const headings = cache.headings ?? [];
			if (
				headings.length === 0 ||
				headings[0].level !== 1 ||
				!Helper.isDate(headings[0].heading)
			) {
				continue;
			}

			const headline = headings[0].heading;
			for (const heading of headings) {
				if (heading.level !== 3) {
					continue;
				}

				const logs = topics.get(heading.heading) ?? [];
				logs.push({ headline, file });
				topics.set(heading.heading, logs);
			}
		}

		return Array.from(topics, ([topic, logs]) => ({
			topic,
			logs: logs.sort((left, right) => {
				const leftDate = new Date(left.headline);
				const rightDate = new Date(right.headline);
				return rightDate.getTime() - leftDate.getTime();
			}),
		})).sort((left, right) => {
			if (left.topic < right.topic) {
				return -1;
			}
			return left.topic > right.topic ? 1 : 0;
		});
	}

	async generateTopicListing(startDate: string): Promise<TFile> {
		const topics = this.getLogTopics(startDate);

		const content = topics.map((topic) => `- ${topic}`).join("\n");
		const output = content.length === 0 ? "" : `${content}\n`;
		const outputPath = `${uuidv4()}.md`;
		return this.app.vault.create(outputPath, output);
	}

	getLogTopics(startDate: string): string[] {
		Assert.True(
			Helper.isDate(startDate),
			`Expected date format yyyy-mm-dd, got: ${startDate}`,
		);

		const topics = new Set<string>();
		for (const { cache } of this.getDatedNotes(
			(date) => date >= startDate,
		)) {
			for (const heading of cache.headings ?? []) {
				const topic = heading.heading.trim();
				if (heading.level === 3 && topic.length > 0) {
					topics.add(topic);
				}
			}
		}

		return Array.from(topics).sort((left, right) =>
			left.localeCompare(right),
		);
	}

	getTodayDate(): string {
		const today = new Date();
		const year = today.getFullYear();
		const month = String(today.getMonth() + 1).padStart(2, "0");
		const day = String(today.getDate()).padStart(2, "0");
		return `${year}-${month}-${day}`;
	}

	getLogEntryDate(file: TFile, markdown: string): string | undefined {
		if (
			file.extension !== "md" ||
			!file.path.startsWith(`${Paths.Notes}/`)
		) {
			return undefined;
		}

		const title = getMarkdownHeadings(markdown).find(
			(heading) => heading.level === 1,
		)?.heading;
		return title !== undefined && Helper.isDate(title) ? title : undefined;
	}

	isLogEntry(file: TFile, markdown: string): boolean {
		return this.getLogEntryDate(file, markdown) !== undefined;
	}

	getTopicsFromMarkdown(markdown: string): string[] {
		const topics = new Set<string>();
		for (const heading of getMarkdownHeadings(markdown)) {
			if (heading.level === 3 && heading.heading.length > 0) {
				topics.add(heading.heading);
			}
		}
		return Array.from(topics);
	}

	async createNoteFile(name?: string): Promise<TFile> {
		const createdAt = new Date().toISOString();
		const uuid = uuidv4();
		const heading = name ?? "";
		const path = `${Paths.Notes}/${uuid}.md`;
		const data = `---\nuuid: "${uuid}"\ncreated_at: "${createdAt}"\n---\n# ${heading}\n## Content\n`;
		return this.app.vault.create(path, data);
	}

	async createLogsFile(name?: string): Promise<TFile> {
		const createdAt = new Date().toISOString();
		const uuid = uuidv4();
		const heading = name ?? "";
		const path = `${Paths.Notes}/${uuid}.md`;
		const data = `---\nuuid: "${uuid}"\ncreated_at: "${createdAt}"\n---\n# ${heading}\n## Content\n### healmon\n- CP \n- LNB\n- FNMT\n- LAT \n- BT \n- ETFA \n- WUT \n`;
		return this.app.vault.create(path, data);
	}

	async openFileInExistingOrNewLeaf(file: TFile): Promise<void> {
		const existingLeaf = this.app.workspace
			.getLeavesOfType("markdown")
			.find((leaf) => {
				const view = leaf.view as MarkdownView;
				return view.file?.path === file.path;
			});
		const leaf = existingLeaf ?? this.app.workspace.getLeaf("tab");

		await leaf.openFile(file, { active: true });
		this.app.workspace.setActiveLeaf(leaf, { focus: true });
	}

	async openLogAtTopic(file: TFile, topic: string): Promise<void> {
		await this.openFileInExistingOrNewLeaf(file);
		const fileLink = this.app.metadataCache.fileToLinktext(
			file,
			file.path,
			true,
		);
		await this.app.workspace.openLinkText(
			`${fileLink}#${topic}`,
			file.path,
			false,
		);
	}

	async placeCursorAtTopic(
		file: TFile,
		topic: string,
		markdown: string,
	): Promise<void> {
		const heading = getMarkdownHeadings(markdown)
			.reverse()
			.find(
				(candidate) =>
					candidate.level === 3 && candidate.heading === topic,
			);
		if (heading === undefined) {
			return;
		}

		for (let attempt = 0; attempt < 5; attempt += 1) {
			const view = this.app.workspace.getActiveViewOfType(MarkdownView);
			if (view?.file?.path === file.path) {
				const position = {
					line: heading.line,
					ch: view.editor.getLine(heading.line).length,
				};
				view.editor.setCursor(position);
				view.editor.scrollIntoView(
					{ from: position, to: position },
					true,
				);
				view.editor.focus();
				return;
			}

			await new Promise<void>((resolve) => {
				window.setTimeout(resolve, 25);
			});
		}
	}

	async openOrCreateLogTopic(
		file: TFile,
		logDate: string,
		topic: string,
	): Promise<void> {
		const normalizedTopic = normalizeHeadingText(topic);
		if (normalizedTopic.length === 0) {
			new Notice("Topic cannot be empty");
			return;
		}

		const markdown = await this.app.vault.read(file);
		if (this.getLogEntryDate(file, markdown) !== logDate) {
			new Notice("Today's log entry is no longer valid");
			return;
		}

		let created = false;
		let currentMarkdown = markdown;
		if (!this.getTopicsFromMarkdown(markdown).includes(normalizedTopic)) {
			currentMarkdown = await this.app.vault.process(file, (content) => {
				if (this.getLogEntryDate(file, content) !== logDate) {
					throw new ValidationError(
						"Today's log entry is no longer valid",
					);
				}

				if (
					this.getTopicsFromMarkdown(content).includes(
						normalizedTopic,
					)
				) {
					return content;
				}

				created = true;
				return appendTopicHeading(content, normalizedTopic);
			});
		}

		await this.openLogAtTopic(file, normalizedTopic);
		if (created) {
			await this.placeCursorAtTopic(
				file,
				normalizedTopic,
				currentMarkdown,
			);
		}
	}

	async showLogTopicPicker(): Promise<void> {
		const today = this.getTodayDate();
		const logEntries = this.getDatedNotes((date) => date === today);
		if (logEntries.length > 1) {
			new Notice(`Multiple log entries found for today: ${today}`);
			return;
		}

		const file =
			logEntries.length === 1
				? logEntries[0].file
				: await this.createLogsFile(today);
		await this.openFileInExistingOrNewLeaf(file);

		const markdown = await this.app.vault.cachedRead(file);
		if (this.getLogEntryDate(file, markdown) !== today) {
			new Notice(`Today's log entry is not ready: ${today}`);
			return;
		}

		const topics = this.getTopicsFromMarkdown(markdown);
		new TopicSuggestModal(
			this.app,
			topics,
			(topic) => {
				this.openOrCreateLogTopic(file, today, topic).catch((error) => {
					console.error("Unable to open or create log topic", error);
					new Notice(
						error instanceof Error
							? error.message
							: "Unable to open or create log topic",
					);
				});
			},
			true,
		).open();
	}

	isHeadingAliasFile(file: TFile): boolean {
		return (
			file.extension === "md" &&
			(file.path.startsWith("Notes/") ||
				file.path.startsWith("Verbatim/"))
		);
	}

	getFirstHeadingAlias(cache: CachedMetadata): string | undefined {
		const heading = cache.headings?.find((item) => item.level === 1);
		const alias = heading?.heading.trim();
		return alias === "" ? undefined : alias;
	}

	getCreatedAt(file: TFile): number {
		const cache = this.app.metadataCache.getFileCache(file);
		const createdAt = cache?.frontmatter?.created_at;
		let timestamp = Number.NaN;

		if (createdAt instanceof Date) {
			timestamp = createdAt.getTime();
		} else if (typeof createdAt === "number") {
			timestamp = createdAt;
		} else if (typeof createdAt === "string") {
			timestamp = Date.parse(createdAt);
		}

		return Number.isFinite(timestamp) ? timestamp : file.stat.ctime;
	}

	sortSameNameAliasesByCreatedAt(
		suggestions: NativeLinkSuggestion[],
	): NativeLinkSuggestion[] {
		const groups = new Map<
			string,
			Array<{
				position: number;
				suggestion: NativeLinkSuggestion;
				createdAt: number;
			}>
		>();

		suggestions.forEach((suggestion, position) => {
			const alias = suggestion.alias?.trim();
			if (
				suggestion.type !== "alias" ||
				alias === undefined ||
				alias === "" ||
				!(suggestion.file instanceof TFile)
			) {
				return;
			}

			const key = `${alias.toLocaleLowerCase()}\u0000${suggestion.downranked === true}`;
			const group = groups.get(key) ?? [];
			group.push({
				position,
				suggestion,
				createdAt: this.getCreatedAt(suggestion.file),
			});
			groups.set(key, group);
		});

		const sortedSuggestions = [...suggestions];
		for (const group of groups.values()) {
			if (group.length < 2) {
				continue;
			}

			const sortedGroup = [...group].sort(
				(left, right) => right.createdAt - left.createdAt,
			);
			group.forEach((entry, index) => {
				sortedSuggestions[entry.position] =
					sortedGroup[index].suggestion;
			});
		}

		return sortedSuggestions;
	}

	patchNativeLinkSuggestionSort(): void {
		if (this.restoreNativeLinkSuggestionSort !== undefined) {
			return;
		}

		const editorSuggest = (this.app.workspace as any).editorSuggest;
		const suggests = editorSuggest?.suggests as
			NativeLinkSuggest[] | undefined;
		const nativeLinkSuggest = suggests?.find((suggest) => {
			if (
				typeof suggest?.suggestManager?.getFileSuggestions ===
				"function"
			) {
				return true;
			}

			const onTrigger = suggest?.onTrigger;
			return (
				typeof onTrigger === "function" &&
				Function.prototype.toString
					.call(onTrigger)
					.includes('lastIndexOf("[[")')
			);
		});
		if (nativeLinkSuggest === undefined) {
			console.warn("Unable to find the native link suggestion provider");
			return;
		}

		const originalGetSuggestions = nativeLinkSuggest.getSuggestions;
		const plugin = this;
		const patchedGetSuggestions = function(...args: any[]) {
			const result = originalGetSuggestions.apply(this, args);
			const sort = (suggestions: NativeLinkSuggestion[] | null) =>
				Array.isArray(suggestions)
					? plugin.sortSameNameAliasesByCreatedAt(suggestions)
					: suggestions;

			return result !== null && typeof result?.then === "function"
				? result.then(sort)
				: sort(result);
		};

		nativeLinkSuggest.getSuggestions = patchedGetSuggestions;
		this.restoreNativeLinkSuggestionSort = () => {
			if (nativeLinkSuggest.getSuggestions === patchedGetSuggestions) {
				nativeLinkSuggest.getSuggestions = originalGetSuggestions;
			}
			this.restoreNativeLinkSuggestionSort = undefined;
		};
	}

	getNextHeadingAliases(
		existingAliases: string[],
		previousManagedAlias: string | undefined,
		desiredAlias: string | undefined,
	): { aliases: string[]; managedAlias: string | undefined } {
		const aliases =
			previousManagedAlias !== undefined
				? existingAliases.filter(
					(alias) => alias !== previousManagedAlias,
				)
				: [...existingAliases];
		const desiredAliasIsManual =
			desiredAlias !== undefined && aliases.includes(desiredAlias);

		if (desiredAlias !== undefined && !desiredAliasIsManual) {
			aliases.push(desiredAlias);
		}

		return {
			aliases,
			managedAlias:
				desiredAlias !== undefined && !desiredAliasIsManual
					? desiredAlias
					: undefined,
		};
	}

	aliasesAreEqual(left: string[], right: string[]): boolean {
		return (
			left.length === right.length &&
			left.every((alias, index) => alias === right[index])
		);
	}

	setManagedHeadingAlias(path: string, alias: string | undefined): void {
		const current = this.settings.managedHeadingAliases[path];
		if (current === alias) {
			return;
		}

		if (alias === undefined) {
			delete this.settings.managedHeadingAliases[path];
		} else {
			this.settings.managedHeadingAliases[path] = alias;
		}
		this.scheduleAliasSettingsSave();
	}

	scheduleAliasSettingsSave(): void {
		if (this.aliasSettingsSaveTimer !== undefined) {
			window.clearTimeout(this.aliasSettingsSaveTimer);
		}
		this.aliasSettingsSaveTimer = window.setTimeout(() => {
			this.aliasSettingsSaveTimer = undefined;
			this.saveSettings().catch((error) => {
				console.error("Unable to save managed heading aliases", error);
			});
		}, 500);
	}

	async reconcileHeadingAlias(file: TFile): Promise<void> {
		const previousManagedAlias =
			this.settings.managedHeadingAliases[file.path];
		if (file.extension !== "md") {
			this.setManagedHeadingAlias(file.path, undefined);
			return;
		}

		const cache = this.app.metadataCache.getFileCache(file);
		if (cache === null || cache === undefined) {
			return;
		}

		const desiredAlias = this.isHeadingAliasFile(file)
			? this.getFirstHeadingAlias(cache)
			: undefined;
		const existingAliases =
			parseFrontMatterAliases(cache.frontmatter) ?? [];
		const next = this.getNextHeadingAliases(
			existingAliases,
			previousManagedAlias,
			desiredAlias,
		);
		let nextManagedAlias = next.managedAlias;

		if (!this.aliasesAreEqual(existingAliases, next.aliases)) {
			await this.app.fileManager.processFrontMatter(
				file,
				(frontmatter) => {
					const currentAliases =
						parseFrontMatterAliases(frontmatter) ?? [];
					const currentNext = this.getNextHeadingAliases(
						currentAliases,
						previousManagedAlias,
						desiredAlias,
					);
					nextManagedAlias = currentNext.managedAlias;

					if (currentNext.aliases.length === 0) {
						delete frontmatter.aliases;
					} else {
						frontmatter.aliases = currentNext.aliases;
					}
				},
			);
		}

		this.setManagedHeadingAlias(file.path, nextManagedAlias);
	}

	queueHeadingAliasSync(file: TFile, delay = 300): void {
		const path = file.path;
		const existingTimer = this.headingAliasTimers.get(path);
		if (existingTimer !== undefined) {
			window.clearTimeout(existingTimer);
		}

		const timer = window.setTimeout(() => {
			this.headingAliasTimers.delete(path);
			const previousSync =
				this.headingAliasSyncs.get(path) ?? Promise.resolve();
			const currentSync = previousSync
				.catch(() => undefined)
				.then(() => this.reconcileHeadingAlias(file));
			this.headingAliasSyncs.set(path, currentSync);
			currentSync
				.catch((error) => {
					console.error(
						`Unable to synchronize heading alias for: ${file.path}`,
						error,
					);
				})
				.finally(() => {
					if (this.headingAliasSyncs.get(path) === currentSync) {
						this.headingAliasSyncs.delete(path);
					}
				});
		}, delay);
		this.headingAliasTimers.set(path, timer);
	}

	async reconcileAllHeadingAliases(): Promise<void> {
		const files = this.app.vault.getMarkdownFiles();
		const filesByPath = new Map(files.map((file) => [file.path, file]));
		const filesByName = new Map<string, TFile[]>();
		for (const file of files) {
			const matches = filesByName.get(file.name) ?? [];
			matches.push(file);
			filesByName.set(file.name, matches);
		}

		for (const path of Object.keys(this.settings.managedHeadingAliases)) {
			if (filesByPath.has(path)) {
				continue;
			}

			const name = path.split("/").last();
			const matches =
				name === undefined ? [] : (filesByName.get(name) ?? []);
			if (
				matches.length === 1 &&
				this.settings.managedHeadingAliases[matches[0].path] ===
				undefined
			) {
				this.settings.managedHeadingAliases[matches[0].path] =
					this.settings.managedHeadingAliases[path];
			}
			this.setManagedHeadingAlias(path, undefined);
		}

		for (const file of files) {
			if (
				this.isHeadingAliasFile(file) ||
				this.settings.managedHeadingAliases[file.path] !== undefined
			) {
				await this.reconcileHeadingAlias(file);
			}
		}
	}

	openPdfExternally(file: TFile, subpath: string): void {
		if (!Helper.isUUID(file.parent.name)) {
			new Notice(`Invalid asset location: ${file.path}`);
			return;
		}

		if (
			file.parent.parent === undefined ||
			file.parent.parent.name !== "Assets"
		) {
			new Notice(`Invalid asset location: ${file.path}`);
			return;
		}

		const pageMatch = /^#page=([1-9]\d*)(?:&|$)/i.exec(subpath);
		const adapter = this.app.vault.adapter;
		// @ts-ignore
		const path = `${adapter.basePath}/${file.parent.path}`;

		const { spawn } = require("child_process");
		const args = [
			"--user",
			`--working-directory=${path}`,
			"--",
			"/usr/bin/zathura",
			`--page=${pageMatch?.[1] ?? "1"}`,
			file.name,
		];

		const child = spawn("systemd-run", args, {
			stdio: "ignore",
		});
		let errorReported = false;
		const reportError = () => {
			if (!errorReported) {
				errorReported = true;
				new Notice(`Unable to open PDF: ${file.name}`);
			}
		};
		child.on("error", reportError);
		child.on("close", (code) => {
			if (code !== 0) {
				reportError();
			}
		});
	}

	async onload() {
		console.log("gonext - onload()");
		await this.loadSettings();
		// @ts-ignore
		// @ts-ignore
		// this.dv = this.app.plugins.plugins.dataview.api;
		// @ts-ignore
		this.files = {};
		this.api = {};

		// @ts-ignore
		window.gonext = {
			// @ts-ignore
			state: window.gonext?.state ?? {},
			// @ts-ignore
			app: this.app,
		};
		addIcon(
			"GoNextIcon",
			`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><path fill="currentColor" d="M20 12V2h2v10zm4 0V2h2v10zm4 0V2h2v10zm-12 8a3.912 3.912 0 0 1-4-4a3.912 3.912 0 0 1 4-4v-2a6 6 0 1 0 6 6h-2a3.912 3.912 0 0 1-4 4"></path><path fill="currentColor" d="M28.893 18.454L26.098 16l-1.318 1.504l2.792 2.452l-2.36 4.088l-3.427-1.16a9.032 9.032 0 0 1-2.714 1.565L18.36 28h-4.72l-.71-3.55a9.095 9.095 0 0 1-2.695-1.572l-3.447 1.166l-2.36-4.088l2.725-2.395a8.926 8.926 0 0 1-.007-3.128l-2.718-2.39l2.36-4.087l3.427 1.16A9.03 9.03 0 0 1 12.93 7.55L13.64 4H16V2h-2.36a2 2 0 0 0-1.961 1.608l-.504 2.519a10.967 10.967 0 0 0-1.327.753l-2.42-.819a1.998 1.998 0 0 0-2.372.895l-2.36 4.088a2 2 0 0 0 .411 2.502l1.931 1.697C5.021 15.495 5 15.745 5 16c0 .258.01.513.028.766l-1.92 1.688a2 2 0 0 0-.413 2.502l2.36 4.088a1.998 1.998 0 0 0 2.374.895l2.434-.824a10.974 10.974 0 0 0 1.312.759l.503 2.518A2 2 0 0 0 13.64 30h4.72a2 2 0 0 0 1.961-1.608l.504-2.519a10.967 10.967 0 0 0 1.327-.753l2.419.818a1.998 1.998 0 0 0 2.373-.894l2.36-4.088a2 2 0 0 0-.411-2.502"></path></svg>`,
		);

		this.addCommand({
			id: "list-projects",
			name: "List Projects",
			callback: () => {
				const projects = [];
				for (const f of this.app.vault.getFiles()) {
					if (f.extension != "md") {
						continue;
					}

					if (f.path.split("/")[0] != "Actions") {
						continue;
					}

					const cache = this.app.metadataCache.getFileCache(f);
					if (cache === null || cache === undefined) {
						console.warn(`Note metadata is not ready: ${f}`);
						continue;
					}

					if (cache.headings.length < 1) {
						continue;
					}

					const headline = this.getResourceName(cache);
					if (Helper.isDate(headline)) {
						continue;
					}

					const uuid = cache.frontmatter.uuid;
					if (uuid === undefined || uuid === null) {
						console.warn(`uuid undefined for: ${f.path}`);
						continue;
					}

					projects.push(`[[${uuid}|${headline}]]`);
				}
				this.app.vault.create(`${uuidv4()}.md`, projects.join("\n"));
			},
		});

		this.addCommand({
			id: "find-omega",
			name: "Find Omega",
			callback: async () => {
				const index = this.findByName("index");
				if (index === undefined) {
					new Notice(`Index was not found`);
				}
				const [fIndex, cacheIndex] = index;
				const uuidIndex = fIndex.basename;
				const graph = this.buildNotesGraph();
				const visited = [];
				const q = [uuidIndex];

				while (q.length > 0) {
					const nodeId = q.pop();

					if (visited.contains(nodeId)) {
						continue;
					}

					for (const node of graph[nodeId].out) {
						q.push(node);
					}

					for (const node of graph[nodeId].in) {
						q.push(node);
					}

					visited.push(nodeId);
				}

				const notes = [];
				const omegas = [];
				for (const f of this.app.vault.getFiles()) {
					if (f.extension != "md") {
						continue;
					}

					if (f.parent.name != "Notes") {
						continue;
					}

					notes.push(f);
					const uuid = f.basename;
					const cache = this.getFileCacheFromUUID(uuid);
					if (cache === undefined) {
						console.warn(`Cache not available for ${uuid}`);
						continue;
					}

					const name = this.getResourceName(cache);
					// ignoring logs at this point
					if (Helper.isDate(name)) {
						continue;
					}

					if (!visited.contains(f.basename)) {
						if (!omegas.contains(f.basename)) {
							omegas.push(f.basename);
						}
					}
				}

				const result = [];
				for (const uuid of omegas) {
					result.push(`[[${uuid}]]`);
				}

				const reportUuid = uuidv4();
				await this.app.vault.create(
					`${reportUuid}.md`,
					result.join("\n"),
				);
				this.openViewInNewTabIfNotOpened(`${reportUuid}.md`);

				console.log(graph["ffd5cfe7-c6e9-4192-9c92-c832472c5141"]);
				console.log(graph["039989bf-635a-455e-9266-bd4accf4f4e8"]);

				// console.log(Object.keys(graph).length);
			},
		});

		this.addCommand({
			id: "search-index-links",
			name: "Search Index Links",
			callback: () => {
				const entries = this.getIndexLinkEntries();
				if (entries === null) {
					return;
				}

				new IndexLinkSuggestModal(
					this.app,
					entries,
					INDEX_NOTE_PATH,
				).open();
			},
		});

		this.addCommand({
			id: "sol-lun-cal",
			name: "Solar Lunar Calendar",
			callback: () => {
				const leaf = this.app.workspace.getLeaf();
				const file = this.getFileFromLeaf(leaf);
				if (file === undefined) {
					console.warn(
						`No file is opened in current leaf (supposed empty tab)`,
					);
					return;
				}

				if (
					file.extension !== "md" ||
					!file.path.startsWith(`${Paths.Actions}/`)
				) {
					new Notice(
						"This command must be run from a Markdown file under Actions/",
					);
					return;
				}

				const view = leaf.view;
				const editor = view.editor;
				const markdown = editor.getValue();
				const dateHeading = getMarkdownHeadings(markdown).find(
					(heading) => heading.level === 1,
				);
				if (dateHeading === undefined) {
					new Notice(
						"Missing level 1 heading; expected format yyyy-mm-dd",
					);
					return;
				}
				if (!Helper.isDate(dateHeading.heading)) {
					new Notice(
						`Expected format yyyy-mm-dd, got: ${dateHeading.heading}`,
					);
					return;
				}

				const contentSections = getMarkdownSections(
					markdown,
					2,
					"content",
				);
				if (contentSections.length === 0) {
					new Notice(
						"The current action does not contain ## content",
					);
					return;
				}
				if (contentSections.length > 1) {
					new Notice(
						"The current action contains multiple content sections",
					);
					return;
				}

				const utcOffsetHours = 2;
				const result = astronomyDay(
					49.17, // latitude
					6.72, // longitude
					new Date(`${dateHeading.heading}T12:00:00Z`),
					utcOffsetHours, // UTC+2
				);

				const formatTime = (date: Date | null): string => {
					if (date === null) {
						return "----";
					}

					const localDate = new Date(
						date.getTime() + utcOffsetHours * 60 * 60 * 1000,
					);
					return `${String(localDate.getUTCHours()).padStart(2, "0")}${String(
						localDate.getUTCMinutes(),
					).padStart(2, "0")}`;
				};

				const brahmaMuhurtaStart =
					result.sun.rise === null
						? null
						: new Date(result.sun.rise.getTime() - 96 * 60 * 1000);
				const brahmaMuhurtaEnd =
					result.sun.rise === null
						? null
						: new Date(result.sun.rise.getTime() - 48 * 60 * 1000);
				const brahmaMuhurtaLine = [brahmaMuhurtaStart, brahmaMuhurtaEnd]
					.map(formatTime)
					.join(" | ");
				const sunLine = [
					result.sun.firstLight,
					result.sun.rise,
					result.sun.set,
					result.sun.lastLight,
				]
					.map(formatTime)
					.join(" | ");
				const moonLine = `${[
					result.moon.phase.toFixed(1),
					formatTime(result.moon.rise),
					formatTime(result.moon.zenith),
					formatTime(result.moon.set),
				].join(" | ")}\n\n---`;

				const headingLine = contentSections[0].headingLine;
				const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
				const calendar = `${brahmaMuhurtaLine}${newline}${sunLine}${newline}${moonLine}`;
				if (headingLine < editor.lastLine()) {
					const nextLineIsBlank =
						editor.getLine(headingLine + 1).trim() === "";
					editor.replaceRange(
						`${newline}${calendar}${newline}${nextLineIsBlank ? "" : newline
						}`,
						{ line: headingLine + 1, ch: 0 },
					);
				} else {
					editor.replaceRange(
						`${newline}${newline}${calendar}${newline}`,
						{
							line: headingLine,
							ch: editor.getLine(headingLine).length,
						},
					);
				}
			},
		});

		this.addCommand({
			id: "generate-mysticism-topic-index",
			name: "Generate Topic Index",
			callback: () => {
				const topics = this.getLogTopics("2026-01-01");
				if (topics.length === 0) {
					new Notice("No topics found since 2026-01-01");
					return;
				}

				new TopicSuggestModal(this.app, topics, async (topic) => {
					try {
						const file = await this.generateTopicIndex(
							"2026-01-01",
							topic,
						);
						this.openViewInNewTabIfNotOpened(file.path);
						new Notice(`Generated topic index: ${file.path}`);
					} catch (error) {
						console.error("Unable to generate topic index", error);
						new Notice(
							error instanceof Error
								? error.message
								: "Unable to generate topic index",
						);
					}
				}).open();
			},
		});

		this.addCommand({
			id: "fuck-you-gepeto",
			name: "Fuck You Gepeto",
			callback: () => {
				const topics = this.getGepetoTopics();
				for (const topic of topics) {
					if (topic.topic === "ANV") {
						const logs = [];
						for (const log of topic.logs) {
							logs.push(
								`- [ ] [[${log.file.path}#ANV|${log.headline}]]`,
							);
						}

						this.app.vault.create(
							`${uuidv4()}.md`,
							logs.join("\n"),
						);

						// const content =topic
						//   .map((topic) => `- ${topic}`)
						//   .join("\n");
						// const output =
						//   content.length === 0 ? "" : `${content}\n`;
					}
				}

				new GepetoTopicsModal(
					this.app,
					this.getGepetoTopics(),
					(path) => this.openViewInNewTabIfNotOpened(path, "source"),
				).open();
			},
		});

		this.addCommand({
			id: "generate-topic-listing-from-2026",
			name: "Generate Topic Listing From 2026",
			callback: async () => {
				try {
					const file = await this.generateTopicListing("2024-01-01");
					new Notice(`Generated topic listing: ${file.path}`);
				} catch (error) {
					console.error("Unable to generate topic listing", error);
					new Notice(
						error instanceof Error
							? error.message
							: "Unable to generate topic listing",
					);
				}
			},
		});

		this.addCommand({
			id: "name-first-wikilink",
			name: "Name First Wikilink",
			editorCallback: (editor: Editor) => {
				const cursor = editor.getCursor();
				const link = findFirstWikiLink(
					editor.getLine(cursor.line),
					cursor.line,
				);
				if (link === null) {
					new Notice("No wikilink found on the current line");
					return;
				}

				new NamedLinkSuggestModal(this.app, editor, link).open();
			},
		});

		this.addCommand({
			id: "open-assets",
			name: "Open Assets",
			// @ts-ignore
			callback: async () => {
				const leaf = this.app.workspace.getLeaf();
				const file = this.getFileFromLeaf(leaf);
				const adapter = this.app.vault.adapter;
				// @ts-ignore
				const vaultDir = adapter.basePath;
				const uuid = file.basename;
				const parent = file.parent.name;
				const cache = this.getFileCacheFromUUID(uuid);
				if (cache === undefined) {
					console.warn(`Possible invalid frontmatter for: ${uuid}`);
					return;
				}

				let name = this.getResourceName(cache);
				if (name === undefined) {
					name = uuid;
				}

				if (parent === "Verbatim") {
					if (!(await adapter.exists(`${Paths.Assets}/${uuid}/`))) {
						await this.app.vault.adapter.mkdir(
							`${Paths.Assets}/${uuid}/`,
						);
					}
					const assetPath = `${vaultDir}/${Paths.Assets}/${uuid}/`;
					const { shell } = require("electron");
					shell.showItemInFolder(assetPath);
				} else if (parent === Paths.Actions) {
					const _uuid = this.findResourceNamed(name, Paths.Notes);
					if (_uuid !== "") {
						await leaf.openFile(this.getFileFromUUID(_uuid));
					} else {
						new Notice(`No Log Entry for: ${name}`);
					}
				} else if (parent === Paths.Notes) {
					const _uuid = this.findResourceNamed(name, Paths.Actions);
					if (_uuid !== "") {
						await leaf.openFile(this.getFileFromUUID(_uuid));
					} else {
						new Notice(`No Action for: ${name}`);
					}
				} else if (parent !== Paths.Actions && parent !== Paths.Notes) {
					new Notice(`Unsuported type: ${parent}`);
				}
			},
		});

		this.addCommand({
			id: "properties-toggle",
			name: "Properties: toggle Visible/Hidden",
			callback: () => {
				// @ts-ignore
				const cur = this.app.vault.getConfig("propertiesInDocument");
				const next = cur === "hidden" ? "source" : "hidden";
				// @ts-ignore
				this.app.vault.setConfig("propertiesInDocument", next);
			},
		});

		this.addCommand({
			id: "goto-definition",
			name: "Goto Definition",
			// @ts-ignore
			editorCallback: (editor) => {
				const cursor = editor.getCursor();
				const line = editor.getLine(cursor.line);
				const links = [];

				const collect = (regexp, cursorOffset, extractTarget) => {
					let match = undefined;
					while ((match = regexp.exec(line)) !== null) {
						const value = match[0];
						links.push({
							from: match.index,
							to: match.index + value.length,
							cursor: match.index + cursorOffset(value),
							target: extractTarget(value),
						});
					}
				};

				collect(
					/!?\[\[[^\]]+\]\]/g,
					(value) => (value.startsWith("![[") ? 3 : 2),
					(value) => {
						const start = value.startsWith("![[") ? 3 : 2;
						return value.slice(start, -2).split("|", 1)[0].trim();
					},
				);
				collect(
					/!?\[[^\]\n]*\]\([^)]+\)/g,
					(value) => value.indexOf("](") + 2,
					(value) => {
						const start = value.indexOf("](") + 2;
						let target = value.slice(start, -1).trim();
						if (target.startsWith("<") && target.endsWith(">")) {
							target = target.slice(1, -1);
						}
						return target;
					},
				);
				collect(
					/<https?:\/\/[^>\s]+>/g,
					() => 1,
					(value) => value.slice(1, -1),
				);
				collect(
					/https?:\/\/[^\s<>()]+/g,
					() => 1,
					(value) => value,
				);

				const candidates = links.filter((link) => {
					return !links.some(
						(other) =>
							other !== link &&
							other.from <= link.from &&
							other.to >= link.to &&
							other.to - other.from > link.to - link.from,
					);
				});

				const distance = (link) => {
					if (cursor.ch < link.from) {
						return link.from - cursor.ch;
					}
					if (cursor.ch > link.to) {
						return cursor.ch - link.to;
					}
					return 0;
				};

				const link =
					candidates.find(
						(link) =>
							link.from <= cursor.ch && cursor.ch <= link.to,
					) ||
					candidates.sort(
						(a, b) => distance(a) - distance(b) || a.from - b.from,
					)[0];

				if (link === undefined) {
					new Notice(`No link found`);
					return;
				}

				const sourceFile = this.app.workspace.getActiveFile();
				if (sourceFile !== null) {
					const linktext = parseLinktext(link.target);
					let linkedFile = undefined;
					try {
						linkedFile =
							this.app.metadataCache.getFirstLinkpathDest(
								linktext.path,
								sourceFile.path,
							);
					} catch {
						linkedFile = undefined;
					}

					if (linkedFile?.extension.toLowerCase() === "pdf") {
						this.openPdfExternally(linkedFile, linktext.subpath);
						return;
					}
				}

				editor.focus();
				editor.setCursor(cursor.line, link.cursor);
				// @ts-ignore
				this.app.commands.executeCommandById("editor:follow-link");
			},
		});

		this.addCommand({
			id: "goto-definition-new-leaf",
			name: "Goto Definition Open in New Leaf",
			// @ts-ignore
			editorCallback: (editor) => {
				const cursor = editor.getCursor();
				const line = editor.getLine(cursor.line);
				const links = [];

				const collect = (regexp, cursorOffset) => {
					let match = undefined;
					while ((match = regexp.exec(line)) !== null) {
						const value = match[0];
						links.push({
							from: match.index,
							to: match.index + value.length,
							cursor: match.index + cursorOffset(value),
						});
					}
				};

				collect(/!?\[\[[^\]]+\]\]/g, (value) =>
					value.startsWith("![[") ? 3 : 2,
				);
				collect(
					/!?\[[^\]\n]*\]\([^)]+\)/g,
					(value) => value.indexOf("](") + 2,
				);
				collect(/<https?:\/\/[^>\s]+>/g, () => 1);
				collect(/https?:\/\/[^\s<>()]+/g, () => 1);

				const candidates = links.filter((link) => {
					return !links.some(
						(other) =>
							other !== link &&
							other.from <= link.from &&
							other.to >= link.to &&
							other.to - other.from > link.to - link.from,
					);
				});

				const distance = (link) => {
					if (cursor.ch < link.from) {
						return link.from - cursor.ch;
					}
					if (cursor.ch > link.to) {
						return cursor.ch - link.to;
					}
					return 0;
				};

				const link =
					candidates.find(
						(link) =>
							link.from <= cursor.ch && cursor.ch <= link.to,
					) ||
					candidates.sort(
						(a, b) => distance(a) - distance(b) || a.from - b.from,
					)[0];

				if (link === undefined) {
					new Notice(`No link found`);
					return;
				}

				editor.focus();
				editor.setCursor(cursor.line, link.cursor);
				const activeLeaf = this.app.workspace.getLeaf();
				// @ts-ignore
				const root = activeLeaf.parent;
				// @ts-ignore
				const leaves = [...root.children];
				// @ts-ignore
				this.app.commands.executeCommandById(
					"editor:open-link-in-new-leaf",
				);

				let retry = 0;
				const activateNewLeaf = () => {
					// @ts-ignore
					const leaf = root.children.find(
						(leaf) => !leaves.includes(leaf),
					);
					if (leaf !== undefined) {
						this.app.workspace.setActiveLeaf(leaf, { focus: true });
						return;
					}
					if (retry < 10) {
						retry += 1;
						setTimeout(activateNewLeaf, 50);
					}
				};

				setTimeout(activateNewLeaf, 0);
			},
		});

		this.addCommand({
			id: "goto-next",
			name: "Goto Next",
			// @ts-ignore
			callback: async () => {
				// @ts-ignore
				const leaf = this.app.workspace.getLeaf();
				const file = this.getFileFromLeaf(leaf);
				const uuid = this.findClosestResource(file, true);
				if (uuid === undefined) {
					new Notice(`Next was not found`);
				} else {
					await leaf.openFile(this.getFileFromUUID(uuid));
				}
			},
		});

		this.addCommand({
			id: "goto-prev",
			name: "Goto Prev",
			// @ts-ignore
			callback: async () => {
				// @ts-ignore
				const leaf = this.app.workspace.getLeaf();
				const file = this.getFileFromLeaf(leaf);
				const uuid = this.findClosestResource(file);
				if (uuid === undefined) {
					new Notice(`Prev was not found`);
				} else {
					await leaf.openFile(this.getFileFromUUID(uuid));
				}
			},
		});

		this.addCommand({
			id: "open-index",
			name: "Open Index",
			// @ts-ignore
			callback: () => {
				const index = this.findLastRevisionOf("index");
				if (index === undefined || index.length === 0) {
					new Notice(`Index not found`);
					return;
				}

				const [fIndex, _] = index[0];
				this.openViewInNewTabIfNotOpened(fIndex.path);
			},
		});

		this.addCommand({
			id: "open-journal",
			name: "Open Journal",
			// @ts-ignore
			callback: () => {
				this.openViewInNewTabIfNotOpened(
					"Notes/a66c1ed1-3022-4197-9ade-152b138813d9.md",
				);
			},
		});

		this.addCommand({
			id: "open-inbox",
			name: "Open Inbox",
			// @ts-ignore
			callback: () => {
				this.openViewInNewTabIfNotOpened(
					"Notes/8c7aad2a-b67f-44b7-86fd-27a50410be65.md",
				);
			},
		});

		this.addCommand({
			id: "open-planning",
			name: "Open Planning",
			// @ts-ignore
			callback: () => {
				this.openViewInNewTabIfNotOpened(
					"Notes/db5a4532-9025-404b-84ab-85e571884e2d.md",
				);
			},
		});

		this.addCommand({
			id: "open-next_actions",
			name: "Open Next Actions",
			// @ts-ignore
			callback: () => {
				this.openViewInNewTabIfNotOpened(
					"Notes/ab7aec92-2273-40bc-9632-da70937b5575.md",
				);
			},
		});

		this.addCommand({
			id: "open-someday_maybe",
			name: "Open Someday Maybe",
			// @ts-ignore
			callback: () => {
				this.openViewInNewTabIfNotOpened(
					"Notes/e7b605b9-4d3a-4c17-bf4e-e7f1a51f7a30.md",
				);
			},
		});

		this.addCommand({
			id: "open-waiting_for",
			name: "Open Waiting For",
			// @ts-ignore
			callback: () => {
				this.openViewInNewTabIfNotOpened(
					"Notes/7a13d7ac-732b-4cec-91f0-1498c824b82e.md",
				);
			},
		});

		this.addCommand({
			id: "open-todays-log",
			name: "Open Today's Logs",
			// @ts-ignore
			callback: () => {
				const nowIso = this.getTodayDate();
				// @ts-ignore
				if (!this.loadNoteNamed(nowIso)) {
					this.note(nowIso);
				}
			},
		});

		this.addCommand({
			id: "add-topic-to-log",
			name: "Add Topic to Log",
			callback: () => {
				this.showLogTopicPicker().catch((error) => {
					console.error("Unable to show log topic picker", error);
					new Notice(
						error instanceof Error
							? error.message
							: "Unable to show log topic picker",
					);
				});
			},
		});

		this.addCommand({
			id: "link-topic-to-node",
			name: "Link Topic to Node",
			callback: () => {
				this.showLinkTopicToNodePicker().catch((error) => {
					console.error(
						"Unable to show topic and node pickers",
						error,
					);
					new Notice(
						error instanceof Error
							? error.message
							: "Unable to show topic and node pickers",
					);
				});
			},
		});

		this.addCommand({
			id: "check-duplicates",
			name: "Check for Duplicates",
			// @ts-ignore
			callback: () => {
				const res = {};
				// @ts-ignore
				const dv = this.app.plugins.plugins.dataview.api;
				// @ts-ignore
				const pages = dv.pages(`"${Paths.Notes}"`);
				for (const page of pages) {
					const uuid = page.file.name;
					const cache = this.getFileCacheFromUUID(uuid);
					if (cache === undefined) {
						console.warn(
							`Possible invalid frontmatter for: ${uuid}`,
						);
						return;
					}

					const name = this.getResourceName(cache);

					if (name === undefined) {
						continue;
					}

					// is not date format
					if (!Helper.isDate(name)) {
						continue;
					}

					if (res[name] === undefined || res[name] === null) {
						res[name] = [uuid];
					} else {
						res[name].push(uuid);
					}
				}

				const keys = Object.keys(res);
				keys.sort();
				for (const key of keys) {
					if (res[key].length > 1) {
						console.log(key);
						for (const page of res[key]) {
							console.log(`	${page}`);
						}
					}
				}
			},
		});

		this.addCommand({
			id: "open-yesterdays-logs",
			name: "Open Yesterday's Logs",
			// @ts-ignore
			callback: () => {
				const now = new Date();
				now.setDate(now.getDate() - 1);
				const nowIso = now.toISOString().slice(0, 10);
				this.loadNoteNamed(nowIso);
			},
		});

		this.addCommand({
			id: "open-todays-daily",
			name: "Open Today's Daily",
			// @ts-ignore
			callback: () => {
				const now = new Date();
				const nowIso = now.toISOString().slice(0, 10);
				this.loadActionNamed(nowIso);
			},
		});

		this.addCommand({
			id: "open-tomorrows-daily",
			name: "Open Tomorrow's Daily",
			// @ts-ignore
			callback: () => {
				const now = new Date();
				now.setDate(now.getDate() + 1);
				const nowIso = now.toISOString().slice(0, 10);
				this.loadActionNamed(nowIso);
			},
		});

		this.addCommand({
			id: "open-yesterdays-daily",
			name: "Open Yesterday's Daily",
			// @ts-ignore
			callback: () => {
				const now = new Date();
				now.setDate(now.getDate() - 1);
				const nowIso = now.toISOString().slice(0, 10);
				this.loadActionNamed(nowIso);
			},
		});

		this.addCommand({
			id: "generate-note",
			name: "Generate Note",
			// @ts-ignore
			callback: () => {
				this.note();
			},
		});

		this.addCommand({
			id: "generate-verbatim",
			name: "Generate Verbatim",
			// @ts-ignore
			callback: () => {
				this.verbatim();
			},
		});

		this.addCommand({
			id: "generate-action",
			name: "Generate Action",
			callback: () => {
				this.generateActionFromTemplate().catch((error) => {
					console.error(
						"Unable to generate action from template",
						error,
					);
					new Notice(
						error instanceof Error
							? error.message
							: "Unable to generate action from template",
					);
				});
			},
		});

		this.addCommand({
			id: "open-pdf",
			name: "Open PDF",
			// @ts-ignore
			callback: () => {
				const leaf = this.app.workspace.getLeaf();
				const file = this.getFileFromLeaf(leaf);
				// @ts-ignore
				const uuid = file.basename;
				const parent = file.parent.name;
				const cache = this.getFileCacheFromUUID(uuid);
				if (cache === undefined) {
					new Notice(`Possible invalid frontmatter for: ${uuid}`);
					return;
				}

				const candidates = [];
				for (const l of cache.links) {
					const linktext = parseLinktext(l.link);
					let linkedFile = undefined;
					try {
						linkedFile =
							this.app.metadataCache.getFirstLinkpathDest(
								linktext.path,
								file.path,
							);
					} catch {
						console.warn(
							`getFirstLinkpathDest failed for: ${linktext}`,
						);
						continue;
					}

					if (linkedFile?.extension === "pdf") {
						candidates.push(linkedFile);
					}
				}

				if (candidates.length === 0) {
					new Notice(`No PDF in current view where found`);
					return;
				} else if (candidates.length > 1) {
					new Notice(
						`More than one PDF in current view, opening first link`,
					);
				}
				const candidate = candidates[0];

				if (!Helper.isUUID(candidate.parent.name)) {
					console.log(candidate.parent.name);
					new Notice(`Invalid asset location: ${candidate.path}`);
					return;
				}

				if (
					candidate.parent.parent === undefined ||
					candidate.parent.parent.name !== "Assets"
				) {
					new Notice(`Invalid asset location: ${candidate.path}`);
					return;
				}

				const adapter = this.app.vault.adapter;
				// @ts-ignore
				const path = `${adapter.basePath}/${candidate.parent.path}`;

				const { spawn } = require("child_process");

				const command = `systemd-run --user --working-directory=${path} /usr/bin/zathura ${candidate.name}`;
				const child = spawn("/bin/sh", ["-lc", command], {
					stdio: ["ignore", "pipe", "pipe"], // ignore stdin => non interactif
				});
			},
		});

		this.addCommand({
			id: "clippy-the-clipper",
			name: "Clippy Clip",
			// @ts-ignore
			editorCallback: (editor) => {
				navigator.clipboard.readText().then((clipboardText) => {
					const text = clipboardText.replace(/[\r\n]+/g, "");
					console.log(text);
					let _name = undefined;
					let _fqdn = undefined;
					let file = undefined;
					let linkText = "";

					if (text.slice(0, 7) === "Assets/") {
						file = this.app.vault.getAbstractFileByPath(text);
						if (Helper.nilCheck(file)) {
							return;
						}

						_fqdn = file.path;
						_name = file.name;
						linkText = `[asset:: [[${_fqdn}| ${_name}]]]`;
					} else {
						let _id = undefined;
						try {
							_id = this.extractUUIDFromLink(text);
						} catch {
							new Notice(
								`Unaible to process clipboard: ${text} `,
							);
							return;
						}

						file = this.getFileFromUUID(_id);
						Assert.True(
							file !== undefined,
							`getFileFromUUID: returned undefined for uuid: ${_id} `,
						);

						const cache = this.getFileCacheFromUUID(_id);
						if (cache === undefined) {
							console.warn(
								`Possible invalid frontmatter for: ${_id} `,
							);
							return;
						}
						_name = this.getResourceName(cache);
						_fqdn = _id;

						if (_name === undefined) {
							linkText = `[[${_fqdn}|${_name}]]`;
						} else {
							linkText = `[[${file.path.split("/").slice(0, -1)}/${_fqdn}|${_name}]]`;
						}
					}

					console.log(`linkText: "${linkText}"`);
					const cursor = editor.getCursor();
					const ch = Math.min(
						cursor.ch + 1,
						editor.getLine(cursor.line).length,
					);
					editor.replaceRange(linkText, {
						line: cursor.line,
						ch: ch,
					});
				});
			},
		});

		this.addCommand({
			id: "copy-uuid",
			name: "Copy UUID",
			// @ts-ignore
			callback: async () => {
				const leaf = this.app.workspace.getLeaf();
				const file = this.getFileFromLeaf(leaf);
				const uuid = file.basename;
				const parent = file.parent.name;

				if (["Verbatim", "Notes", "Actions"].contains(parent)) {
					await navigator.clipboard.writeText(uuid);
				} else if (
					Helper.isUUID(parent) &&
					file.parent.parent.name === "Assets"
				) {
					await navigator.clipboard.writeText(file.path);
				}
			},
		});

		this.addCommand({
			id: "safe-delete",
			name: "Safe Delete",
			// @ts-ignore
			callback: () => {
				const file = this.app.workspace.getActiveFile();
				if (file === undefined) {
					return;
				}

				this.app.vault.delete(file);
			},
		});

		this.addCommand({
			id: "append-to-inbox",
			name: "Append to Inbox",
			// @ts-ignore
			callback: () => {
				// ouverture pas instantanée
				const f = this.app.vault.getAbstractFileByPath("INBOX.md");
				if (f === undefined || f === null) {
					console.warn(`file not found INBOX.md`);
					return;
				}

				const active = this.app.workspace.getLeaf();
				// @ts-ignore
				const root = active.parent;
				// rechercher si pas déja ouvert dans les onglets actifs
				// sinon créer un nouvel onglet, ouvrir le fichier, et en faire l'onglet actif
				let found = false;
				let node = undefined;
				const emptyTabs = [];

				for (const leaf of root.children) {
					const file = this.getFileFromLeaf(leaf);
					if (file === undefined || file === null) {
						emptyTabs.push(leaf);
						continue;
					}

					if (file.name === f.name) {
						found = true;
						node = leaf;
					}
				}

				if (!found) {
					if (emptyTabs.length > 0) {
						node = emptyTabs[0];
					} else {
						this.app.workspace.createLeafInParent(
							root,
							root.children.length + 1,
						);
						node = root.children[root.children.length - 1];
					}
				}

				const editorAction = (node) => {
					// @ts-ignore
					const editor = node.view.sourceMode.cmEditor;
					editor.insertText("\n\n---\n\n", editor.lastLine());
					editor.setCursor(editor.lastLine(), 0);
				};

				if (
					this.app.workspace.getActiveFile() === null ||
					this.app.workspace.getActiveFile().name !== "INBOX.md"
				) {
					node.openFile(f, {
						active: true,
					}).then((_) => editorAction(node));
				} else {
					editorAction(node);
				}
			},
		});

		this.app.workspace.onLayoutReady(() => {
			console.log("workspace - layout-ready");
			this.patchNativeLinkSuggestionSort();
			for (const f of this.app.vault.getFiles()) {
				const uuid = f.basename;
				if (!Helper.isUUID(uuid)) {
					continue;
				}

				this.vaultContentDict[uuid] = f;
			}

			this.reconcileAllHeadingAliases().catch((error) => {
				console.error("Unable to reconcile heading aliases", error);
			});
		});

		this.app.metadataCache.on(
			"changed",
			(file: TFile, data: string, cache: CachedMetadata) => {
				const uuid = file.basename;
				if (Helper.isUUID(uuid)) {
					this.vaultContentDict[uuid] = file;
				}
			},
		);

		this.registerEvent(
			this.app.metadataCache.on("changed", (file: TFile) => {
				if (
					this.isHeadingAliasFile(file) ||
					this.settings.managedHeadingAliases[file.path] !== undefined
				) {
					this.queueHeadingAliasSync(file);
				}
			}),
		);

		this.registerEvent(
			this.app.vault.on("rename", (abstractFile, oldPath) => {
				if (!(abstractFile instanceof TFile)) {
					const oldPrefix = `${oldPath}/`;
					const newPrefix = `${abstractFile.path}/`;
					for (const path of Object.keys(
						this.settings.managedHeadingAliases,
					)) {
						if (!path.startsWith(oldPrefix)) {
							continue;
						}

						const nextPath = `${newPrefix}${path.slice(oldPrefix.length)}`;
						this.settings.managedHeadingAliases[nextPath] =
							this.settings.managedHeadingAliases[path];
						delete this.settings.managedHeadingAliases[path];
					}
					for (const [path, timer] of this.headingAliasTimers) {
						if (path.startsWith(oldPrefix)) {
							window.clearTimeout(timer);
							this.headingAliasTimers.delete(path);
						}
					}
					this.scheduleAliasSettingsSave();
					window.setTimeout(() => {
						this.reconcileAllHeadingAliases().catch((error) => {
							console.error(
								"Unable to reconcile heading aliases",
								error,
							);
						});
					}, 0);
					return;
				}

				const timer = this.headingAliasTimers.get(oldPath);
				if (timer !== undefined) {
					window.clearTimeout(timer);
					this.headingAliasTimers.delete(oldPath);
				}

				const previousManagedAlias =
					this.settings.managedHeadingAliases[oldPath];
				if (previousManagedAlias !== undefined) {
					delete this.settings.managedHeadingAliases[oldPath];
					this.settings.managedHeadingAliases[abstractFile.path] =
						previousManagedAlias;
					this.scheduleAliasSettingsSave();
				}

				if (
					this.isHeadingAliasFile(abstractFile) ||
					previousManagedAlias !== undefined
				) {
					this.queueHeadingAliasSync(abstractFile, 0);
				}
			}),
		);

		this.registerEvent(
			this.app.vault.on("delete", (abstractFile) => {
				if (!(abstractFile instanceof TFile)) {
					const prefix = `${abstractFile.path}/`;
					for (const path of Object.keys(
						this.settings.managedHeadingAliases,
					)) {
						if (path.startsWith(prefix)) {
							delete this.settings.managedHeadingAliases[path];
						}
					}
					for (const [path, timer] of this.headingAliasTimers) {
						if (path.startsWith(prefix)) {
							window.clearTimeout(timer);
							this.headingAliasTimers.delete(path);
						}
					}
					this.scheduleAliasSettingsSave();
					return;
				}

				const timer = this.headingAliasTimers.get(abstractFile.path);
				if (timer !== undefined) {
					window.clearTimeout(timer);
					this.headingAliasTimers.delete(abstractFile.path);
				}
				this.setManagedHeadingAlias(abstractFile.path, undefined);
			}),
		);

		this.app.workspace.on("active-leaf-change", () => {
			return this.sneakyTabRenamer(this.app);
		});

		this.app.workspace.on("quick-preview", () => {
			return this.sneakyTabRenamer(this.app);
		});

		this.app.workspace.on("resize", () => {
			return this.sneakyTabRenamer(this.app);
		});
	}

	sneakyTabRenamer(app) {
		// @ts-ignore
		const root = this.app.workspace.getLeaf().parent;

		for (const leaf of root.children) {
			const file = leaf.view.file;
			if (file === undefined) {
				continue;
			}

			const uuid = file.basename;
			const parent = file.parent.name;
			if (Helper.isUUID(parent) && file.parent.parent.name === "Assets") {
				return;
			}

			// @ts-ignore
			const cache = this.app.metadataCache.getFileCache(file);
			if (cache === undefined || cache === null) {
				return;
			}

			let text = this.getResourceName(cache);

			// console.log(`text: ${text}`);
			if (parent === "Actions") {
				// if (!Helper.isDate(text)) {
				// 	// new Notice(`Invalid format for: ${ uuid } `);
				// 	return;
				// }

				if (text === undefined) {
					text = `(A) ${uuid} `;
				} else if (Helper.isDate(text)) {
					const dt = new Date(text);
					text = `(A) ${dayShort[dt.getDay()]}.${dt.getDate()} ${monthShort[dt.getMonth()]}`;
				}
			} else if (parent === "Notes") {
				if (text === undefined) {
					text = `(N) ${uuid}`;
				} else {
					text = `(N) ${text}`;
				}
			} else if (parent === "Verbatim") {
				if (text === undefined) {
					text = `(N) ${uuid}`;
				} else {
					text = `(N) ${text}`;
				}
			} else {
				// new Notice(`Type undefined for file: ${file.path} `);
				return;
			}

			// @ts-ignore
			leaf.tabHeaderInnerTitleEl.innerText = text;
			// @ts-ignore
			leaf.tabHeaderInnerTitleEl.innerHTML = text;
		}
	}

	getResourceName(cache: CachedMetadata): string {
		if (cache.headings === undefined) {
			return undefined;
		}

		if (cache.headings.length > 0 && cache.headings[0].level === 1) {
			return cache.headings[0].heading;
		} else {
			return cache.frontmatter.uuid;
		}
	}

	findResourceNamed(name: string, path: string): string {
		// @ts-ignore
		const dv = this.app.plugins.plugins.dataview.api;
		const pages = dv.pages(`"${path}"`).where((page) => {
			const _uuid = page.file.name;
			const _cache = this.getFileCacheFromUUID(_uuid);
			if (_cache === undefined) {
				console.warn(`Possible invalid frontmatter for: ${_uuid} `);
				return false;
			}

			const _name = this.getResourceName(_cache);
			if (_name === undefined) {
				return false;
			}

			if (_name !== name) {
				return false;
			}

			return true;
		});

		if (pages.length === 0) {
			return "";
		} else {
			return pages[0].file.name;
		}
	}

	loadResourceNamed(name: string, path: string): boolean {
		// @ts-ignore
		const dv = this.app.plugins.plugins.dataview.api;
		const pages = dv.pages(`"${path}"`).where((page) => {
			const uuid = page.file.name;
			const cache = this.getFileCacheFromUUID(uuid);
			if (cache === undefined) {
				console.warn(`Possible invalid frontmatter for: ${uuid} `);
				return false;
			}

			const _name = this.getResourceName(cache);
			if (_name === undefined) {
				return false;
			}

			if (_name !== name) {
				return false;
			}

			return true;
		});

		if (pages.length === 0) {
			return false;
		}

		if (pages.length > 1) {
			console.warn(`Multiple matches for: ${path}/${name}`);
		}

		this.openViewInNewTabIfNotOpened(`${path}/${pages[0].file.name}.md`);
		return true;
	}

	loadActionNamed(name: string): boolean {
		return this.loadResourceNamed(name, Paths.Actions);
	}

	loadNoteNamed(name: string): boolean {
		return this.loadResourceNamed(name, Paths.Notes);
	}

	onunload() {
		console.log("gonext - onunload()");
		this.restoreNativeLinkSuggestionSort?.();
		for (const timer of this.headingAliasTimers.values()) {
			window.clearTimeout(timer);
		}
		this.headingAliasTimers.clear();
		if (this.aliasSettingsSaveTimer !== undefined) {
			window.clearTimeout(this.aliasSettingsSaveTimer);
			this.aliasSettingsSaveTimer = undefined;
			this.saveSettings().catch((error) => {
				console.error("Unable to save managed heading aliases", error);
			});
		}
		// @ts-ignore
		delete window.gonext;
	}

	async loadSettings() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			await this.loadData(),
		);
		this.settings.managedHeadingAliases = {
			...(this.settings.managedHeadingAliases ?? {}),
		};
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	async generateActionFromTemplate(): Promise<void> {
		await this.action();

		const candidates = [];

		for (const f of this.app.vault.getFiles()) {
			if (f.extension != "md") {
				continue;
			}

			if (f.path.split("/")[0] != "Notes") {
				continue;
			}

			const cache = this.app.metadataCache.getFileCache(f);
			if (cache === null || cache === undefined) {
				console.warn(`Note metadata is not ready: ${f} `);
				continue;
			}

			if (cache.headings.length < 1) {
				continue;
			}

			const headline = this.getResourceName(cache);
			if (Helper.isDate(headline)) {
				continue;
			}

			if (headline !== "template planning") {
				continue;
			}

			candidates.push([f, cache]);
		}

		if (candidates.length === 0) {
			new Notice(`Could not find a "template planning"`);
			return;
		}

		candidates.sort((a, b) => {
			const [fA, cacheA] = a;
			const [fB, cacheB] = b;
			const dtARaw = cacheA?.frontmatter?.created_at;
			const dtBRaw = cacheB?.frontmatter?.created_at;

			if (dtARaw === undefined) {
				console.warn(`Invalid frontmatter for ${fA.basename}`);
				return -1;
			} else if (dtBRaw === undefined) {
				console.warn(`Invalid frontmatter for ${fB.basename}`);
				return 1;
			}

			const dtA = new Date(dtARaw);
			const dtB = new Date(dtBRaw);

			return dtB.getTime() - dtA.getTime();
		});

		const [template, _] = candidates[0];

		await this.insertIndexTemplate(template);
	}

	async action(): Promise<TFile> {
		const dt = new Date();
		const note = {
			uuid: uuidv4(),
			created_at: dt.toISOString(),
			path: "",
			data: "",
		};

		note.path = `${Paths.Actions}/${note.uuid}.md`;
		note.data = `---\nuuid: "${note.uuid}"\ncreated_at: "${note.created_at}"\n---\n# \n## content`;

		const file = await this.app.vault.create(note.path, note.data);
		const active = this.app.workspace.getLeaf();
		// @ts-ignore
		const root = active.parent;
		this.app.workspace.createLeafInParent(root, root.children.length + 1);
		const leaf = root.children[root.children.length - 1];
		await leaf.openFile(file, { active: true });
		this.app.workspace.setActiveLeaf(leaf, { focus: true });
		return file;
	}

	verbatim(name?: string) {
		const dt = new Date();
		const note = {
			uuid: uuidv4(),
			created_at: dt.toISOString(),
			path: "",
			data: "",
		};

		note.path = `${Paths.Verbatim}/${note.uuid}.md`;
		note.data = `---\nuuid: "${note.uuid}"\ncreated_at: "${note.created_at}"\n---\n# ${name}\n## Content\n`;

		if (name === undefined) {
			note.data = `---\nuuid: "${note.uuid}"\ncreated_at: "${note.created_at}"\n---\n# \n## Content\n`;
		} else {
			note.data = `---\nuuid: "${note.uuid}"\ncreated_at: "${note.created_at}"\n---\n# ${name}\n## Content\n`;
		}

		const f = this.app.vault.create(note.path, note.data).then((f) => {
			return f;
		});
		const active = this.app.workspace.getLeaf();
		// @ts-ignore
		const root = active.parent;
		this.app.workspace.createLeafInParent(root, root.children.length + 1);
		const leaf = root.children[root.children.length - 1];
		f.then((file) => {
			leaf.openFile(file, { active: true });
		});
	}

	note(name?: string) {
		const file = this.createNoteFile(name);
		const active = this.app.workspace.getLeaf();
		// @ts-ignore
		const root = active.parent;
		this.app.workspace.createLeafInParent(root, root.children.length + 1);
		const leaf = root.children[root.children.length - 1];
		file.then((createdFile) => {
			leaf.openFile(createdFile, { active: true });
		});
	}

	logs(name?: string) {
		const file = this.createLogsFile(name);
		const active = this.app.workspace.getLeaf();
		// @ts-ignore
		const root = active.parent;
		this.app.workspace.createLeafInParent(root, root.children.length + 1);
		const leaf = root.children[root.children.length - 1];
		file.then((createdFile) => {
			leaf.openFile(createdFile, { active: true });
		});
	}
}

export const Helper = {
	nilCheck(val: any): boolean {
		return val === undefined || val === null;
	},

	roundToOneDecimal(val: number): number {
		return Math.round(val * 10) / 10;
	},

	durationStringToSec(val) {
		if (val === undefined || val.length === 0) {
			return 0;
		}
		const mult = val.slice(-1);
		let m = 0;
		if (mult === "h") {
			m = 60 * 60;
		} else if (mult === "m") {
			m = 60;
		} else if (mult === "d") {
			m = 24 * 60 * 60;
		} else if (mult == "w") {
			m = 24 * 60 * 60 * 7;
		} else {
			console.warn(`Unhandled case val: ${val}`);
			return undefined;
		}

		return m * parseInt(val.slice(0, -1));
	},

	msecToStringDuration(val: number) {
		const oneHourInMsec = 3600000; // 1 hour in msec
		const oneDayInMsec = 86400000; // 1 day in msec
		if (val >= 24 * oneHourInMsec) {
			return (
				String(Helper.roundToOneDecimal(val / oneDayInMsec)).padStart(
					2,
					"0",
				) + " d"
			);
		} else {
			return (
				String(Helper.roundToOneDecimal(val / oneHourInMsec)).padStart(
					2,
					"0",
				) + " h"
			);
		}
	},

	isUUID(val: string): boolean {
		if (typeof val !== "string") {
			return false;
		}
		return val.length === 36;
	},

	isDate(val: string): boolean {
		if (typeof val !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(val)) {
			return false;
		}

		const dt = new Date(`${val}T00:00:00.000Z`);
		return (
			!Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === val
		);
	},
};

class ValidationError extends Error {
	constructor(message) {
		super(message); // (1)
		this.name = "ValidationError"; // (2)
	}
}

export const Assert = {
	True(predicate: boolean, message: string, strict = true) {
		if (!predicate) {
			if (strict) {
				throw new ValidationError(message);
			} else {
				console.error(message);
			}
		}
	},
	False(predicate: boolean, message: string, strict = false) {
		if (predicate) {
			if (strict) {
				throw new ValidationError(message);
			} else {
				console.error(message);
			}
		}
	},
};

export const Paths = {
	Actions: "Actions",
	Notes: "Notes",
	Verbatim: "Verbatim",
	Assets: "Assets",
	Tasks: "Actions",
};
