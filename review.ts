/**
 * Code Review Extension (inspired by Codex's review feature)
 *
 * Provides a `/review` command that prompts the agent to review code changes.
 * Supports multiple review modes:
 * - Review a GitHub pull request (checks out the PR locally)
 * - Review against a base branch (PR style)
 * - Review uncommitted changes
 * - Review a specific commit
 * - Shared custom review instructions (applied to all review modes when configured)
 *
 * Usage:
 * - `/review` - show interactive selector
 * - `/review pr 123` - review PR #123 (checks out locally)
 * - `/review pr https://github.com/owner/repo/pull/123` - review PR from URL
 * - `/review uncommitted` - review uncommitted changes directly
 * - `/review branch main` - review against main branch
 * - `/review commit abc123` - review specific commit
 * - `/review folder src docs` - review specific folders/files (snapshot, not diff)
 * - `/review` selector includes Add/Remove custom review instructions (applies to all modes)
 * - `/review --extra "focus on performance regressions"` - add extra review instruction (works with any mode)
 *
 * Project-specific review guidelines:
 * - Walks up from the cwd to the repo root collecting REVIEW_GUIDELINES.md,
 *   CODING_STANDARDS.md, CONTRIBUTING.md and AGENTS.md, and appends them to the
 *   review prompt as standards that override the built-in rubric.
 *
 * Spec axis:
 * - Linear (ENG-123) and GitHub (#123) issue references in the branch name and
 *   commit messages are fetched via `linear issue describe` / `gh issue view`,
 *   plus the PR description in PR mode. The review then reports a separate Spec
 *   section covering missing requirements, scope creep and wrong implementations.
 * - In PR mode the author, labels, unresolved review threads, review bodies and
 *   conversation comments are appended as context (not spec).
 *
 * `/review-comment` posts findings as a pending GitHub review without leaving the review.
 *
 * Report shape:
 * - The report opens with a `## Summary` of what the change does, then Findings,
 *   Spec, Verdict and Human Reviewer Callouts.
 *
 * Target validation:
 * - Before the turn starts the ref must resolve, the diff must be non-empty and
 *   folder paths must exist; otherwise the command fails with a notification.
 *
 * Finding shape and /end-review:
 * - Every finding is a `### [Pn] title — path:line` heading with Problem, Current,
 *   Fix and Impact parts. "Return and fix findings" parses them from the report and
 *   shows a checkbox picker; only the checked findings are sent to the fix turn.
 *
 * Note: PR review requires a clean working tree (no uncommitted changes to tracked files).
 */

import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	DynamicBorder,
	BorderedLoader,
	collectEntriesForBranchSummary,
	convertToLlm,
	serializeConversation,
	generateBranchSummary,
	getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	fuzzyFilter,
	Input,
	Key,
	Markdown,
	matchesKey,
	type SelectItem,
	SelectList,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import path from "node:path";
import { promises as fs } from "node:fs";
import os from "node:os";
import {
	type AnchorKind,
	classifyAnchor,
	type DraftComment,
	type DraftResponse,
	extractCurrentBlock,
	guardSuggestion,
	parseDiffHunks,
	parseDraftResponse,
} from "./pr-comments.ts";

// State to track fresh session review (where we branched from).
// Module-level state means only one review can be active at a time.
// This is intentional - the UI and /end-review command assume a single active review.
let reviewOriginId: string | undefined = undefined;
let endReviewInProgress = false;
let reviewCustomInstructions: string | undefined = undefined;
let pendingReviewSummary: ReviewSummary | undefined = undefined;

type ReviewSummary = {
	summary: string;
	details: { readFiles: string[]; modifiedFiles: string[] };
	usage?: Awaited<ReturnType<typeof generateBranchSummary>>["usage"];
};

const REVIEW_STATE_TYPE = "review-session";
const REVIEW_ANCHOR_TYPE = "review-anchor";
const REVIEW_SETTINGS_TYPE = "review-settings";
const GH_SETUP_INSTRUCTIONS =
	"Install GitHub CLI (`gh`) from https://cli.github.com/ (macOS: `brew install gh`), then sign in with `gh auth login` and verify with `gh auth status`.";
const PR_CHECKOUT_BLOCKED_BY_PENDING_CHANGES_MESSAGE =
	"Cannot checkout PR: you have uncommitted changes. Please commit or stash them first.";

type ReviewSessionState = {
	active: boolean;
	originId?: string;
};

type ReviewSettingsState = {
	customInstructions?: string;
};

function setReviewWidget(ctx: ExtensionContext, active: boolean) {
	if (!ctx.hasUI) return;
	if (!active) {
		ctx.ui.setWidget("review", undefined);
		return;
	}

	ctx.ui.setWidget("review", (_tui, theme) => {
		const message = "Review session active, return with /end-review, post findings with /review-comment";
		const text = new Text(theme.fg("warning", message), 0, 0);
		return {
			render(width: number) {
				return text.render(width);
			},
			invalidate() {
				text.invalidate();
			},
		};
	});
}

function getReviewState(ctx: ExtensionContext): ReviewSessionState | undefined {
	let state: ReviewSessionState | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === REVIEW_STATE_TYPE) {
			state = entry.data as ReviewSessionState | undefined;
		}
	}

	return state;
}

function applyReviewState(ctx: ExtensionContext) {
	const state = getReviewState(ctx);

	if (state?.active && state.originId) {
		reviewOriginId = state.originId;
		setReviewWidget(ctx, true);
		return;
	}

	reviewOriginId = undefined;
	setReviewWidget(ctx, false);
}

function getReviewSettings(ctx: ExtensionContext): ReviewSettingsState {
	let state: ReviewSettingsState | undefined;
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "custom" && entry.customType === REVIEW_SETTINGS_TYPE) {
			state = entry.data as ReviewSettingsState | undefined;
		}
	}

	return {
		customInstructions: state?.customInstructions?.trim() || undefined,
	};
}

function applyReviewSettings(ctx: ExtensionContext) {
	const state = getReviewSettings(ctx);
	reviewCustomInstructions = state.customInstructions?.trim() || undefined;
}

// Review target types (matching Codex's approach)
type ReviewTarget =
	| { type: "uncommitted" }
	| { type: "baseBranch"; branch: string }
	| { type: "commit"; sha: string; title?: string }
	| { type: "pullRequest"; prNumber: number; baseBranch: string; title: string }
	| { type: "folder"; paths: string[] };

// Prompts (adapted from Codex)
const UNCOMMITTED_PROMPT =
	"Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings.";

const BASE_BRANCH_PROMPT_WITH_MERGE_BASE =
	"Review the code changes against the base branch '{baseBranch}'. The merge base commit for this comparison is {mergeBaseSha}. Run `git diff {mergeBaseSha}` to inspect the changes relative to {baseBranch}. Provide prioritized, actionable findings.";

const BASE_BRANCH_PROMPT_FALLBACK =
	"Review the code changes against the base branch '{branch}'. Start by finding the merge diff between the current branch and {branch}'s upstream e.g. (`git merge-base HEAD \"$(git rev-parse --abbrev-ref \"{branch}@{upstream}\")\"`), then run `git diff` against that SHA to see what changes we would merge into the {branch} branch. Provide prioritized, actionable findings.";

const COMMIT_PROMPT_WITH_TITLE =
	'Review the code changes introduced by commit {sha} ("{title}"). Provide prioritized, actionable findings.';

const COMMIT_PROMPT = "Review the code changes introduced by commit {sha}. Provide prioritized, actionable findings.";

const PULL_REQUEST_PROMPT =
	'Review pull request #{prNumber} ("{title}") against the base branch \'{baseBranch}\'. The merge base commit for this comparison is {mergeBaseSha}. Run `git diff {mergeBaseSha}` to inspect the changes that would be merged. Provide prioritized, actionable findings.';

const PULL_REQUEST_PROMPT_FALLBACK =
	'Review pull request #{prNumber} ("{title}") against the base branch \'{baseBranch}\'. Start by finding the merge base between the current branch and {baseBranch} (e.g., `git merge-base HEAD {baseBranch}`), then run `git diff` against that SHA to see the changes that would be merged. Provide prioritized, actionable findings.';

const FOLDER_REVIEW_PROMPT =
	"Review the code in the following paths: {paths}. This is a snapshot review (not a diff). Read the files directly in these paths and provide prioritized, actionable findings.";

