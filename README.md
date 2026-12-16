# pi-review

`pi-review` adds a code review workflow to Pi via `/review` and `/end-review`.

This is a fork of [earendil-works/pi-review](https://github.com/earendil-works/pi-review).
On top of the original it adds a spec axis, project standards discovery, target
validation, a fixed finding shape, and a picker for choosing which findings to fix.

## Install

```bash
pi install git:github.com/joelazar/pi-review
```

## What it does

- Review uncommitted changes
- Review changes against a base branch
- Review a specific commit
- Review a GitHub pull request (checks it out locally via `gh`)
- Review one or more folders/files as a snapshot (not a diff)
- Produce prioritized findings with a verdict per axis and a separate list of human callouts
- Review on a second spec axis: does the change do what the ticket asked for?

## Quick usage

```bash
/review
/review uncommitted
/review branch main
/review commit abc123
/review pr 123
/review pr https://github.com/owner/repo/pull/123
/review folder src docs
/review branch main --extra "focus on performance and error handling"
```

`/review` with no arguments opens a selector. It preselects uncommitted changes when the
tree is dirty, the base branch when you are on a feature branch, and a commit otherwise.
The selector also lets you add or remove custom review instructions, which are stored in
the session and appended to every review. `--extra` adds a one-off instruction to a single
review.

In a session that already has messages, you choose between reviewing on an empty branch
or in the current session. Empty sessions always review on a fresh branch. `/end-review`
only applies to branch reviews.

Before the turn starts, the target is validated: the ref must resolve, the diff must be
non-empty, and folder paths must exist. A typo fails right away instead of halfway
through a model turn.

## Report shape

The report opens with `## Summary`: 2-5 bullets on what the change does and why, with no
judgement. Then come `## Findings`, `## Spec`, `## Verdict` (one line per axis), and the
human reviewer callouts.

In PR mode the review also gets the PR author, labels, unresolved inline review threads,
review bodies, and conversation comments as context, so it knows the intent and the
concerns already raised. Findings that an unresolved thread already raises are not
repeated. This context is not treated as spec and is truncated to 8,000 characters.

PR mode refuses to start when the local HEAD after `gh pr checkout` is not the PR head
commit, so a stale worktree never gets reviewed.

Diffs over 25 files or 3,000 changed lines get an extra instruction to read one file per
command, skip generated files, and never `cat` whole files, to stay inside the context
window.

## Two axes

Findings are reported under two headings that stay separate, since one can pass while the
other fails, and each gets its own verdict.

`## Findings` covers defects, security, fail-fast error handling, clean code, and a
baseline of Fowler design smells (Feature Envy, Data Clumps, Speculative Generality, and
so on). Smells are labelled as judgement calls, never tagged above P2, and a documented
repo standard that endorses the pattern suppresses them.

`## Spec` covers requirements that are missing or partial, behaviour that was not asked
for, and requirements that look implemented but wrong. Each spec finding quotes the spec
line it came from.

The spec is discovered from the branch name and the commit messages in the reviewed
range. Linear keys (`ENG-123`) are fetched with `linear issue describe`, GitHub refs
(`#123`) with `gh issue view`, and in PR mode the PR description is included first. At
most three sources are used, each truncated to 8,000 characters. For uncommitted and
folder reviews only the branch name is scanned. If nothing is found the Spec section
reports `(no spec available)` instead of inventing one.

## Finding shape

Every finding on either axis has the same labelled parts, so the picker can parse them and
the fix turn gets code it can apply directly:

````markdown
### [P1] What breaks, in plain words — `path/to/file.ts:42`

**Problem:** what breaks, the input or call path that triggers it, and how.

**Current:**
```ts
// the reviewed code, copied verbatim
```

**Fix:**
```ts
// concrete replacement code, same indentation
```

**Impact:** why it matters and in which scenario.
````

When the fix adds code instead of replacing it (a missing test), Current is dropped and Fix
names the target file. When no code fix exists (a missing requirement, a deletion), Fix is a
one-line prose instruction.

## Project standards

Walking up from the working directory to the repo root (the first directory with `.git`
or `.pi`), these files are collected and appended to the prompt as standards that
override the built-in rubric:

`REVIEW_GUIDELINES.md`, `CODING_STANDARDS.md`, `CONTRIBUTING.md`, `AGENTS.md`

The first match for each filename wins. Each file is truncated to 12,000 characters, with
a note telling the model to read the rest from disk.

## Ending a review

```bash
/end-review
```

You can return only, return and summarize, return and fix findings, or return and
comment on the PR (listed only when HEAD has an open GitHub PR). Summarizing
has the model write the scope, follow-up discussion, fix queue, and constraints, then
appends the review report verbatim. The report is copied as-is because pi caps branch
summaries at 4096 output tokens, which a model-copied report with code blocks exceeds.

"Return and fix findings" opens a picker of the findings parsed from the review report.
The left side is a checkbox list, everything checked by default, with priority colours and
a `spec` tag for spec-axis findings. The right side renders the highlighted finding in
full. The picker takes half the terminal height.

Keys: `j`/`k` or `↑`/`↓` move, `space` toggles, `a`/`n` select all or none, `←`/`→` page
the detail pane, `enter` confirms, `esc` cancels.

Only the checked findings are handed to the follow-up fix turn, which is told to ignore
everything else in the summary. If the report has no parseable findings, the fix turn
works from the full summary instead.

## Commenting on the PR

"Return and comment on PR" turns the checked findings into a pending GitHub review. It
is blocked when the PR head moved past your local `HEAD`.

`/review-comment` runs the same flow without leaving the review, so you can keep
discussing or run it again later. It works in any session whose HEAD has an open PR.

1. Pick findings in the findings picker.
2. The session model drafts a review body plus one comment per finding, in your review
   voice, taking the discussion after the report into account.
3. Each comment is anchored against `gh pr diff`: a line thread when the lines sit inside
   a hunk, a file thread when the file changed but the lines did not, otherwise it is
   appended to the review body. A ```` ```suggestion ```` block survives only when the
   anchored lines still match the finding's **Current** block.
4. The drafts picker uses the same keys as the findings picker, plus `e` to edit a draft.
   Drafts that already have a thread of yours in the pending review start unchecked.
5. `enter` posts into your pending review (created if missing). On error the picker
   reopens and `enter` retries only what was not posted yet.

Submitting the review stays on GitHub. Verdicts and human callouts are never posted.

### Review voice

The first file found wins:

1. `REVIEW_VOICE.md`, walking up from the working directory to the repo root
2. `~/.pi/agent/review-voice.md`
3. Built-in default: Conventional Comments (`issue:`, `suggestion:`, `nitpick:`,
   `question:`), one to three sentences, suggestion blocks only for small fixes

Example `REVIEW_VOICE.md`:

```markdown
# Review voice

- One or two sentences, lowercase start, no greeting.
- Open with a tag: `[ISSUE]`, `[SUGGESTION]`, `[NITPICK]` or `[QUESTION]`.
- Say what is wrong, then the fix. Prefer a ```suggestion block for one-line fixes.
- Hedge with a question when unsure about intent.
- File-level comments start with `File-level:` after the tag.
- Review body: one line or empty.
```

`npm run check` runs the self-check for diff parsing, anchoring and the suggestion guard.
