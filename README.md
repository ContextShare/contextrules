# ContextShare Conditional Rules

Conditional Rules owns the editor, resolution, delivery, task prompts and Git import commands.

## ContextShare integration

The full application imports the reviewed [host sources](src/host) and their
tests from the versioned package. The core build verifies every destination
and checksum before compiling. Host modules run inside the authenticated
application with its existing database, authorization and audit boundaries.
The plain build excludes these modules. Core 0.4.63 or newer in the 0.4
series supports this integration.

The original implementation and history through
[core 0.4.51](https://github.com/ContextShare/contextshare/tree/2b4b28f)
remain available for comparison. Make feature changes in this repository.
Run `npm test` for the library. The core integration suite runs the host
tests from the packaged sources against a disposable database.

## Find a missing instruction

Open **Project coverage** and use **Needs review** to find inaccessible
sources, unchecked projects and files that differ from the saved scan.
**No files found** means a review completed without a matching instruction.
**Device only** identifies maintenance projects. The status reflects the
last reviewed snapshot. Refreshing this page reads the saved result.

Select a project to see **Instruction files**, including nested paths,
file conditions and the pinned source. Open a file to inspect its text.
Git citations include the repository, commit, blob, line range and content
digest. A submodule keeps its own commit and the parent commit. A workspace
snapshot can have a checkout base and a digest without a published commit.

For earlier local, checkout and Copilot imports, the library verifies
the first revision’s import ID, repository path, owner and content digest
before displaying a citation. Each draft shows its own source digest.
A later edit keeps the original citation. Earlier revisions remain intact.

Under **Drafts & preview**, expand a Git reference and use **Copy to draft**
to review the exact text and scope. The server copies the source citation.
A repeat cannot overwrite a previous copy. The original Git file stays
read-only. Publish only the instructions you want agents to evaluate.

## Set a PCP global rule

Open **PCP global → New global rule**. Describe when it applies, write the
instruction and give a reason. Review the draft before publishing. A global
condition belongs to your account and is offered before project conditions,
including on eligible tasks with no linked project. File checks and task
sharing still apply. **Task prompts** groups matching publications under
**PCP global**, **Project** and **Task**. Retiring a rule preserves history.

## Verify a session

Open **Session history** on the dashboard or find a task or session in
**Session activity**. Filter by project and scope. **Current rules** checks
the current brief and revision. Expand a row to read the reported facts,
timestamps and source. Use **No condition check** or **No application report**
to find gaps. **Timeline** keeps earlier revisions visible while you retain
access to that task, session and rule scope.

| Evidence | What it establishes |
| --- | --- |
| Offered or no matching path | The server considered the condition or excluded its file scope. |
| Selected, skipped or inherited | The task has a decision. Another session can inherit that decision. |
| Checked here | This session's writer supplied an observation for the condition. |
| In prompt or read | The plugin acknowledged the selected instruction. |
| Reported applied or unused | The writer described the outcome for a received instruction. |

A report is the agent's account of its work. Compare it with the session's
tools, tests or changed files when independent verification matters. A vote,
a preview or a missing report cannot establish execution. Older sessions
keep their recorded decisions and receipts without inferred outcomes.

## Check rule use

**All project rules** lists published project and task instructions. Each
row shows one sentence, the condition, any file patterns and the latest
recorded action. Select **New task defaults** to see what a new task can
inherit. Pick a linked task for its own decisions and exceptions.

| Sort | Measure |
| --- | --- |
| Most read | Confirmations that the plugin included the rule in a prompt or returned it through a read command |
| Most selected | Positive task decisions shared by eligible sessions |
| Most recent | Latest decision, check, confirmed read or application report |
| Most helpful votes | Explicit positive ratings for this rule |
| Most repeated text | Bytes of the same rule body after its first confirmed read in that task and session |

Open the date for the task, session, condition at the time, revision and
rating. A skip records a decision. Automatic checks and owner previews
add no reads. Previous versions of the plugin could record decisions
without confirming prompt contents. A missing vote leaves the usefulness
unknown. A rating on the whole response leaves individual rules unrated.

Open **Properties** for the full text and revision history. Use **Drafts &
preview** for project prompts, source details, unpublished rules and path
matching. A draft leaves the previous publication in effect.

## Project prompts

Open a project from **Projects** in **Conditional Rules** or use
`/rules?project_id=<URL-encoded project ID>`. The library selects that
project and reports an unavailable link if the project was archived or
access changed. Projects with local directories only are supported.

**New task defaults** shows the published prompt, its condition and matching
project rules. Select an open or completed task in the same menu to check
its inherited rules, decisions and session exceptions. On phones, tap the
project name to change projects. The separate **Manual preview** includes
Git references and matching instructions even if a task skipped them.

The picker uses `GET /api/v1/rules/tasks?project_id=...` with a personal
web session. It returns owned tasks with effective links, limited to their
IDs, titles and completion flags. Opening any entry checks the current
task snapshot and project link again.

Choose **Drafts & preview → Add project prompt** to write instructions for all of the project's
directories and remotes. Save a draft with an **Applies when** condition and a rationale, then use
**Preview project rules with draft** to check it alongside the other matching
rules. **Publish** offers the condition for task-level review when delivery
is enabled. A later draft leaves the previous publication in effect.
**Retire** withdraws it and preserves history. Use **New project rule** to
add separate instructions for particular files.

Each account has one prompt per project. Its history survives display name,
directory and remote edits. The nearest task link and launch policy still
limit delivery. Where several projects match a remote, Conditional Rules
uses an explicit assignment or link and never guesses between them.
Only direct task project links and private Rules links establish a scope.
A session's assignment alone cannot activate a rule. Device maintenance
projects require a direct project assignment on the task itself.

## Agent decisions

Each agent rule requires a nonblank condition up to 1,000 characters.
A writer receives the candidate key, title, condition and path restrictions
in L1. It records a decision through `POST /api/v1/plugin/rules`. A refreshed
grant supplies the selected instruction bodies. Unresolved or skipped rules
supply no instruction bodies. A decision belongs to the task and revision.
The signed-in owner may approve the opposite choice for one eligible
session for up to 24 hours. Revocation, expiry or a session move ends it.
File restrictions still apply to exceptions.

## Version history

Open **History** to browse rule revisions in pages of ten, including
revisions older than the first 64. Edit the latest revision or restore
an older one as an editable draft with its original path conditions.
Saving requires a new rationale and leaves publication unchanged.
Git mirrors and inherited instructions remain read-only.

The history view uses the pinned ContextShare CDK in `lib/ui/history.tsx`.

## Library entry point

`@contextshare/contextrules` 0.4.3 is a dependency-free Node 22 ESM library
for previewing published Markdown rules. The caller authenticates the owner,
authorizes the project and revisions, and verifies review records before use.
The library reads only the supplied data. It never evaluates Markdown, expands
variables, loads files, contacts a service or changes agent instructions.

The [core roadmap](https://github.com/ContextShare/contextshare/blob/9b1037404875e1553bf2bfd9dd07302c06ead25f/docs/plans/minimal-core-roadmap.md#migrating-repository-instructions)
keeps Git authoritative during the pilot. The [component catalog](https://github.com/ContextShare/contextshare/blob/9b1037404875e1553bf2bfd9dd07302c06ead25f/docs/components/index.md)
keeps identity, task history, agents and Messaging in core.

## Preview

```js
import { previewRules } from '@contextshare/contextrules';

const nodes = [
  { projectId: null, id: 'workflow', revision: 3, status: 'published',
    source: 'shared/workflow.md', mandatory: true, text: 'Review the diff.',
    children: [{ id: 'docs', revision: 2 }] },
  { projectId: 'demo', id: 'docs', revision: 2, status: 'published',
    source: 'demo/docs.md', mandatory: true, text: 'Build the documentation.',
    paths: ['docs/**'] },
];
const result = previewRules({
  projectId: 'demo', bindings: [{ projectId: 'demo', id: 'workflow', revision: 3 }],
  nodes, paths: ['docs/start.md'], maxBytes: 8192,
});
// result.ready === true
// result.text === 'Review the diff.\n\nBuild the documentation.'
```

Pass plain JSON data. Bindings select exact root revisions. Each node requires
`id`, positive integer `revision`, `projectId` (null for shared), `status`,
`source`, boolean `mandatory` and literal `text`. Only published revisions in
the selected project or shared scope are eligible. Children use pinned
`{id, revision}` references. Repeated references are deduplicated.

- Omit a node's `paths` for a preview without a file restriction. Otherwise list exact,
  case-sensitive, slash-separated repository paths or `prefix/**` patterns.
  Alternatives within a node match any listed pattern. Nested conditions
  must match the same file. Multiple parent routes combine.
- Input `paths: []` means a known empty change set. Missing or null paths
  leave affected conditions unresolved. Recompute whenever scope changes.
- Shared defaults precede project defaults, then path matches. Within a layer,
  order by ID and revision. Reserve required blocks first, then fit optional
  blocks in order. Count UTF-8 bytes including two line feeds between blocks.
- Declare conflicts using `conflictsWith: ['other-id']`. A caller-verified
  `overrides` entry requires `{projectId, winner, loser, reviewId}` with both
  rules pinned by ID and revision. Only an optional loser can be removed.
  Its winner becomes required. Stale, ambiguous or chained overrides block
  the preview. The library cannot infer contradictions from prose.

`matched` explains selected revisions, sources and paths. `skipped` explains
omissions. An unbound project, unavailable reachable revision, unknown condition,
cycle, conflicting revision, unresolved review or required budget overflow
sets `ready: false` and `text: null`. Inspect `unresolved` and `conflicts`.
`bytes` counts returned text and `requiredBytes` counts reserved blocks.
Malformed input throws `TypeError` with a stable `code`.

## Replay and limits

Store `{manifest, digest}` privately. The manifest contains the normalized
scope, reachable revision hashes, output order and text hash, without Markdown
bodies. Reauthorize and retrieve the pinned revisions, then call
`previewRules({ ...manifest.input, nodes })` and compare `digest`. The digest
is SHA-256 of the UTF-8 JSON manifest. It identifies a preview and confers no access.

The default text budget is 8 KiB, configurable from zero to 1 MiB. Limits are
256 each for nodes, bindings, overrides and changed paths, 16 patterns per
node, 32 children and 32 conflicting IDs per node, and 64 KiB per Markdown
body. IDs use 1–120 ASCII letters, digits, `_`, `.`, `:` or `-` and begin
with a letter or digit. Paths and source labels allow 512 UTF-16 code units.
Absolute paths, backslashes, traversal and other wildcard forms are rejected.

Run the synthetic offline tests with `node --test` from this directory.

### Delivery

Jenkins runs the package tests offline and publishes the verified npm archive,
source and SHA-256 manifest to the private Linux worker registry keyed by full
Git commit. A successful job triggers the core integration pipeline through
its Jenkins upstream subscription. The application checks the current main
revision again before deployment. Package publication alone never deploys.

### Shared components

Initialize the pinned [ContextShare CDK](https://github.com/ContextShare/contextsharecdk)
with `git submodule update --init --checkout -- lib` before packaging.
The core app uses the CDK controls for this component’s UI. This repository
uses its offline verification script in `ci/verify.sh`. The host supplies React and the shared UI controls at build time. Standalone tests still work without the submodule.