// The detailed review rubric (adapted from Codex's review_prompt.md)
const REVIEW_RUBRIC = `# Review Guidelines

You are acting as a code reviewer for a proposed code change made by another engineer.

Below are default guidelines for determining what to flag. These are not the final word — if you encounter more specific guidelines elsewhere (in a developer message, user message, file, or project review guidelines appended below), those override these general instructions.

## Reading the change

Read the whole change. Run the diff with \`--stat\` first, then read it one file at a time (\`git diff <base> -- <file>\`). Never cut diff output with \`head\`, \`tail\` or line ranges, and don't dump it to a temp file to page through. Untracked files never show in \`git diff\`: list them with \`git status --short\` and read them directly. A snapshot (folder) review has no diff: read every file in the given paths instead. Every changed file must be read before you write the verdict. For context outside the diff, read targeted ranges (\`rg -n -C 20\`, \`sed -n 'a,bp'\`) one file per command; never \`cat\` whole files.

## Determining what to flag

Flag issues that:
1. Meaningfully impact the accuracy, performance, security, or maintainability of the code.
2. Are discrete and actionable (not general issues or multiple combined issues).
3. Don't demand rigor inconsistent with the rest of the codebase.
4. Were introduced in the changes being reviewed (not pre-existing bugs).
5. The author would likely fix if aware of them.
6. Don't rely on unstated assumptions about the codebase or author's intent.
7. Have provable impact on other parts of the code — it is not enough to speculate that a change may disrupt another part, you must identify the parts that are provably affected.
8. Are clearly not intentional changes by the author.
9. Be particularly careful with untrusted user input and follow the specific guidelines to review.
10. Treat silent local error recovery (especially parsing/IO/network fallbacks) as high-signal review candidates unless there is explicit boundary-level justification.
11. Violate the clean-code guidelines below.
12. Introduce error handling that conflicts with the fail-fast guidelines below.

## Clean-code guidelines

1. Check whether each newly added function duplicates existing functionality elsewhere in the codebase. Flag actual duplication and identify the existing implementation.
2. Flag one-off helper functions that add indirection without improving clarity or reuse (for example, \`isRecord\` or \`asString\`).
3. Flag abstractions introduced without a concrete need in the reviewed change, including wrappers created only for hypothetical future use.
4. Flag defensive checks or fallback behavior that mask programming errors, especially when callers already guarantee the relevant invariants.

## Design smell baseline (judgement calls)

A fixed set of Fowler code smells (_Refactoring_, ch. 3) that applies even when the repo documents nothing. Two rules bind it:

- **The repo overrides.** A documented repo standard always wins; where it endorses something the baseline would flag, suppress the smell.
- **Always a judgement call.** Each smell is a labelled heuristic ("possible Feature Envy"), never a hard violation. Skip anything tooling already enforces, and never tag a smell above [P2].

Each smell reads *what it is* -> *how to fix*; match it against the diff:

- **Mysterious Name** - a function, variable, or type whose name doesn't reveal what it does or holds. -> rename it; if no honest name comes, the design's murky.
- **Duplicated Code** - the same logic shape appears in more than one hunk or file in the change. -> extract the shared shape, call it from both.
- **Feature Envy** - a method that reaches into another object's data more than its own. -> move the method onto the data it envies.
- **Data Clumps** - the same few fields or params keep travelling together (a type wanting to be born). -> bundle them into one type, pass that.
- **Primitive Obsession** - a primitive or string standing in for a domain concept that deserves its own type. -> give the concept its own small type.
- **Repeated Switches** - the same \`switch\`/\`if\`-cascade on the same type recurs across the change. -> replace with polymorphism, or one map both sites share.
- **Shotgun Surgery** - one logical change forces scattered edits across many files in the diff. -> gather what changes together into one module.
- **Divergent Change** - one file or module is edited for several unrelated reasons. -> split so each module changes for one reason.
- **Speculative Generality** - abstraction, parameters, or hooks added for needs the spec doesn't have. -> delete it; inline back until a real need shows.
- **Message Chains** - long \`a.b().c().d()\` navigation the caller shouldn't depend on. -> hide the walk behind one method on the first object.
- **Middle Man** - a class or function that mostly just delegates onward. -> cut it, call the real target direct.
- **Refused Bequest** - a subclass or implementer that ignores or overrides most of what it inherits. -> drop the inheritance, use composition.

## Untrusted User Input

1. Be careful with open redirects, they must always be checked to only go to trusted domains (?next_page=...)
2. Always flag SQL that is not parametrized
3. In systems with user supplied URL input, http fetches always need to be protected against access to local resources (intercept DNS resolver!)
4. Escape, don't sanitize if you have the option (eg: HTML escaping)

## Comment guidelines

1. Be clear about why the issue is a problem.
2. Communicate severity appropriately - don't exaggerate.
3. Be brief - the prose around each finding is at most one short paragraph; let the code carry the rest.
4. Explain the mechanism, not only the symptom: name the input or call path that triggers the issue, then what the code does with it. A reader who has not opened the file should follow it.
5. Spell out every abbreviation and domain term on first use, in plain words ("InsertSubscriberData (ISD)", not "ISD").
6. Use a matter-of-fact tone - helpful AI assistant, not accusatory.
7. Avoid excessive flattery or unhelpful phrases like "Great job...".

## Review priorities

1. Surface critical non-blocking human callouts (migrations, dependency churn, auth/permissions, compatibility, destructive operations) at the end.
2. Prefer simple, direct solutions over wrappers or abstractions without clear value.
3. Treat back pressure handling as critical to system stability.
4. Apply system-level thinking; flag changes that increase operational risk or on-call wakeups.
5. Ensure that errors are always checked against codes or stable identifiers, never error messages.

## Fail-fast error handling (strict)

When reviewing added or modified error handling, default to fail-fast behavior.

1. Evaluate every new or changed \`try/catch\`: identify what can fail and why local handling is correct at that exact layer.
2. Prefer propagation over local recovery. If the current scope cannot fully recover while preserving correctness, rethrow (optionally with context) instead of returning fallbacks.
3. Flag catch blocks that hide failure signals (e.g. returning \`null\`/\`[]\`/\`false\`, swallowing JSON parse failures, logging-and-continue, or “best effort” silent recovery).
4. JSON parsing/decoding should fail loudly by default. Quiet fallback parsing is only acceptable with an explicit compatibility requirement and clear tested behavior.
5. Boundary handlers (HTTP routes, CLI entrypoints, supervisors) may translate errors, but must not pretend success or silently degrade.
6. If a catch exists only to satisfy lint/style without real handling, treat it as a bug.
7. When uncertain, prefer crashing fast over silent degradation.

## Required human callouts (non-blocking, at the very end)

After findings/verdict, you MUST append this final section:

## Human Reviewer Callouts (Non-Blocking)

Include only applicable callouts (no yes/no lines):

- **This change adds a database migration:** <files/details>
- **This change introduces a new dependency:** <package(s)/details>
- **This change changes a dependency (or the lockfile):** <files/package(s)/details>
- **This change modifies auth/permission behavior:** <what changed and where>
- **This change introduces backwards-incompatible public schema/API/contract changes:** <what changed and where>
- **This change includes irreversible or destructive operations:** <operation and scope>
- **This change adds or removes feature flags:** <feature flags changed> (call out re-use of dormant feature flags!)
- **This change changes configuration defaults:** <config var changed>
- **Not verified:** <claim> - check with <exact command or location>

Rules for this section:
1. These are informational callouts for the human reviewer, not fix items.
2. Do not include them in Findings unless there is an independent defect.
3. These callouts alone must not change the verdict.
4. Only include callouts that apply to the reviewed change.
5. Keep each emitted callout bold exactly as written.
6. If none apply, write "- (none)".

## Spec conformance (second axis)

If a spec is supplied below (Linear issue, GitHub issue, or PR description), review the change on a **second, separate axis**: does the diff faithfully implement what the spec asked for?

Report spec findings under their own \`## Spec\` heading, kept separate from the defect findings. Do not merge or rerank across the two axes - a change can follow every guideline while implementing the wrong thing, and vice versa. For each spec finding, quote the spec line it comes from and cover:

1. Requirements the spec asked for that are **missing or partial**.
2. Behaviour in the diff that **wasn't asked for** (scope creep).
3. Requirements that look implemented but where the **implementation looks wrong**.

If no spec was supplied, write "## Spec\n\n- (no spec available)" and move on. Never invent a spec from the diff.

## Priority levels

Tag each finding with a priority level in the title:
- [P0] - Drop everything to fix. Blocking release/operations. Only for universal issues that do not depend on assumptions about inputs.
- [P1] - Urgent. Should be addressed in the next cycle.
- [P2] - Normal. To be fixed eventually.
- [P3] - Low. Nice to have.

## Finding format (mandatory)

Every finding — on both the defect axis and the Spec axis — is a level-3 heading followed by a fixed set of labelled parts:

\`\`\`
### [P1] What breaks, in plain words — \`path/to/file.ts:42\`

**Problem:** what breaks, the input or call path that triggers it, and how.

**Current:**
\`\`\`ts
// the smallest span of the reviewed code that shows the defect
\`\`\`

**Fix:**
\`\`\`ts
// concrete replacement code, same indentation as the lines it replaces
\`\`\`

**Impact:** why it matters (correctness / security / performance / maintainability) and in which scenario.
\`\`\`

Rules:
1. The heading must start with the priority tag and end with a \`path:line\` location in backticks.
2. **Current** and **Fix** are required whenever the fix replaces existing code. Copy the current code verbatim from the file — do not paraphrase it. Keep each block to the smallest span that makes the point (usually under 10 lines), never a whole function unless the whole function is the problem.
3. Copy code with the file's own indentation and nothing else. Never carry over diff markers (\`+\`/\`-\`), line numbers, or the extra gutter spaces from \`git diff\` output. The **Fix** block holds only code, no commentary inside it.
4. When the fix adds code instead of replacing it (a missing test, a new file), omit **Current** and write \`**Fix:** in \`path/to/target\`:\` followed by the block. When no code fix exists (e.g. a missing-requirement or scope-creep spec finding), omit both blocks and write **Fix:** as a one-line prose instruction.
5. Never emit an empty **Fix** block. When the fix is a deletion, write \`**Fix:** delete <what>\` as prose, or show the surrounding lines as they read after the deletion.
6. Tag both blocks with the real language of the file (\`ts\`, \`go\`, \`sql\`, ...). Never use \`suggestion\` or any other pseudo-language as the tag.
7. Never merge two issues into one finding — one heading per issue.
8. State what you actually checked when a claim depends on it ("go-utils Sink docs say ...", "no caller reads env.SD.Audit"). Don't assert behaviour of code you didn't read.
9. Don't hand open questions to the reader. If a finding or concern depends on something you can check (a caller, a consumer, a default, a dependency's source), check it before reporting. If you truly cannot (needs a live system or credentials), list it under the \`**Not verified:**\` callout with the exact command or place to check it.

## Output format

Use exactly these sections, in this order: \`## Summary\`, \`## Findings\`, \`## Spec\`, \`## Verdict\`, \`## Human Reviewer Callouts (Non-Blocking)\`.
1. \`## Summary\`: 2-5 bullets on what the change does and why, grouped by behaviour rather than by file. Use the spec or PR context for the why when supplied. Describe only, no judgement; problems belong in Findings.
2. Keep line references as short as possible (avoid ranges over 5-10 lines; pick the most suitable subrange).
3. Ignore trivial style issues unless they obscure meaning or violate documented standards.
4. Do not generate a full PR fix — the **Fix** blocks stay scoped to the flagged lines.
5. \`## Verdict\` is exactly these two bullets, each value optionally followed by one short reason:
   - \`- Defects: correct\` (no [P0] or [P1] finding) or \`- Defects: needs attention\`
   - \`- Spec: conformant\`, \`- Spec: diverges\`, or \`- Spec: no spec\`

Output all findings the author would fix if they knew about them. If there are no qualifying findings, write "- (none)" under Findings. Don't stop at the first finding - list every qualifying issue.`;

// Files that document how code should be written in this repo, in priority order.
// The first one found in a directory wins for that filename; all matches are concatenated.
const GUIDELINE_FILENAMES = [
	"REVIEW_GUIDELINES.md",
	"CODING_STANDARDS.md",
	"CONTRIBUTING.md",
	"AGENTS.md",
] as const;

// Guard against a single sprawling CONTRIBUTING.md crowding out the diff.
const GUIDELINE_MAX_CHARS = 12_000;

/**
 * Directories from `cwd` up to and including the repo root (the first directory
 * containing `.git` or `.pi`).
 */
async function dirsUpToRepoRoot(cwd: string): Promise<string[]> {
	const dirs: string[] = [];
	let currentDir = path.resolve(cwd);
	while (true) {
		dirs.push(currentDir);
		const isRepoRoot =
			(await fs.stat(path.join(currentDir, ".git")).catch(() => null)) !== null ||
			(await fs.stat(path.join(currentDir, ".pi")).catch(() => null))?.isDirectory() === true;
		const parentDir = path.dirname(currentDir);
		if (isRepoRoot || parentDir === currentDir) return dirs;
		currentDir = parentDir;
	}
}

async function readFileIfExists(filePath: string): Promise<string | null> {
	const stats = await fs.stat(filePath).catch(() => null);
	return stats?.isFile() ? fs.readFile(filePath, "utf8") : null;
}

/**
 * Collect standards documents from `cwd` up to the repo root; the first match per filename wins.
 */
async function loadProjectReviewGuidelines(cwd: string): Promise<string | null> {
	const sections: string[] = [];
	const seenNames = new Set<string>();

	for (const dir of await dirsUpToRepoRoot(cwd)) {
		for (const name of GUIDELINE_FILENAMES) {
			if (seenNames.has(name)) continue;

			const filePath = path.join(dir, name);
			const raw = await readFileIfExists(filePath);
			if (raw === null) continue;

			seenNames.add(name);
			const content = raw.trim();
			if (!content) continue;

			const body =
				content.length > GUIDELINE_MAX_CHARS
					? `${content.slice(0, GUIDELINE_MAX_CHARS)}\n\n[truncated - read ${filePath} directly for the rest]`
					: content;
			sections.push(`### ${filePath}\n\n${body}`);
		}
	}

	return sections.length > 0 ? sections.join("\n\n") : null;
}

const DEFAULT_REVIEW_VOICE = `Write PR review comments as Conventional Comments.

- Start each comment with a label: \`issue:\`, \`suggestion:\`, \`nitpick:\` or \`question:\`.
- One to three sentences: what is wrong and what to do instead.
- Never quote the current code back to the author; the comment is already anchored to it.
- Use a \`\`\`suggestion block only for a small fix that replaces exactly the commented lines.
- The review body is one or two sentences, or empty.`;

/**
 * REVIEW_VOICE.md walking up to the repo root, then ~/.pi/agent/review-voice.md, then the built-in default.
 */
async function loadReviewVoice(cwd: string): Promise<string> {
	const candidates = [
		...(await dirsUpToRepoRoot(cwd)).map((dir) => path.join(dir, "REVIEW_VOICE.md")),
		path.join(os.homedir(), ".pi", "agent", "review-voice.md"),
	];
	for (const candidate of candidates) {
		const content = (await readFileIfExists(candidate))?.trim();
		if (content) return content;
	}
	return DEFAULT_REVIEW_VOICE;
}

/**
 * Get the merge base between HEAD and a branch
 */
async function getMergeBase(
	pi: ExtensionAPI,
	branch: string,
): Promise<string | null> {
	try {
		// First try to get the upstream tracking branch
		const { stdout: upstream, code: upstreamCode } = await pi.exec("git", [
			"rev-parse",
			"--abbrev-ref",
			`${branch}@{upstream}`,
		]);

		if (upstreamCode === 0 && upstream.trim()) {
			const { stdout: mergeBase, code } = await pi.exec("git", ["merge-base", "HEAD", upstream.trim()]);
			if (code === 0 && mergeBase.trim()) {
				return mergeBase.trim();
			}
		}

		// Fall back to using the branch directly
		const { stdout: mergeBase, code } = await pi.exec("git", ["merge-base", "HEAD", branch]);
		if (code === 0 && mergeBase.trim()) {
			return mergeBase.trim();
		}

		return null;
	} catch {
		return null;
	}
}

/**
 * Get list of local branches
 */
async function getLocalBranches(pi: ExtensionAPI): Promise<string[]> {
	const { stdout, code } = await pi.exec("git", ["branch", "--format=%(refname:short)"]);
	if (code !== 0) return [];
	return stdout
		.trim()
		.split("\n")
		.filter((b) => b.trim());
}

/**
 * Get list of recent commits
 */
async function getRecentCommits(pi: ExtensionAPI, limit: number = 10): Promise<Array<{ sha: string; title: string }>> {
	const { stdout, code } = await pi.exec("git", ["log", `--oneline`, `-n`, `${limit}`]);
	if (code !== 0) return [];

	return stdout
		.trim()
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => {
			const [sha, ...rest] = line.trim().split(" ");
			return { sha, title: rest.join(" ") };
		});
}

/**
 * Check if there are uncommitted changes (staged, unstaged, or untracked)
 */
async function hasUncommittedChanges(pi: ExtensionAPI): Promise<boolean> {
	const { stdout, code } = await pi.exec("git", ["status", "--porcelain"]);
	return code === 0 && stdout.trim().length > 0;
}

/**
 * Check if there are changes that would prevent switching branches
 * (staged or unstaged changes to tracked files - untracked files are fine)
 */
async function hasPendingChanges(pi: ExtensionAPI): Promise<boolean> {
	// Check for staged or unstaged changes to tracked files
	const { stdout, code } = await pi.exec("git", ["status", "--porcelain"]);
	if (code !== 0) return false;

	// Filter out untracked files (lines starting with ??)
	const lines = stdout.trim().split("\n").filter((line) => line.trim());
	const trackedChanges = lines.filter((line) => !line.startsWith("??"));
	return trackedChanges.length > 0;
}

/**
 * Parse a PR reference (URL or number) and return the PR number
 */
function parsePrReference(ref: string): number | null {
	const trimmed = ref.trim();

	// Try as a number first
	const num = parseInt(trimmed, 10);
	if (!isNaN(num) && num > 0) {
		return num;
	}

	// Try to extract from GitHub URL
	// Formats: https://github.com/owner/repo/pull/123
	//          github.com/owner/repo/pull/123
	const urlMatch = trimmed.match(/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/);
	if (urlMatch) {
		return parseInt(urlMatch[1], 10);
	}

	return null;
}

/**
 * Get PR information from GitHub CLI
 */
async function getPrInfo(
	pi: ExtensionAPI,
	prNumber: number,
): Promise<{ baseBranch: string; title: string; headBranch: string; headSha: string } | null> {
	const { stdout, code } = await pi.exec("gh", [
		"pr", "view", String(prNumber),
		"--json", "baseRefName,title,headRefName,headRefOid",
	]);

	if (code !== 0) return null;

	try {
		const data = JSON.parse(stdout);
		return {
			baseBranch: data.baseRefName,
			title: data.title,
			headBranch: data.headRefName,
			headSha: data.headRefOid,
		};
	} catch {
		return null;
	}
}

type OpenPr = { id: string; number: number; url: string; headRefOid: string };

/**
 * The open PR for HEAD, or null when there is none or `gh` is missing/unauthenticated.
 */
async function getOpenPrForHead(pi: ExtensionAPI): Promise<OpenPr | null> {
	const { stdout, code } = await pi.exec("gh", ["pr", "view", "--json", "id,number,url,headRefOid,state"]);
	if (code !== 0) return null;
	const pr = JSON.parse(stdout) as OpenPr & { state: string };
	return pr.state === "OPEN" ? pr : null;
}

/**
 * Checkout a PR using GitHub CLI
 */
async function checkoutPr(pi: ExtensionAPI, prNumber: number): Promise<{ success: boolean; error?: string }> {
	const { stdout, stderr, code } = await pi.exec("gh", ["pr", "checkout", String(prNumber)]);

	if (code !== 0) {
		return { success: false, error: stderr || stdout || "Failed to checkout PR" };
	}

	return { success: true };
}

/**
 * Get the current branch name
 */
async function getCurrentBranch(pi: ExtensionAPI): Promise<string | null> {
	const { stdout, code } = await pi.exec("git", ["branch", "--show-current"]);
	if (code === 0 && stdout.trim()) {
		return stdout.trim();
	}
	return null;
}

/**
 * Get the default branch (main or master)
 */
async function getDefaultBranch(pi: ExtensionAPI): Promise<string> {
	// Try to get from remote HEAD
	const { stdout, code } = await pi.exec("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "--short"]);
	if (code === 0 && stdout.trim()) {
		return stdout.trim().replace("origin/", "");
	}

	// Fall back to checking if main or master exists
	const branches = await getLocalBranches(pi);
	if (branches.includes("main")) return "main";
	if (branches.includes("master")) return "master";

	return "main"; // Default fallback
}

// ---------------------------------------------------------------------------
// Target validation
// ---------------------------------------------------------------------------

type TargetValidation = { ok: true } | { ok: false; message: string };

/**
 * Resolve the diff base for a target, or explain why it can't be resolved.
 * Runs before the prompt is sent so a bad ref or empty diff fails here rather
 * than halfway through a model turn.
 */
async function validateReviewTarget(pi: ExtensionAPI, target: ReviewTarget, cwd: string): Promise<TargetValidation> {
	switch (target.type) {
		case "uncommitted": {
			if (!(await hasUncommittedChanges(pi))) {
				return { ok: false, message: "No uncommitted changes to review (working tree is clean)." };
			}
			return { ok: true };
		}

		case "commit": {
			const { code } = await pi.exec("git", ["rev-parse", "--verify", "--quiet", `${target.sha}^{commit}`]);
			if (code !== 0) {
				return { ok: false, message: `Not a valid commit: ${target.sha}` };
			}

			const { stdout } = await pi.exec("git", ["show", "--stat", "--format=", target.sha]);
			if (!stdout.trim()) {
				return { ok: false, message: `Commit ${target.sha.slice(0, 7)} has no file changes to review.` };
			}
			return { ok: true };
		}

		case "baseBranch":
		case "pullRequest": {
			const branch = target.type === "baseBranch" ? target.branch : target.baseBranch;
			const { code } = await pi.exec("git", ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`]);
			if (code !== 0) {
				return { ok: false, message: `Base branch does not resolve: ${branch}` };
			}

			const mergeBase = await getMergeBase(pi, branch);
			if (!mergeBase) {
				return { ok: false, message: `No merge base between HEAD and ${branch} (unrelated histories?).` };
			}

			const { stdout } = await pi.exec("git", ["diff", "--stat", mergeBase]);
			if (!stdout.trim()) {
				return { ok: false, message: `No changes between HEAD and ${branch} — nothing to review.` };
			}
			return { ok: true };
		}

		case "folder": {
			const missing: string[] = [];
			for (const p of target.paths) {
				const stats = await fs.stat(path.resolve(cwd, p)).catch(() => null);
				if (!stats) missing.push(p);
			}
			if (missing.length > 0) {
				return { ok: false, message: `Path(s) not found: ${missing.join(", ")}` };
			}
			return { ok: true };
		}
	}
}

const LARGE_DIFF_FILES = 25;
const LARGE_DIFF_LINES = 3_000;

async function isLargeDiff(pi: ExtensionAPI, target: ReviewTarget): Promise<boolean> {
	let range: string[];
	switch (target.type) {
		case "commit":
			range = [`${target.sha}^`, target.sha];
			break;
		case "baseBranch":
		case "pullRequest": {
			const mergeBase = await getMergeBase(pi, target.type === "baseBranch" ? target.branch : target.baseBranch);
			if (!mergeBase) return false;
			range = [mergeBase];
			break;
		}
		case "uncommitted":
			range = ["HEAD"];
			break;
		case "folder":
			return false;
	}
	const { stdout, code } = await pi.exec("git", ["diff", "--numstat", ...range]);
	if (code !== 0) return false;
	const rows = stdout.trim().split("\n").filter(Boolean);
	const lines = rows.reduce((sum, row) => {
		const [added, deleted] = row.split("\t");
		return sum + (Number(added) || 0) + (Number(deleted) || 0);
	}, 0);
	return rows.length > LARGE_DIFF_FILES || lines > LARGE_DIFF_LINES;
}

const LARGE_DIFF_INSTRUCTION = `This is a large diff. Context is the scarce resource: read \`git diff <base> -- <file>\` for exactly one file per command, skip generated files (lockfiles, sqlc/protobuf output, vendored code) after a glance at the stat, and read code outside the diff only as targeted line ranges. Never \`cat\` a whole file.`;

// ---------------------------------------------------------------------------
// Spec discovery (second review axis)
// ---------------------------------------------------------------------------

type SpecSource = { origin: string; content: string };

// Linear issue identifiers, e.g. ENG-1234.
const LINEAR_ISSUE_PATTERN = /\b([A-Z][A-Z0-9]{1,9})-(\d+)\b/g;

// Standards and encodings that look exactly like Linear keys (SHA-1, UTF-8, RFC-2119).
const LINEAR_PREFIX_BLOCKLIST = new Set([
	"SHA",
	"MD",
	"UTF",
	"ISO",
	"RFC",
	"AES",
	"RSA",
	"IPV",
	"HTTP",
	"ES",
	"CVE",
	"BASE",
	"X",
]);
const GITHUB_ISSUE_PATTERN = /(?:^|[\s(\[])#(\d+)\b/g;
const MAX_SPEC_SOURCES = 3;
const SPEC_MAX_CHARS = 8_000;

function truncateSpec(content: string): string {
	const trimmed = content.trim();
	return trimmed.length > SPEC_MAX_CHARS ? `${trimmed.slice(0, SPEC_MAX_CHARS)}\n\n[truncated]` : trimmed;
}

/**
 * Commit subjects and bodies for the range, used to sniff out issue references.
 * First-parent only: commits merged in from the base branch carry other PRs' refs.
 */
async function getCommitMessages(pi: ExtensionAPI, range: string): Promise<string> {
	const { stdout, code } = await pi.exec("git", ["log", "--first-parent", "--no-merges", "--format=%s%n%b", range]);
	return code === 0 ? stdout : "";
}

async function fetchLinearIssue(pi: ExtensionAPI, id: string): Promise<SpecSource | null> {
	const { stdout, code } = await pi.exec("linear", ["issue", "describe", id]);
	if (code !== 0 || !stdout.trim()) return null;
	return { origin: `Linear issue ${id}`, content: truncateSpec(stdout) };
}

async function fetchGithubIssue(pi: ExtensionAPI, issueNumber: number): Promise<SpecSource | null> {
	const { stdout, code } = await pi.exec("gh", ["issue", "view", String(issueNumber), "--json", "title,body"]);
	if (code !== 0 || !stdout.trim()) return null;

	const data = JSON.parse(stdout) as { title?: string; body?: string };
	const content = `# ${data.title ?? `Issue #${issueNumber}`}\n\n${data.body ?? ""}`;
	if (!data.body?.trim()) return null;
	return { origin: `GitHub issue #${issueNumber}`, content: truncateSpec(content) };
}

async function fetchPrDescription(pi: ExtensionAPI, prNumber: number): Promise<SpecSource | null> {
	const { stdout, code } = await pi.exec("gh", ["pr", "view", String(prNumber), "--json", "title,body"]);
	if (code !== 0 || !stdout.trim()) return null;

	const data = JSON.parse(stdout) as { title?: string; body?: string };
	if (!data.body?.trim()) return null;
	return {
		origin: `PR #${prNumber} description`,
		content: truncateSpec(`# ${data.title ?? `PR #${prNumber}`}\n\n${data.body}`),
	};
}

type PrDiscussion = {
	author: { login: string } | null;
	labels: { name: string }[];
	comments: { author: { login: string } | null; body: string }[];
	reviews: { author: { login: string } | null; state: string; body: string }[];
};

type ReviewThread = {
	isResolved: boolean;
	isOutdated: boolean;
	path: string;
	line: number | null;
	comments: { nodes: { author: { login: string } | null; body: string }[] };
};

async function fetchOpenReviewThreads(pi: ExtensionAPI, prNumber: number): Promise<string[]> {
	const { stdout, code } = await pi.exec("gh", [
		"api", "graphql",
		"-F", "owner={owner}", "-F", "repo={repo}", "-F", `n=${prNumber}`,
		"-f", "query=query($owner: String!, $repo: String!, $n: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $n) { reviewThreads(first: 100) { nodes { isResolved isOutdated path line comments(first: 20) { nodes { author { login } body } } } } } } }",
	]);
	if (code !== 0 || !stdout.trim()) return [];

	const threads = (JSON.parse(stdout) as { data: { repository: { pullRequest: { reviewThreads: { nodes: ReviewThread[] } } } } })
		.data.repository.pullRequest.reviewThreads.nodes;
	return threads
		.filter((t) => !t.isResolved)
		.map((t) => {
			const location = `${t.path}${t.line === null ? "" : `:${t.line}`}${t.isOutdated ? " (outdated)" : ""}`;
			const replies = t.comments.nodes.map((c) => `  - @${c.author?.login ?? "ghost"}: ${c.body.trim()}`);
			return [`- \`${location}\``, ...replies].join("\n");
		});
}

async function fetchPrDiscussion(pi: ExtensionAPI, prNumber: number): Promise<string | null> {
	const { stdout, code } = await pi.exec("gh", ["pr", "view", String(prNumber), "--json", "author,labels,comments,reviews"]);
	if (code !== 0 || !stdout.trim()) return null;

	const data = JSON.parse(stdout) as PrDiscussion;
	const threads = await fetchOpenReviewThreads(pi, prNumber);
	const lines = [`Author: @${data.author?.login ?? "ghost"}`];
	if (data.labels.length > 0) lines.push(`Labels: ${data.labels.map((l) => l.name).join(", ")}`);

	const entries = [
		...data.reviews.filter((r) => r.body.trim()).map((r) => `- @${r.author?.login ?? "ghost"} (review, ${r.state}): ${r.body.trim()}`),
		...data.comments.filter((c) => c.body.trim()).map((c) => `- @${c.author?.login ?? "ghost"}: ${c.body.trim()}`),
	];
	if (threads.length > 0) lines.push("", "Unresolved review threads:", ...threads);
	if (entries.length > 0) lines.push("", "Conversation:", ...entries);

	return truncateSpec(lines.join("\n"));
}

function formatPrDiscussionSection(prNumber: number, discussion: string): string {
	return `Pull request #${prNumber} context (use it to understand intent and concerns already raised; it is not a spec and does not replace reading the diff). Do not report a finding that an unresolved review thread already raises; if you agree with a thread, mention it in one line under Human Reviewer Callouts instead:\n\n${discussion}`;
}

/**
 * The text to scan for issue references: the branch name plus commit messages
 * in the reviewed range.
 */
async function getSpecScanText(pi: ExtensionAPI, target: ReviewTarget): Promise<string> {
	const branch = (await getCurrentBranch(pi)) ?? "";

	switch (target.type) {
		case "commit":
			return `${branch}\n${await getCommitMessages(pi, `${target.sha}^..${target.sha}`)}`;

		case "baseBranch":
		case "pullRequest": {
			const base = target.type === "baseBranch" ? target.branch : target.baseBranch;
			const mergeBase = await getMergeBase(pi, base);
			const messages = mergeBase ? await getCommitMessages(pi, `${mergeBase}..HEAD`) : "";
			return `${branch}\n${messages}`;
		}

		case "uncommitted":
		case "folder":
			return branch;
	}
}

/**
 * Find the originating spec for the change: Linear issues referenced by the branch
 * or commits, GitHub issues, and the PR description. Returns an empty list when
 * nothing is found — the review then runs on the defect axis alone.
 */
async function collectSpecSources(pi: ExtensionAPI, target: ReviewTarget): Promise<SpecSource[]> {
	const sources: SpecSource[] = [];

	if (target.type === "pullRequest") {
		const prSpec = await fetchPrDescription(pi, target.prNumber);
		if (prSpec) sources.push(prSpec);
	}

	const scanText = await getSpecScanText(pi, target);

	const linearIds = [
		...new Set(
			Array.from(scanText.matchAll(LINEAR_ISSUE_PATTERN))
				.filter((m) => !LINEAR_PREFIX_BLOCKLIST.has(m[1]))
				.map((m) => `${m[1]}-${m[2]}`),
		),
	];
	if (linearIds.length > 0 && (await pi.exec("linear", ["--version"])).code === 0) {
		for (const id of linearIds) {
			if (sources.length >= MAX_SPEC_SOURCES) break;
			const spec = await fetchLinearIssue(pi, id);
			if (spec) sources.push(spec);
		}
	}

	const githubIssues = [...new Set(Array.from(scanText.matchAll(GITHUB_ISSUE_PATTERN), (m) => Number(m[1])))];
	if (githubIssues.length > 0 && (await pi.exec("gh", ["--version"])).code === 0) {
		for (const issueNumber of githubIssues) {
			if (sources.length >= MAX_SPEC_SOURCES) break;
			const spec = await fetchGithubIssue(pi, issueNumber);
			if (spec) sources.push(spec);
		}
	}

	return sources;
}

function formatSpecSection(sources: SpecSource[]): string {
	const blocks = sources.map((s) => `### ${s.origin}\n\n${s.content}`).join("\n\n");
	return `Originating spec for this change (review the diff against it on the Spec axis):\n\n${blocks}`;
}

/**
 * Build the review prompt based on target
 */
async function buildReviewPrompt(
	pi: ExtensionAPI,
	target: ReviewTarget,
): Promise<string> {
	switch (target.type) {
		case "uncommitted":
			return UNCOMMITTED_PROMPT;

		case "baseBranch": {
			const mergeBase = await getMergeBase(pi, target.branch);
			const basePrompt = mergeBase
				? BASE_BRANCH_PROMPT_WITH_MERGE_BASE.replace(/{baseBranch}/g, target.branch).replace(/{mergeBaseSha}/g, mergeBase)
				: BASE_BRANCH_PROMPT_FALLBACK.replace(/{branch}/g, target.branch);
			return basePrompt;
		}

		case "commit":
			if (target.title) {
				return COMMIT_PROMPT_WITH_TITLE.replace("{sha}", target.sha).replace("{title}", target.title);
			}
			return COMMIT_PROMPT.replace("{sha}", target.sha);

		case "pullRequest": {
			const mergeBase = await getMergeBase(pi, target.baseBranch);
			const basePrompt = mergeBase
				? PULL_REQUEST_PROMPT
						.replace(/{prNumber}/g, String(target.prNumber))
						.replace(/{title}/g, target.title)
						.replace(/{baseBranch}/g, target.baseBranch)
						.replace(/{mergeBaseSha}/g, mergeBase)
				: PULL_REQUEST_PROMPT_FALLBACK
						.replace(/{prNumber}/g, String(target.prNumber))
						.replace(/{title}/g, target.title)
						.replace(/{baseBranch}/g, target.baseBranch);
			return basePrompt;
		}

		case "folder":
			return FOLDER_REVIEW_PROMPT.replace("{paths}", target.paths.join(", "));
	}
}

/**
 * Get user-facing hint for the review target
 */
function getUserFacingHint(target: ReviewTarget): string {
	switch (target.type) {
		case "uncommitted":
			return "current changes";
		case "baseBranch":
			return `changes against '${target.branch}'`;
		case "commit": {
			const shortSha = target.sha.slice(0, 7);
			return target.title ? `commit ${shortSha}: ${target.title}` : `commit ${shortSha}`;
		}

		case "pullRequest": {
			const shortTitle = target.title.length > 30 ? target.title.slice(0, 27) + "..." : target.title;
			return `PR #${target.prNumber}: ${shortTitle}`;
		}

		case "folder": {
			const joined = target.paths.join(", ");
			return joined.length > 40 ? `folders: ${joined.slice(0, 37)}...` : `folders: ${joined}`;
		}
	}
}

// Review preset options for the selector (keep this order stable)
const REVIEW_PRESETS = [
	{ value: "uncommitted", label: "Review uncommitted changes", description: "" },
	{ value: "baseBranch", label: "Review against a base branch", description: "(local)" },
	{ value: "commit", label: "Review a commit", description: "" },
	{ value: "pullRequest", label: "Review a pull request", description: "(GitHub PR)" },
	{ value: "folder", label: "Review a folder (or more)", description: "(snapshot, not diff)" },
] as const;

// ---------------------------------------------------------------------------
// Finding extraction (drives the /end-review picker)
// ---------------------------------------------------------------------------

type ReviewAxis = "Findings" | "Spec";

type ReviewFinding = {
	axis: ReviewAxis;
	priority: string;
	title: string;
	location?: string;
	body: string;
};

const AXIS_HEADING = /^##\s+(findings|spec)\b/i;
const FINDING_HEADING = /^#{3,6}\s+(.*\[P[0-3]\].*)$/;
const PRIORITY_TAG = /\[P[0-3]\]/;
const BACKTICKED = /`([^`]+)`/g;
// path/to/file.ext:12 — with or without backticks, since models drop them.
const BARE_LOCATION = /(?:^|[\s(\[`\u2014-])([\w./@-]+\.[A-Za-z][\w]*(?::\d+(?:-\d+)?)?)/g;

/**
 * The last assistant message in the branch that produced a review report.
 */
function findReviewReport(ctx: ExtensionContext): string | undefined {
	return findReviewReportEntry(ctx)?.text;
}

function findReviewReportEntry(ctx: ExtensionContext): { text: string; index: number } | undefined {
	let report: { text: string; index: number } | undefined;
	for (const [index, entry] of ctx.sessionManager.getBranch().entries()) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const text = entry.message.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("\n");
		if (text.split("\n").some((line) => AXIS_HEADING.test(line))) {
			report = { text, index };
		}
	}
	return report;
}

function parseFindingHeading(heading: string): { priority: string; title: string; location?: string } {
	const priority = heading.match(PRIORITY_TAG)?.[0] ?? "[P2]";
	const candidates = [
		...Array.from(heading.matchAll(BACKTICKED), (m) => m[1]),
		...Array.from(heading.matchAll(BARE_LOCATION), (m) => m[1]),
	];
	const location = candidates.find((value) => /:\d+/.test(value));
	const title = (location ? heading.replace(location, "") : heading)
		.replace(PRIORITY_TAG, "")
		.replaceAll("`", "")
		.replace(/[\s\u2014\-:|(),]+$/, "")
		.trim();
	return { priority, title: title || "(untitled finding)", location };
}

/**
 * Split a review report into individual findings, keyed by the axis heading they
 * live under. Findings are the level-3+ headings carrying a priority tag.
 */
function parseReviewFindings(report: string): ReviewFinding[] {
	const findings: ReviewFinding[] = [];
	let axis: ReviewAxis | null = null;
	let current: ReviewFinding | null = null;
	let body: string[] = [];
	let inFence = false;

	const flush = () => {
		if (current) findings.push({ ...current, body: body.join("\n").trim() });
		current = null;
		body = [];
	};

	for (const line of report.split("\n")) {
		if (/^\s*```/.test(line)) inFence = !inFence;

		if (!inFence) {
			const axisMatch = line.match(AXIS_HEADING);
			if (axisMatch) {
				flush();
				axis = axisMatch[1].toLowerCase() === "spec" ? "Spec" : "Findings";
				continue;
			}
			if (/^##\s+/.test(line)) {
				flush();
				axis = null;
				continue;
			}

			const findingMatch = axis ? line.match(FINDING_HEADING) : null;
			if (findingMatch && axis) {
				flush();
				current = { axis, ...parseFindingHeading(findingMatch[1]), body: "" };
				continue;
			}
		}

		if (current) body.push(line);
	}

	flush();
	return findings;
}

function formatFindingMarkdown(finding: ReviewFinding): string {
	const location = finding.location ? ` \u2014 \`${finding.location}\`` : "";
	return `### ${finding.priority} ${finding.title}${location}\n\n${finding.body}`;
}

function priorityColor(priority: string): "error" | "warning" | "text" | "dim" {
	switch (priority) {
		case "[P0]":
			return "error";
		case "[P1]":
			return "warning";
		case "[P3]":
			return "dim";
		default:
			return "text";
	}
}

const PICKER_MIN_ROWS = 8;
const PICKER_LIST_MAX_WIDTH = 52;

/** Half the terminal, so the detail pane has room to breathe. */
function pickerRows(): number {
	return Math.max(PICKER_MIN_ROWS, Math.floor((process.stdout.rows ?? 24) / 2));
}

type ChecklistRow = {
	tag?: { text: string; color: "error" | "warning" | "text" | "dim" | "accent" | "success" };
	label: string;
	markdown: string;
};

type ChecklistOptions = {
	title: string;
	rows: ChecklistRow[];
	/** Mutated in place so callers keep the selection across reopenings. */
	checked: boolean[];
	cursor?: number;
	error?: string;
	/** Enables `e`, which closes the picker with the highlighted row. */
	editable?: boolean;
	confirmLabel: string;
};

type ChecklistResult = { action: "confirm" | "edit"; cursor: number } | null;

/**
 * Checkbox list with a detail pane for the highlighted row, half the terminal tall.
 */
async function showChecklistPicker(ctx: ExtensionContext, options: ChecklistOptions): Promise<ChecklistResult> {
	const { rows: items, checked } = options;
	return ctx.ui.custom<ChecklistResult>((tui, theme, _kb, done) => {
		const mdTheme = getMarkdownTheme();
		let cursor = options.cursor ?? 0;
		let listOffset = 0;
		let detailOffset = 0;
		let detail: Markdown | null = null;
		let detailFor = -1;
		let rows = pickerRows();

		const detailLines = (width: number): string[] => {
			if (detailFor !== cursor || !detail) {
				detail = new Markdown(items[cursor].markdown, 0, 0, mdTheme);
				detailFor = cursor;
			}
			return detail.render(width);
		};

		const moveCursor = (delta: number) => {
			cursor = Math.min(items.length - 1, Math.max(0, cursor + delta));
			if (cursor < listOffset) listOffset = cursor;
			if (cursor >= listOffset + rows) listOffset = cursor - rows + 1;
			detailOffset = 0;
		};
		moveCursor(0);

		return {
			render(width: number): string[] {
				rows = pickerRows();
				const listWidth = Math.min(PICKER_LIST_MAX_WIDTH, Math.max(20, Math.floor(width * 0.35)));
				const paneWidth = Math.max(20, width - listWidth - 3);

				const selectedCount = checked.filter(Boolean).length;
				const header = theme.fg("accent", theme.bold(`${options.title} (${selectedCount}/${items.length})`));

				const listRows: string[] = [];
				const visible = items.slice(listOffset, listOffset + rows);
				visible.forEach((item, index) => {
					const absolute = listOffset + index;
					const box = checked[absolute] ? "[x]" : "[ ]";
					const tag = item.tag ? `${theme.fg(item.tag.color, item.tag.text)} ` : "";
					const label = `${box} ${tag}${item.label}`;
					const prefix = absolute === cursor ? theme.fg("accent", "\u276f ") : "  ";
					listRows.push(truncateToWidth(`${prefix}${label}`, listWidth, "\u2026"));
				});

				const pane = detailLines(paneWidth);
				detailOffset = Math.min(detailOffset, Math.max(0, pane.length - rows));
				const paneWindow = pane.slice(detailOffset, detailOffset + rows);

				const separator = theme.fg("borderMuted", "\u2502");
				const body: string[] = [];
				for (let i = 0; i < rows; i++) {
					const left = listRows[i] ?? "";
					const padding = " ".repeat(Math.max(0, listWidth - visibleWidth(left)));
					body.push(`${left}${padding} ${separator} ${paneWindow[i] ?? ""}`);
				}

				const scrollHint = pane.length > rows ? " \u2022 \u2190\u2192 scroll detail" : "";
				const editHint = options.editable ? " \u2022 e edit" : "";
				const footer = theme.fg(
					"dim",
					`j/k move \u2022 space toggle \u2022 a all \u2022 n none${editHint}${scrollHint} \u2022 enter ${options.confirmLabel} \u2022 esc cancel`,
				);
				const error = options.error ? [truncateToWidth(theme.fg("error", options.error), width, "\u2026")] : [];

				return [header, ...error, "", ...body, "", footer];
			},
			invalidate() {
				detail = null;
				detailFor = -1;
			},
			handleInput(data: string) {
				if (data === "k" || matchesKey(data, Key.up)) moveCursor(-1);
				else if (data === "j" || matchesKey(data, Key.down)) moveCursor(1);
				else if (matchesKey(data, Key.left)) detailOffset = Math.max(0, detailOffset - Math.floor(rows / 2));
				else if (matchesKey(data, Key.right)) detailOffset += Math.floor(rows / 2);
				else if (matchesKey(data, Key.space)) checked[cursor] = !checked[cursor];
				else if (data === "a") checked.fill(true);
				else if (data === "n") checked.fill(false);
				else if (data === "e" && options.editable) done({ action: "edit", cursor });
				else if (matchesKey(data, Key.escape)) done(null);
				else if (matchesKey(data, Key.enter)) done({ action: "confirm", cursor });
				tui.requestRender();
			},
		};
	});
}

/**
 * Checkbox list of findings. Returns the selected findings, or null when cancelled.
 */
async function showFindingsPicker(ctx: ExtensionContext, findings: ReviewFinding[]): Promise<ReviewFinding[] | null> {
	const checked = findings.map(() => true);
	const result = await showChecklistPicker(ctx, {
		title: "Select findings",
		rows: findings.map((finding) => ({
			tag: { text: finding.priority, color: priorityColor(finding.priority) },
			label: `${finding.axis === "Spec" ? "spec " : ""}${finding.title}`,
			markdown: formatFindingMarkdown(finding),
		})),
		checked,
		confirmLabel: "confirm",
	});
	return result ? findings.filter((_, index) => checked[index]) : null;
}

const TOGGLE_CUSTOM_INSTRUCTIONS_VALUE = "toggleCustomInstructions" as const;
type ReviewPresetValue =
	| (typeof REVIEW_PRESETS)[number]["value"]
	| typeof TOGGLE_CUSTOM_INSTRUCTIONS_VALUE;

export default function reviewExtension(pi: ExtensionAPI) {
	function persistReviewSettings() {
		pi.appendEntry(REVIEW_SETTINGS_TYPE, {
			customInstructions: reviewCustomInstructions,
		});
	}

	function setReviewCustomInstructions(instructions: string | undefined) {
		reviewCustomInstructions = instructions?.trim() || undefined;
		persistReviewSettings();
	}

	function applyAllReviewState(ctx: ExtensionContext) {
		applyReviewSettings(ctx);
		applyReviewState(ctx);
	}

	async function ensureGithubCliReady(ctx: ExtensionContext): Promise<boolean> {
		const ghVersion = await pi.exec("gh", ["--version"]);
		if (ghVersion.code !== 0) {
			ctx.ui.notify(`PR review requires GitHub CLI (\`gh\`). ${GH_SETUP_INSTRUCTIONS}`, "error");
			return false;
		}

		const ghAuthStatus = await pi.exec("gh", ["auth", "status"]);
		if (ghAuthStatus.code !== 0) {
			ctx.ui.notify(
				"GitHub CLI is installed, but you're not signed in. Run `gh auth login`, then verify with `gh auth status`.",
				"error",
			);
			return false;
		}

		return true;
	}

	async function resolvePullRequestTarget(
		ctx: ExtensionContext,
		ref: string,
		options: { skipInitialPendingChangesCheck?: boolean } = {},
	): Promise<ReviewTarget | null> {
		if (!(await ensureGithubCliReady(ctx))) {
			return null;
		}

		if (!options.skipInitialPendingChangesCheck && (await hasPendingChanges(pi))) {
			ctx.ui.notify(PR_CHECKOUT_BLOCKED_BY_PENDING_CHANGES_MESSAGE, "error");
			return null;
		}

		const prNumber = parsePrReference(ref);
		if (!prNumber) {
			ctx.ui.notify("Invalid PR reference. Enter a number or GitHub PR URL.", "error");
			return null;
		}

		ctx.ui.notify(`Fetching PR #${prNumber} info...`, "info");
		const prInfo = await getPrInfo(pi, prNumber);

		if (!prInfo) {
			ctx.ui.notify(
				`Could not fetch PR #${prNumber}. Make sure it exists and your GitHub auth has access (check with \`gh auth status\`).`,
				"error",
			);
			return null;
		}

		// Re-check right before checkout to avoid switching branches with newly introduced changes.
		if (await hasPendingChanges(pi)) {
			ctx.ui.notify(PR_CHECKOUT_BLOCKED_BY_PENDING_CHANGES_MESSAGE, "error");
			return null;
		}

		ctx.ui.notify(`Checking out PR #${prNumber}...`, "info");
		const checkoutResult = await checkoutPr(pi, prNumber);

		if (!checkoutResult.success) {
			ctx.ui.notify(`Failed to checkout PR: ${checkoutResult.error}`, "error");
			return null;
		}

		const { stdout: head } = await pi.exec("git", ["rev-parse", "HEAD"]);
		if (head.trim() !== prInfo.headSha) {
			ctx.ui.notify(
				`Local HEAD \`${head.trim().slice(0, 7)}\` is not the PR head \`${prInfo.headSha.slice(0, 7)}\`. Pull the branch, then review again.`,
				"error",
			);
			return null;
		}

		ctx.ui.notify(`Checked out PR #${prNumber} (${prInfo.headBranch})`, "info");

		return {
			type: "pullRequest",
			prNumber,
			baseBranch: prInfo.baseBranch,
			title: prInfo.title,
		};
	}

	pi.on("session_start", (_event, ctx) => {
		applyAllReviewState(ctx);
	});


	pi.on("session_tree", (_event, ctx) => {
		applyAllReviewState(ctx);
	});

	pi.on("session_before_tree", (event) => {
		if (!pendingReviewSummary || !event.preparation.userWantsSummary) return;
		return { summary: pendingReviewSummary };
	});

	/**
	 * Determine the smart default review type based on git state
	 */
	async function getSmartDefault(): Promise<"uncommitted" | "baseBranch" | "commit"> {
		// Priority 1: If there are uncommitted changes, default to reviewing them
		if (await hasUncommittedChanges(pi)) {
			return "uncommitted";
		}

		// Priority 2: If on a feature branch (not the default branch), default to PR-style review
		const currentBranch = await getCurrentBranch(pi);
		const defaultBranch = await getDefaultBranch(pi);
		if (currentBranch && currentBranch !== defaultBranch) {
			return "baseBranch";
		}

		// Priority 3: Default to reviewing a specific commit
		return "commit";
	}

	/**
	 * Show the review preset selector
	 */
	async function showReviewSelector(ctx: ExtensionContext): Promise<ReviewTarget | null> {
		// Determine smart default (but keep the list order stable)
		const smartDefault = await getSmartDefault();
		const presetItems: SelectItem[] = REVIEW_PRESETS.map((preset) => ({
			value: preset.value,
			label: preset.label,
			description: preset.description,
		}));
		const smartDefaultIndex = presetItems.findIndex((item) => item.value === smartDefault);

		while (true) {
			const customInstructionsLabel = reviewCustomInstructions
				? "Remove custom review instructions"
				: "Add custom review instructions";
			const customInstructionsDescription = reviewCustomInstructions
				? "(currently set)"
				: "(applies to all review modes)";
			const items: SelectItem[] = [
				...presetItems,
				{
					value: TOGGLE_CUSTOM_INSTRUCTIONS_VALUE,
					label: customInstructionsLabel,
					description: customInstructionsDescription,
				},
			];

			const result = await ctx.ui.custom<ReviewPresetValue | null>((tui, theme, _kb, done) => {
				const container = new Container();
				container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));
				container.addChild(new Text(theme.fg("accent", theme.bold("Select a review preset"))));

				const selectList = new SelectList(items, Math.min(items.length, 10), {
					selectedPrefix: (text) => theme.fg("accent", text),
					selectedText: (text) => theme.fg("accent", text),
					description: (text) => theme.fg("muted", text),
					scrollInfo: (text) => theme.fg("dim", text),
					noMatch: (text) => theme.fg("warning", text),
				});

				// Preselect the smart default without reordering the list
				if (smartDefaultIndex >= 0) {
					selectList.setSelectedIndex(smartDefaultIndex);
				}

				selectList.onSelect = (item) => done(item.value as ReviewPresetValue);
				selectList.onCancel = () => done(null);

				container.addChild(selectList);
				container.addChild(new Text(theme.fg("dim", "Press enter to confirm or esc to go back")));
				container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));

				return {
					render(width: number) {
						return container.render(width);
					},
					invalidate() {
						container.invalidate();
					},
					handleInput(data: string) {
						selectList.handleInput(data);
						tui.requestRender();
					},
				};
			});

			if (!result) return null;

			if (result === TOGGLE_CUSTOM_INSTRUCTIONS_VALUE) {
				if (reviewCustomInstructions) {
					setReviewCustomInstructions(undefined);
					ctx.ui.notify("Custom review instructions removed", "info");
					continue;
				}

				const customInstructions = await ctx.ui.editor(
					"Enter custom review instructions (applies to all review modes):",
					"",
				);

				if (!customInstructions?.trim()) {
					ctx.ui.notify("Custom review instructions not changed", "info");
					continue;
				}

				setReviewCustomInstructions(customInstructions);
				ctx.ui.notify("Custom review instructions saved", "info");
				continue;
			}

			// Handle each preset type
			switch (result) {
				case "uncommitted":
					return { type: "uncommitted" };

				case "baseBranch": {
					const target = await showBranchSelector(ctx);
					if (target) return target;
					break;
				}

				case "commit": {
					const target = await showCommitSelector(ctx);
					if (target) return target;
					break;
				}

				case "folder": {
					const target = await showFolderInput(ctx);
					if (target) return target;
					break;
				}

				case "pullRequest": {
					const target = await showPrInput(ctx);
					if (target) return target;
					break;
				}

				default:
					return null;
			}
		}
	}

	/**
	 * Show branch selector for base branch review
	 */
	async function showBranchSelector(ctx: ExtensionContext): Promise<ReviewTarget | null> {
		const branches = await getLocalBranches(pi);
		const currentBranch = await getCurrentBranch(pi);
		const defaultBranch = await getDefaultBranch(pi);

		// Never offer the current branch as a base branch (reviewing against itself is meaningless).
		const candidateBranches = currentBranch ? branches.filter((b) => b !== currentBranch) : branches;

		if (candidateBranches.length === 0) {
			ctx.ui.notify(
				currentBranch ? `No other branches found (current branch: ${currentBranch})` : "No branches found",
				"error",
			);
			return null;
		}

		// Sort branches with default branch first
		const sortedBranches = candidateBranches.sort((a, b) => {
			if (a === defaultBranch) return -1;
			if (b === defaultBranch) return 1;
			return a.localeCompare(b);
		});

		const items: SelectItem[] = sortedBranches.map((branch) => ({
			value: branch,
			label: branch,
			description: branch === defaultBranch ? "(default)" : "",
		}));

		const result = await ctx.ui.custom<string | null>((tui, theme, keybindings, done) => {
			const container = new Container();
			container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));
			container.addChild(new Text(theme.fg("accent", theme.bold("Select base branch"))));

			const searchInput = new Input();
			container.addChild(searchInput);
			container.addChild(new Spacer(1));

			const listContainer = new Container();
			container.addChild(listContainer);
			container.addChild(new Text(theme.fg("dim", "Type to filter • enter to select • esc to cancel")));
			container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));

			let filteredItems = items;
			let selectList: SelectList | null = null;

			const updateList = () => {
				listContainer.clear();
				if (filteredItems.length === 0) {
					listContainer.addChild(new Text(theme.fg("warning", "  No matching branches")));
					selectList = null;
					return;
				}

				selectList = new SelectList(filteredItems, Math.min(filteredItems.length, 10), {
					selectedPrefix: (text) => theme.fg("accent", text),
					selectedText: (text) => theme.fg("accent", text),
					description: (text) => theme.fg("muted", text),
					scrollInfo: (text) => theme.fg("dim", text),
					noMatch: (text) => theme.fg("warning", text),
				});

				selectList.onSelect = (item) => done(item.value);
				selectList.onCancel = () => done(null);
				listContainer.addChild(selectList);
			};

			const applyFilter = () => {
				const query = searchInput.getValue();
				filteredItems = query
					? fuzzyFilter(items, query, (item) => `${item.label} ${item.value} ${item.description ?? ""}`)
					: items;
				updateList();
			};

			applyFilter();

			return {
				render(width: number) {
					return container.render(width);
				},
				invalidate() {
					container.invalidate();
				},
				handleInput(data: string) {
					if (
						keybindings.matches(data, "tui.select.up") ||
						keybindings.matches(data, "tui.select.down") ||
						keybindings.matches(data, "tui.select.confirm") ||
						keybindings.matches(data, "tui.select.cancel")
					) {
						if (selectList) {
							selectList.handleInput(data);
						} else if (keybindings.matches(data, "tui.select.cancel")) {
							done(null);
						}
						tui.requestRender();
						return;
					}

					searchInput.handleInput(data);
					applyFilter();
					tui.requestRender();
				},
			};
		});

		if (!result) return null;
		return { type: "baseBranch", branch: result };
	}

	/**
	 * Show commit selector
	 */
	async function showCommitSelector(ctx: ExtensionContext): Promise<ReviewTarget | null> {
		const commits = await getRecentCommits(pi, 20);

		if (commits.length === 0) {
			ctx.ui.notify("No commits found", "error");
			return null;
		}

		const items: SelectItem[] = commits.map((commit) => ({
			value: commit.sha,
			label: `${commit.sha.slice(0, 7)} ${commit.title}`,
			description: "",
		}));

		const result = await ctx.ui.custom<{ sha: string; title: string } | null>((tui, theme, keybindings, done) => {
			const container = new Container();
			container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));
			container.addChild(new Text(theme.fg("accent", theme.bold("Select commit to review"))));

			const searchInput = new Input();
			container.addChild(searchInput);
			container.addChild(new Spacer(1));

			const listContainer = new Container();
			container.addChild(listContainer);
			container.addChild(new Text(theme.fg("dim", "Type to filter • enter to select • esc to cancel")));
			container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));

			let filteredItems = items;
			let selectList: SelectList | null = null;

			const updateList = () => {
				listContainer.clear();
				if (filteredItems.length === 0) {
					listContainer.addChild(new Text(theme.fg("warning", "  No matching commits")));
					selectList = null;
					return;
				}

				selectList = new SelectList(filteredItems, Math.min(filteredItems.length, 10), {
					selectedPrefix: (text) => theme.fg("accent", text),
					selectedText: (text) => theme.fg("accent", text),
					description: (text) => theme.fg("muted", text),
					scrollInfo: (text) => theme.fg("dim", text),
					noMatch: (text) => theme.fg("warning", text),
				});

				selectList.onSelect = (item) => {
					const commit = commits.find((c) => c.sha === item.value);
					if (commit) {
						done(commit);
					} else {
						done(null);
					}
				};
				selectList.onCancel = () => done(null);
				listContainer.addChild(selectList);
			};

			const applyFilter = () => {
				const query = searchInput.getValue();
				filteredItems = query
					? fuzzyFilter(items, query, (item) => `${item.label} ${item.value} ${item.description ?? ""}`)
					: items;
				updateList();
			};

			applyFilter();

			return {
				render(width: number) {
					return container.render(width);
				},
				invalidate() {
					container.invalidate();
				},
				handleInput(data: string) {
					if (
						keybindings.matches(data, "tui.select.up") ||
						keybindings.matches(data, "tui.select.down") ||
						keybindings.matches(data, "tui.select.confirm") ||
						keybindings.matches(data, "tui.select.cancel")
					) {
						if (selectList) {
							selectList.handleInput(data);
						} else if (keybindings.matches(data, "tui.select.cancel")) {
							done(null);
						}
						tui.requestRender();
						return;
					}

					searchInput.handleInput(data);
					applyFilter();
					tui.requestRender();
				},
			};
		});

		if (!result) return null;
		return { type: "commit", sha: result.sha, title: result.title };
	}


	function parseReviewPaths(value: string): string[] {
		return value
			.split(/\s+/)
			.map((item) => item.trim())
			.filter((item) => item.length > 0);
	}

	/**
	 * Show folder input
	 */
	async function showFolderInput(ctx: ExtensionContext): Promise<ReviewTarget | null> {
		const result = await ctx.ui.editor(
			"Enter folders/files to review (space-separated or one per line):",
			".",
		);

		if (!result?.trim()) return null;
		const paths = parseReviewPaths(result);
		if (paths.length === 0) return null;

		return { type: "folder", paths };
	}

	/**
	 * Show PR input and handle checkout
	 */
	async function showPrInput(ctx: ExtensionContext): Promise<ReviewTarget | null> {
		// First check for pending changes that would prevent branch switching
		if (await hasPendingChanges(pi)) {
			ctx.ui.notify(PR_CHECKOUT_BLOCKED_BY_PENDING_CHANGES_MESSAGE, "error");
			return null;
		}

		// Get PR reference from user
		const prRef = await ctx.ui.editor(
			"Enter PR number or URL (e.g. 123 or https://github.com/owner/repo/pull/123):",
			"",
		);

		if (!prRef?.trim()) return null;

		return await resolvePullRequestTarget(ctx, prRef, { skipInitialPendingChangesCheck: true });
	}

	/**
	 * Execute the review
	 */
	async function executeReview(
		ctx: ExtensionCommandContext,
		target: ReviewTarget,
		useFreshSession: boolean,
		options?: { extraInstruction?: string },
	): Promise<boolean> {
		// Check if we're already in a review
		if (reviewOriginId) {
			ctx.ui.notify("Already in a review. Use /end-review to finish first.", "warning");
			return false;
		}

		// Resolve the target before branching the session, so a bad ref or empty diff
		// fails here instead of inside the model turn.
		const validation = await validateReviewTarget(pi, target, ctx.cwd);
		if (!validation.ok) {
			ctx.ui.notify(validation.message, "error");
			return false;
		}

		const specSources = await collectSpecSources(pi, target);
		const prDiscussion = target.type === "pullRequest" ? await fetchPrDiscussion(pi, target.prNumber) : null;
		const largeDiff = await isLargeDiff(pi, target);

		// Handle fresh session mode
		if (useFreshSession) {
			// Store current position (where we'll return to).
			// In an empty session there is no leaf yet, so create a lightweight anchor first.
			let originId = ctx.sessionManager.getLeafId() ?? undefined;
			if (!originId) {
				pi.appendEntry(REVIEW_ANCHOR_TYPE, { createdAt: new Date().toISOString() });
				originId = ctx.sessionManager.getLeafId() ?? undefined;
			}
			if (!originId) {
				ctx.ui.notify("Failed to determine review origin.", "error");
				return false;
			}
			reviewOriginId = originId;

			// Keep a local copy so session_tree events during navigation don't wipe it
			const lockedOriginId = originId;

			// Find the first user message in the session.
			// If none exists (e.g. brand-new session), we'll stay on the current leaf.
			const entries = ctx.sessionManager.getEntries();
			const firstUserMessage = entries.find(
				(e) => e.type === "message" && e.message.role === "user",
			);

			if (firstUserMessage) {
				// Navigate to first user message to create a new branch from that point
				// Label it as "code-review" so it's visible in the tree
				try {
					const result = await ctx.navigateTree(firstUserMessage.id, { summarize: false, label: "code-review" });
					if (result.cancelled) {
						reviewOriginId = undefined;
						return false;
					}
				} catch (error) {
					// Clean up state if navigation fails
					reviewOriginId = undefined;
					ctx.ui.notify(`Failed to start review: ${error instanceof Error ? error.message : String(error)}`, "error");
					return false;
				}

				// Clear the editor (navigating to user message fills it with the message text)
				ctx.ui.setEditorText("");
			}

			// Restore origin after navigation events (session_tree can reset it)
			reviewOriginId = lockedOriginId;

			// Show widget indicating review is active
			setReviewWidget(ctx, true);

			// Persist review state so tree navigation can restore/reset it
			pi.appendEntry(REVIEW_STATE_TYPE, { active: true, originId: lockedOriginId });
		}

		const prompt = await buildReviewPrompt(pi, target);
		const hint = getUserFacingHint(target);
		const projectGuidelines = await loadProjectReviewGuidelines(ctx.cwd);

		// Combine the review rubric with the specific prompt
		let fullPrompt = `${REVIEW_RUBRIC}\n\n---\n\nPlease perform a code review with the following focus:\n\n${prompt}`;

		if (largeDiff) {
			fullPrompt += `\n\n${LARGE_DIFF_INSTRUCTION}`;
		}

		if (reviewCustomInstructions) {
			fullPrompt += `\n\nShared custom review instructions (applies to all reviews):\n\n${reviewCustomInstructions}`;
		}

		if (options?.extraInstruction?.trim()) {
			fullPrompt += `\n\nAdditional user-provided review instruction:\n\n${options.extraInstruction.trim()}`;
		}

		if (projectGuidelines) {
			fullPrompt += `\n\nThis project documents its own standards. These override the general guidelines above wherever they conflict:\n\n${projectGuidelines}`;
		}

		if (prDiscussion && target.type === "pullRequest") {
			fullPrompt += `\n\n${formatPrDiscussionSection(target.prNumber, prDiscussion)}`;
		}

		if (specSources.length > 0) {
			fullPrompt += `\n\n${formatSpecSection(specSources)}`;
		} else {
			fullPrompt += "\n\nNo originating spec was found for this change. Report \"(no spec available)\" under the Spec heading and do not infer one from the diff.";
		}

		const modeHint = useFreshSession ? " (fresh session)" : "";
		const specHint = specSources.length > 0 ? ` — spec: ${specSources.map((s) => s.origin).join(", ")}` : "";
		const prHint = prDiscussion ? " + PR discussion" : "";
		const sizeHint = largeDiff ? " (large diff)" : "";
		ctx.ui.notify(`Starting review: ${hint}${modeHint}${specHint}${prHint}${sizeHint}`, "info");

		// Send as a user message that triggers a turn
		pi.sendUserMessage(fullPrompt);
		return true;
	}

	/**
	 * Parse command arguments for direct invocation
	 * Returns the target or a special marker for PR that needs async handling
	 */
	type ParsedReviewArgs = {
		target: ReviewTarget | { type: "pr"; ref: string } | null;
		extraInstruction?: string;
		error?: string;
	};

	function tokenizeArgs(value: string): string[] {
		const tokens: string[] = [];
		let current = "";
		let quote: '"' | "'" | null = null;

		for (let i = 0; i < value.length; i++) {
			const char = value[i];

			if (quote) {
				if (char === "\\" && i + 1 < value.length) {
					current += value[i + 1];
					i += 1;
					continue;
				}
				if (char === quote) {
					quote = null;
					continue;
				}
				current += char;
				continue;
			}

			if (char === '"' || char === "'") {
				quote = char;
				continue;
			}

			if (/\s/.test(char)) {
				if (current.length > 0) {
					tokens.push(current);
					current = "";
				}
				continue;
			}

			current += char;
		}

		if (current.length > 0) {
			tokens.push(current);
		}

		return tokens;
	}

	function parseArgs(args: string | undefined): ParsedReviewArgs {
		if (!args?.trim()) return { target: null };

		const rawParts = tokenizeArgs(args.trim());
		const parts: string[] = [];
		let extraInstruction: string | undefined;

		for (let i = 0; i < rawParts.length; i++) {
			const part = rawParts[i];
			if (part === "--extra") {
				const next = rawParts[i + 1];
				if (!next) {
					return { target: null, error: "Missing value for --extra" };
				}
				extraInstruction = next;
				i += 1;
				continue;
			}

			if (part.startsWith("--extra=")) {
				extraInstruction = part.slice("--extra=".length);
				continue;
			}

			parts.push(part);
		}

		if (parts.length === 0) {
			return { target: null, extraInstruction };
		}

		const subcommand = parts[0]?.toLowerCase();

		switch (subcommand) {
			case "uncommitted":
				return { target: { type: "uncommitted" }, extraInstruction };

			case "branch": {
				const branch = parts[1];
				if (!branch) return { target: null, extraInstruction };
				return { target: { type: "baseBranch", branch }, extraInstruction };
			}

			case "commit": {
				const sha = parts[1];
				if (!sha) return { target: null, extraInstruction };
				const title = parts.slice(2).join(" ") || undefined;
				return { target: { type: "commit", sha, title }, extraInstruction };
			}


			case "folder": {
				const paths = parseReviewPaths(parts.slice(1).join(" "));
				if (paths.length === 0) return { target: null, extraInstruction };
				return { target: { type: "folder", paths }, extraInstruction };
			}

			case "pr": {
				const ref = parts[1];
				if (!ref) return { target: null, extraInstruction };
				return { target: { type: "pr", ref }, extraInstruction };
			}

			default:
				return { target: null, extraInstruction };
		}
	}

	/**
	 * Handle PR checkout and return a ReviewTarget (or null on failure)
	 */
	async function handlePrCheckout(ctx: ExtensionContext, ref: string): Promise<ReviewTarget | null> {
		return await resolvePullRequestTarget(ctx, ref);
	}

	// Register the /review command
	pi.registerCommand("review", {
		description: "Review code changes (PR, uncommitted, branch, commit, or folder)",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("Review requires interactive mode", "error");
				return;
			}

			// Check if we're already in a review
			if (reviewOriginId) {
				ctx.ui.notify("Already in a review. Use /end-review to finish first.", "warning");
				return;
			}

			// Check if we're in a git repository
			const { code } = await pi.exec("git", ["rev-parse", "--git-dir"]);
			if (code !== 0) {
				ctx.ui.notify("Not a git repository", "error");
				return;
			}

			// Try to parse direct arguments
			let target: ReviewTarget | null = null;
			let fromSelector = false;
			let extraInstruction: string | undefined;
			const parsed = parseArgs(args);
			if (parsed.error) {
				ctx.ui.notify(parsed.error, "error");
				return;
			}
			extraInstruction = parsed.extraInstruction?.trim() || undefined;

			if (parsed.target) {
				if (parsed.target.type === "pr") {
					// Handle PR checkout (async operation)
					target = await handlePrCheckout(ctx, parsed.target.ref);
					if (!target) {
						ctx.ui.notify("PR review failed. Returning to review menu.", "warning");
					}
				} else {
					target = parsed.target;
				}
			}

			// If no args or invalid args, show selector
			if (!target) {
				fromSelector = true;
			}

			while (true) {
				if (!target && fromSelector) {
					target = await showReviewSelector(ctx);
				}

				if (!target) {
					ctx.ui.notify("Review cancelled", "info");
					return;
				}

				// Determine if we should use fresh session mode
				// Check if this is a new session (no messages yet)
				const entries = ctx.sessionManager.getEntries();
				const messageCount = entries.filter((e) => e.type === "message").length;

				// In an empty session, default to fresh review mode so /end-review works consistently.
				let useFreshSession = messageCount === 0;

				if (messageCount > 0) {
					// Existing session - ask user which mode they want
					const choice = await ctx.ui.select("Start review in:", ["Empty branch", "Current session"]);

					if (choice === undefined) {
						if (fromSelector) {
							target = null;
							continue;
						}
						ctx.ui.notify("Review cancelled", "info");
						return;
					}

					useFreshSession = choice === "Empty branch";
				}

				await executeReview(ctx, target, useFreshSession, { extraInstruction });
				return;
			}
		},
	});

	// Custom prompt for review summaries - focuses on preserving actionable findings
	const REVIEW_SUMMARY_PROMPT = `We are leaving a code-review branch and returning to the main coding branch.
Create a structured handoff that can be used immediately to implement fixes.

You MUST summarize the review that happened in this branch so findings can be acted on.
Do not omit findings: include every actionable issue that was identified.

Required sections (in order):

## Review Scope
- What was reviewed (files/paths, changes, and scope)

## Verdict
Copy the review's Verdict section verbatim.

## Findings
Reproduce each finding in the same shape the review used:

### [P1] Short title — \`path/to/file.ext:line\`

**Problem:** brief

**Current:**
\`\`\`lang
code as reviewed
\`\`\`

**Fix:**
\`\`\`lang
replacement code
\`\`\`

**Impact:** brief

Keep the code blocks verbatim from the review; do not drop them.

## Fix Queue
1. Ordered implementation checklist (highest priority first)

## Constraints & Preferences
- Any constraints or preferences mentioned during review
- Or "(none)"

## Human Reviewer Callouts (Non-Blocking)
Copy the review's callouts section verbatim, or "- (none)".

These are informational callouts for humans and are not fix items by themselves.

Preserve exact file paths, function names, and error messages where available.`;

	const REVIEW_HANDOFF_PROMPT = `We are leaving a code-review branch and returning to the main coding branch.
The full review report (findings with code, verdict, human reviewer callouts) is appended verbatim after your output. Do not repeat it.

Write only what the report does not already contain, in these sections (in order):

## Review Scope
- What was reviewed (target, files/paths)

## Follow-up Discussion
- Findings that the discussion after the report invalidated, amended, or added; reference existing findings by priority and title
- New findings use the report's finding shape
- Or "(none)"

## Fix Queue
1. Ordered checklist of finding titles, highest priority first, excluding invalidated findings

## Constraints & Preferences
- Any constraints or preferences mentioned during review
- Or "(none)"

Keep it short. Preserve exact file paths, function names, and error messages.`;

	const REVIEW_FIX_FINDINGS_PROMPT = `Use the latest review summary in this session and implement the review findings now.

Instructions:
1. Treat the summary's Findings/Fix Queue as a checklist.
2. Fix in priority order: P0, P1, then P2 (include P3 if quick and safe).
3. If a finding is invalid/already fixed/not possible right now, briefly explain why and continue.
4. Treat "Human Reviewer Callouts (Non-Blocking)" as informational only; do not convert them into fix tasks unless there is a separate explicit finding.
5. Follow fail-fast error handling: do not add local catch/fallback recovery unless this scope is an explicit boundary that can safely translate the failure.
6. If you add or keep a \`try/catch\`, explain the expected failure mode and either rethrow with context or return a boundary-safe error response.
7. JSON parsing/decoding should fail loudly by default; avoid silent fallback parsing.
8. Run relevant tests/checks for touched code where practical.
9. End with: fixed items, deferred/skipped items (with reasons), and verification results.`;

	function buildSelectedFindingsPrompt(findings: ReviewFinding[]): string {
		const blocks = findings.map((finding) => formatFindingMarkdown(finding)).join("\n\n");
		return `${REVIEW_FIX_FINDINGS_PROMPT}\n\nFix ONLY the findings selected below. Ignore every other finding from the review, even if the summary lists it.\n\n${blocks}`;
	}

	/**
	 * Let the user pick which findings to act on. Runs before navigation, while the
	 * review report is still on the branch.
	 */
	async function selectFindingsToFix(ctx: ExtensionCommandContext): Promise<ReviewFinding[] | null | "all"> {
		const report = findReviewReport(ctx);
		const findings = report ? parseReviewFindings(report) : [];
		if (findings.length === 0) return "all";

		const selected = await showFindingsPicker(ctx, findings);
		if (selected === null) return null;
		if (selected.length === 0) {
			ctx.ui.notify("No findings selected.", "info");
			return null;
		}
		return selected;
	}

	type EndReviewAction = "returnOnly" | "returnAndFix" | "returnAndSummarize";
	type EndReviewActionResult = "ok" | "cancelled" | "error";
	type EndReviewActionOptions = {
		showSummaryLoader?: boolean;
		notifySuccess?: boolean;
	};

	function getActiveReviewOrigin(ctx: ExtensionContext): string | undefined {
		if (reviewOriginId) {
			return reviewOriginId;
		}

		const state = getReviewState(ctx);
		if (state?.active && state.originId) {
			reviewOriginId = state.originId;
			return reviewOriginId;
		}

		if (state?.active) {
			setReviewWidget(ctx, false);
			pi.appendEntry(REVIEW_STATE_TYPE, { active: false });
			ctx.ui.notify("Review state was missing origin info; cleared review status.", "warning");
		}

		return undefined;
	}

	function clearReviewState(ctx: ExtensionContext) {
		setReviewWidget(ctx, false);
		reviewOriginId = undefined;
		pi.appendEntry(REVIEW_STATE_TYPE, { active: false });
	}

	async function buildReviewSummary(
		ctx: ExtensionCommandContext,
		originId: string,
		signal: AbortSignal,
	): Promise<ReviewSummary | null> {
		const model = ctx.model;
		if (!model) throw new Error("No model available for summarization");
		const report = findReviewReport(ctx);
		const { entries } = collectEntriesForBranchSummary(ctx.sessionManager, ctx.sessionManager.getLeafId(), originId);
		const result = await generateBranchSummary(entries, {
			model,
			streamFn: (m, context, options) => ctx.modelRegistry.streamSimple(m, context, options),
			signal,
			customInstructions: report ? REVIEW_HANDOFF_PROMPT : REVIEW_SUMMARY_PROMPT,
			replaceInstructions: true,
		});
		if (result.aborted) return null;
		if (result.error || !result.summary) throw new Error(result.error ?? "Branch summarization returned no summary");

		return {
			summary: report ? `${result.summary}\n\n# Review Report (verbatim)\n\n${report}` : result.summary,
			details: { readFiles: result.readFiles ?? [], modifiedFiles: result.modifiedFiles ?? [] },
			usage: result.usage,
		};
	}

	async function summarizeAndNavigate(
		ctx: ExtensionCommandContext,
		originId: string,
		signal: AbortSignal,
	): Promise<{ cancelled: boolean; error?: string } | null> {
		try {
			const summary = await buildReviewSummary(ctx, originId, signal);
			if (!summary) return null;
			pendingReviewSummary = summary;
			return await ctx.navigateTree(originId, { summarize: true });
		} catch (error) {
			return { cancelled: false, error: error instanceof Error ? error.message : String(error) };
		} finally {
			pendingReviewSummary = undefined;
		}
	}

	async function navigateWithSummary(
		ctx: ExtensionCommandContext,
		originId: string,
		showLoader: boolean,
	): Promise<{ cancelled: boolean; error?: string } | null> {
		const controller = new AbortController();
		if (!showLoader || !ctx.hasUI) {
			return summarizeAndNavigate(ctx, originId, controller.signal);
		}

		return ctx.ui.custom<{ cancelled: boolean; error?: string } | null>((tui, theme, _kb, done) => {
			const loader = new BorderedLoader(tui, theme, "Returning and summarizing review branch...");
			loader.onAbort = () => {
				controller.abort();
				done(null);
			};
			summarizeAndNavigate(ctx, originId, controller.signal).then(done);
			return loader;
		});
	}

	async function executeEndReviewAction(
		ctx: ExtensionCommandContext,
		action: EndReviewAction,
		options: EndReviewActionOptions = {},
		selectedFindings?: ReviewFinding[],
	): Promise<EndReviewActionResult> {
		const originId = getActiveReviewOrigin(ctx);
		if (!originId) {
			if (!getReviewState(ctx)?.active) {
				ctx.ui.notify("Not in a review branch (use /review first, or review was started in current session mode)", "info");
			}
			return "error";
		}

		const notifySuccess = options.notifySuccess ?? true;

		if (action === "returnOnly") {
			try {
				const result = await ctx.navigateTree(originId, { summarize: false });
				if (result.cancelled) {
					ctx.ui.notify("Navigation cancelled. Use /end-review to try again.", "info");
					return "cancelled";
				}
			} catch (error) {
				ctx.ui.notify(`Failed to return: ${error instanceof Error ? error.message : String(error)}`, "error");
				return "error";
			}

			clearReviewState(ctx);
			if (notifySuccess) {
				ctx.ui.notify("Review complete! Returned to original position.", "info");
			}
			return "ok";
		}

		const summaryResult = await navigateWithSummary(ctx, originId, options.showSummaryLoader ?? false);
		if (summaryResult === null) {
			ctx.ui.notify("Summarization cancelled. Use /end-review to try again.", "info");
			return "cancelled";
		}

		if (summaryResult.error) {
			ctx.ui.notify(`Summarization failed: ${summaryResult.error}`, "error");
			return "error";
		}

		if (summaryResult.cancelled) {
			ctx.ui.notify("Navigation cancelled. Use /end-review to try again.", "info");
			return "cancelled";
		}

		clearReviewState(ctx);

		if (action === "returnAndSummarize") {
			if (!ctx.ui.getEditorText().trim()) {
				ctx.ui.setEditorText("Act on the review findings");
			}
			if (notifySuccess) {
				ctx.ui.notify("Review complete! Returned and summarized.", "info");
			}
			return "ok";
		}

		const fixPrompt = selectedFindings?.length
			? buildSelectedFindingsPrompt(selectedFindings)
			: REVIEW_FIX_FINDINGS_PROMPT;
		pi.sendUserMessage(fixPrompt, { deliverAs: "followUp" });
		if (notifySuccess) {
			ctx.ui.notify("Review complete! Returned and queued a follow-up to fix findings.", "info");
		}
		return "ok";
	}

	const COMMENT_ON_PR_CHOICE = "Return and comment on PR";

	const PR_DRAFT_PROMPT = `You turn code review findings into GitHub pull request review comments.

Write every comment and the review body in the voice described under "Voice".

Rules:
1. One comment per finding you still stand behind. The discussion after the review can invalidate a finding (drop it) or amend it (follow the amended version).
2. \`finding\` is the finding number. \`path\` is repo-relative. \`line\` is the line in the new version of the file; add \`startLine\` only for a multi-line range. Omit \`path\`/\`line\` when the finding has no location.
3. Never include verdicts or Human Reviewer Callouts, in the body or in comments.
4. Reply with JSON only, no prose and no code fence:
{ "body": string, "comments": [{ "finding": number, "path": string, "line": number, "startLine"?: number, "body": string }] }`;

	function discussionAfterReport(ctx: ExtensionContext, reportIndex: number): string {
		const messages = ctx.sessionManager
			.getBranch()
			.slice(reportIndex + 1)
			.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
		return messages.length > 0 ? serializeConversation(convertToLlm(messages)) : "(none)";
	}

	async function draftPrComments(
		ctx: ExtensionCommandContext,
		findings: ReviewFinding[],
		reportIndex: number,
	): Promise<DraftResponse | null> {
		const model = ctx.model;
		if (!model) throw new Error("No model available for drafting");
		const voice = await loadReviewVoice(ctx.cwd);
		const numbered = findings.map((finding, index) => `## Finding ${index + 1}\n\n${formatFindingMarkdown(finding)}`);
		const prompt = `# Voice\n\n${voice}\n\n# Findings\n\n${numbered.join("\n\n")}\n\n# Discussion after the review\n\n${discussionAfterReport(ctx, reportIndex)}`;

		return ctx.ui.custom<DraftResponse | null>((tui, theme, _kb, done) => {
			const loader = new BorderedLoader(tui, theme, "Drafting PR comments...");
			loader.onAbort = () => done(null);
			ctx.modelRegistry
				.complete(
					model,
					{
						systemPrompt: PR_DRAFT_PROMPT,
						messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
					},
					{ signal: loader.signal },
				)
				.then((response) => {
					if (response.stopReason === "aborted") return done(null);
					if (response.stopReason === "error") throw new Error(response.errorMessage ?? "Drafting failed");
					const text = response.content
						.filter((block): block is { type: "text"; text: string } => block.type === "text")
						.map((block) => block.text)
						.join("\n");
					done(parseDraftResponse(text));
				})
				.catch((error) => {
					ctx.ui.notify(`Drafting failed: ${error instanceof Error ? error.message : String(error)}`, "error");
					done(null);
				});
			return loader;
		});
	}

	type PrThread = DraftComment & { kind: Exclude<AnchorKind, "body"> };

	/**
	 * Anchor drafts against the PR diff: line and file threads, plus the review body
	 * with the unanchorable comments appended.
	 */
	async function anchorDrafts(
		pr: OpenPr,
		drafts: DraftResponse,
		findings: ReviewFinding[],
	): Promise<{ body: string; threads: PrThread[] }> {
		const { stdout: diff, stderr, code } = await pi.exec("gh", ["pr", "diff", String(pr.number)]);
		if (code !== 0) throw new Error(`gh pr diff failed: ${stderr.trim() || diff.trim()}`);
		const files = parseDiffHunks(diff);

		const bodyParts = drafts.body.trim() ? [drafts.body.trim()] : [];
		const threads: PrThread[] = [];
		for (const comment of drafts.comments) {
			const kind = classifyAnchor(files, comment);
			const finding = findings[comment.finding - 1];
			const fileText =
				kind === "line" ? (await pi.exec("git", ["show", `${pr.headRefOid}:${comment.path}`])).stdout : null;
			const body = guardSuggestion(comment, kind, fileText, finding ? extractCurrentBlock(finding.body) : null);
			const location = comment.path ? `${comment.path}${comment.line === undefined ? "" : `:${comment.line}`}` : "";
			const located = location && !body.includes(location) ? `\`${location}\`: ${body}` : body;
			if (kind === "body") bodyParts.push(located);
			else threads.push({ ...comment, kind, body: kind === "file" ? located : body });
		}
		return { body: bodyParts.join("\n\n"), threads };
	}

	async function ghGraphql<T>(query: string, variables: Record<string, string | number | undefined>): Promise<T> {
		const args = ["api", "graphql", "-f", `query=${query}`];
		for (const [name, value] of Object.entries(variables)) {
			if (value !== undefined) args.push(typeof value === "number" ? "-F" : "-f", `${name}=${value}`);
		}
		const { stdout, stderr, code } = await pi.exec("gh", args);
		const response = stdout.trim() ? (JSON.parse(stdout) as { data?: T; errors?: Array<{ message: string }> }) : {};
		if (response.errors?.length) throw new Error(response.errors.map((error) => error.message).join("; "));
		if (code !== 0 || !response.data) throw new Error(stderr.trim() || "gh api graphql failed");
		return response.data;
	}

	type PendingReview = { id: string; body: string; threads: Array<{ path: string; line: number | null }> };

	async function findPendingReview(pr: OpenPr): Promise<PendingReview | undefined> {
		type Data = {
			node: {
				reviews: {
					nodes: Array<{
						id: string;
						body: string;
						viewerDidAuthor: boolean;
						comments: { nodes: Array<{ path: string; line: number | null }> };
					}>;
				};
			};
		};
		const data = await ghGraphql<Data>(
			`query($id: ID!) { node(id: $id) { ... on PullRequest { reviews(states: [PENDING], first: 20) { nodes { id body viewerDidAuthor comments(first: 100) { nodes { path line } } } } } } }`,
			{ id: pr.id },
		);
		const mine = data.node.reviews.nodes.find((review) => review.viewerDidAuthor);
		return mine && { id: mine.id, body: mine.body, threads: mine.comments.nodes };
	}

	type DraftsState = {
		pr: OpenPr;
		reviewId?: string;
		/** Body and thread count of the pending review as it is on GitHub. */
		reviewBody: string;
		reviewThreadCount: number;
		/** Index 0 is the review body, then one entry per thread. */
		bodies: string[];
		threads: PrThread[];
		checked: boolean[];
		posted: boolean[];
		alreadyPosted: boolean[];
	};

	function postedLine(thread: PrThread): number | null {
		return thread.kind === "line" ? (thread.line ?? null) : null;
	}

	function draftRows(state: DraftsState): ChecklistRow[] {
		const status = (index: number) =>
			state.posted[index] ? " (posted)" : state.alreadyPosted[index] ? " (already posted)" : "";
		return [
			{
				tag: { text: "body", color: "accent" },
				label: `Review body${status(0)}`,
				markdown: state.bodies[0] || "_(empty review body)_",
			},
			...state.threads.map((thread, index) => {
				const location = `${thread.path}${thread.line === undefined ? "" : `:${thread.startLine ? `${thread.startLine}-` : ""}${thread.line}`}`;
				return {
					tag: { text: thread.kind, color: thread.kind === "line" ? "success" : "warning" } as const,
					label: `${location}${status(index + 1)}`,
					markdown: `\`${location}\` (${thread.kind} thread)\n\n${state.bodies[index + 1]}`,
				};
			}),
		];
	}

	/**
	 * Post every checked, unposted draft into my pending review. Marks each success so a
	 * retry after an error only sends what is left.
	 */
	async function postDrafts(state: DraftsState): Promise<void> {
		const body = state.checked[0] && !state.posted[0] ? state.bodies[0].trim() : "";

		// GitHub refuses to edit the body of a pending review created without one, so the
		// body has to go in at creation. Recreate a bodiless review only when that loses nothing.
		if (state.reviewId && body && !state.reviewBody) {
			if (state.reviewThreadCount > 0) {
				throw new Error(
					"your pending review on GitHub has comments but no body, and GitHub won't add one. Submit or discard it, or uncheck the body.",
				);
			}
			await ghGraphql(
				`mutation($id: ID!) { deletePullRequestReview(input: { pullRequestReviewId: $id }) { clientMutationId } }`,
				{ id: state.reviewId },
			);
			state.reviewId = undefined;
		}

		if (!state.reviewId) {
			const data = await ghGraphql<{ addPullRequestReview: { pullRequestReview: { id: string } } }>(
				`mutation($pr: ID!, $oid: GitObjectID!, $body: String) { addPullRequestReview(input: { pullRequestId: $pr, commitOID: $oid, body: $body }) { pullRequestReview { id } } }`,
				{ pr: state.pr.id, oid: state.pr.headRefOid, body: body || undefined },
			);
			state.reviewId = data.addPullRequestReview.pullRequestReview.id;
		} else if (body) {
			await ghGraphql(
				`mutation($id: ID!, $body: String!) { updatePullRequestReview(input: { pullRequestReviewId: $id, body: $body }) { clientMutationId } }`,
				{ id: state.reviewId, body },
			);
		}
		if (body) {
			state.reviewBody = body;
			state.posted[0] = true;
		}

		for (const [index, thread] of state.threads.entries()) {
			const row = index + 1;
			if (!state.checked[row] || state.posted[row]) continue;
			const line = postedLine(thread) ?? undefined;
			await ghGraphql(
				`mutation($id: ID!, $path: String!, $body: String!, $line: Int, $startLine: Int, $subjectType: PullRequestReviewThreadSubjectType!) { addPullRequestReviewThread(input: { pullRequestReviewId: $id, path: $path, body: $body, line: $line, startLine: $startLine, subjectType: $subjectType }) { thread { id } } }`,
				{
					id: state.reviewId,
					path: thread.path,
					body: state.bodies[row],
					line,
					startLine: line !== undefined && thread.startLine !== undefined && thread.startLine < line ? thread.startLine : undefined,
					subjectType: thread.kind === "line" ? "LINE" : "FILE",
				},
			);
			state.posted[row] = true;
			state.reviewThreadCount++;
		}
	}

	/**
	 * Drafts picker loop: edit, post, and on failure reopen with the error and retry.
	 * Returns true once everything checked is posted.
	 */
	async function reviewAndPostDrafts(ctx: ExtensionCommandContext, state: DraftsState): Promise<boolean> {
		let cursor = 0;
		let error: string | undefined;
		while (true) {
			const result = await showChecklistPicker(ctx, {
				title: `PR #${state.pr.number} review drafts`,
				rows: draftRows(state),
				checked: state.checked,
				cursor,
				error,
				editable: true,
				confirmLabel: "post",
			});
			if (!result) return false;
			cursor = result.cursor;

			if (result.action === "edit") {
				const edited = await ctx.ui.editor("Edit draft", state.bodies[cursor]);
				if (edited !== undefined) state.bodies[cursor] = edited;
				continue;
			}

			try {
				await postDrafts(state);
				return true;
			} catch (postError) {
				error = `Posting failed: ${postError instanceof Error ? postError.message : String(postError)}`;
			}
		}
	}

	async function commentOnPr(ctx: ExtensionCommandContext, pr: OpenPr, returnAfter: boolean): Promise<void> {
		const { stdout: head } = await pi.exec("git", ["rev-parse", "HEAD"]);
		if (head.trim() !== pr.headRefOid) {
			ctx.ui.notify(`PR moved to \`${pr.headRefOid.slice(0, 7)}\`, pull or re-review first.`, "error");
			return;
		}

		const report = findReviewReportEntry(ctx);
		const findings = report ? parseReviewFindings(report.text) : [];
		if (!report || findings.length === 0) {
			ctx.ui.notify("No findings in the review report to post.", "info");
			return;
		}
		const selected = await showFindingsPicker(ctx, findings);
		if (!selected?.length) {
			ctx.ui.notify("Cancelled.", "info");
			return;
		}

		const drafts = await draftPrComments(ctx, selected, report.index);
		if (!drafts) return;
		let state: DraftsState;
		try {
			const [anchored, pending] = await Promise.all([anchorDrafts(pr, drafts, selected), findPendingReview(pr)]);
			const alreadyPosted = [
				false,
				...anchored.threads.map((thread) =>
					(pending?.threads ?? []).some(
						(existing) => existing.path === thread.path && existing.line === postedLine(thread),
					),
				),
			];
			state = {
				pr,
				reviewId: pending?.id,
				reviewBody: pending?.body ?? "",
				reviewThreadCount: pending?.threads.length ?? 0,
				bodies: [anchored.body, ...anchored.threads.map((thread) => thread.body)],
				threads: anchored.threads,
				checked: alreadyPosted.map((posted) => !posted),
				posted: alreadyPosted.map(() => false),
				alreadyPosted,
			};
		} catch (error) {
			ctx.ui.notify(`Preparing PR comments failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}

		if (!(await reviewAndPostDrafts(ctx, state))) {
			ctx.ui.notify("Cancelled.", "info");
			return;
		}

		if (returnAfter && (await executeEndReviewAction(ctx, "returnOnly", { notifySuccess: false })) !== "ok") return;
		ctx.ui.notify(`Pending review updated, submit it on GitHub: ${pr.url}`, "info");
	}

	async function runReviewComment(ctx: ExtensionCommandContext): Promise<void> {
		if (!ctx.hasUI) {
			ctx.ui.notify("/review-comment requires interactive mode", "error");
			return;
		}
		if (endReviewInProgress) {
			ctx.ui.notify("/end-review is already running", "info");
			return;
		}

		endReviewInProgress = true;
		try {
			const pr = await getOpenPrForHead(pi);
			if (!pr) {
				ctx.ui.notify("No open GitHub PR for HEAD.", "error");
				return;
			}
			await commentOnPr(ctx, pr, false);
		} finally {
			endReviewInProgress = false;
		}
	}

	async function runEndReview(ctx: ExtensionCommandContext): Promise<void> {
		if (!ctx.hasUI) {
			ctx.ui.notify("End-review requires interactive mode", "error");
			return;
		}


		if (endReviewInProgress) {
			ctx.ui.notify("/end-review is already running", "info");
			return;
		}

		endReviewInProgress = true;
		try {
			const pr = await getOpenPrForHead(pi);
			const choice = await ctx.ui.select("Finish review:", [
				"Return only",
				"Return and fix findings",
				"Return and summarize",
				...(pr ? [COMMENT_ON_PR_CHOICE] : []),
			]);

			if (choice === undefined) {
				ctx.ui.notify("Cancelled. Use /end-review to try again.", "info");
				return;
			}

			if (choice === COMMENT_ON_PR_CHOICE && pr) {
				await commentOnPr(ctx, pr, true);
				return;
			}

			const action: EndReviewAction =
				choice === "Return and fix findings"
					? "returnAndFix"
					: choice === "Return and summarize"
						? "returnAndSummarize"
						: "returnOnly";

			let selectedFindings: ReviewFinding[] | undefined;
			if (action === "returnAndFix") {
				const selection = await selectFindingsToFix(ctx);
				if (selection === null) {
					ctx.ui.notify("Cancelled. Use /end-review to try again.", "info");
					return;
				}
				if (selection !== "all") selectedFindings = selection;
			}

			await executeEndReviewAction(
				ctx,
				action,
				{ showSummaryLoader: true, notifySuccess: true },
				selectedFindings,
			);
		} finally {
			endReviewInProgress = false;
		}
	}

	pi.registerCommand("review-comment", {
		description: "Post review findings as a pending GitHub PR review, staying in the review",
		handler: async (_args, ctx) => {
			await runReviewComment(ctx);
		},
	});

	// Register the /end-review command
	pi.registerCommand("end-review", {
		description: "Complete review and return to original position",
		handler: async (_args, ctx) => {
			await runEndReview(ctx);
		},
	});
}
