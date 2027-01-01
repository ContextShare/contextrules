# ContextShare Conditional Rules

Conditional Rules lets an owner write Markdown actions, decide when agents
should use them and review what each agent reported.

## ContextShare integration

The full application imports the reviewed [host sources](src/host) and their
tests from the versioned package. The core build verifies every destination
and checksum before compiling. Host modules run inside the authenticated
application with its existing database, authorization and audit boundaries.
The plain build excludes these modules. Core 0.4.105 or newer in the 0.4
series supports this integration.

Make feature changes in this component. After a push, Jenkins checks the
library and runs the packaged host tests against a disposable database.

## Write a conditional rule

Open **Project library**, choose a project and select **New rule**.
For example, create a rule for changes to a shopping cart.

| Field | Example |
| --- | --- |
| Summary | Check the shopping cart |
| Condition | When a task changes how the cart totals an order. |
| Action (Markdown) | Run the cart tests and include any failing examples in the report. |
| Scope of change | Cart totals and rounding tests. Leave payment processing unchanged. |

All four fields are required. Add a rationale for the revision and optional
file patterns such as `src/cart/**`. The scope describes the intended change.
Project access, task links and file patterns determine eligibility.
Save a draft, review it and publish it. Agents
assess the condition for the current task, follow the action if it applies
and report what happened. The service never executes a Markdown action.

The editor, previews, search and delivery use authored rules. Migration
066 preserves historical instruction snapshots privately and creates
inactive drafts for eligible reviewed instructions. Check the condition
and action under **Drafts & preview** before publishing.

Imported rules use short titles such as **Project instructions** or
**Instructions for selected files**. The library shows the project name
when an older automatic label contains its full address. These display
changes preserve your Markdown, edited names, file conditions, previous
decisions and published revisions.

On a wide screen, drag a divider in the published rules table to resize
a column. You can also focus a divider and use the left and right arrows.
Your browser remembers the widths. Double-click a divider or press Home
to reset its column.
Use **Triggered**, the measurement heading or **Last activity** to change
the ranking. On a phone, use the sort menu. The information button beside
prompt views explains what you see and what gets copied.

## Set a PCP global rule

Open **PCP global → New global rule**. Describe when it applies, write the
instruction and give a reason. Review the draft before publishing. A global
condition belongs to your account and is offered before project conditions,
including on eligible tasks with no linked project. File checks and task
sharing still apply. The **Task prompts** view groups matching publications
under **PCP global**, **Project** and **Task**. Retiring a rule preserves
history. Open **PCP global → Activity** for usage and Markdown downloads.

## Group new tasks

Under **PCP global → Task grouping**, choose a published global rule
without path restrictions. Map labels such as `General mathematics`
and `General life` to open top-level tasks in your account. Optionally
choose one parent for unlabeled sessions. An unknown label stays
ungrouped. Choose **Save task grouping** to confirm the mappings.

The host uses the exact project label supplied by the ChatGPT importer,
a matching category for a web session, or an explicit agent title prefix
such as `[General mathematics] Check a proof` or
`General mathematics: Check a proof`. Matching ignores case and outer
whitespace. Conversation text stays out of this decision. Existing
assignments, project work and continuations keep their original scope.
Turning off delivery or replacing the selected publication pauses grouping.
A pending edit leaves the active revision in effect.

## Verify a session

Open **Session history** on the dashboard or find a task or session in
**Session activity**. Filter by project and scope. **Current rules** checks
the current brief and revision. Expand a row to read the reported facts,
timestamps and scope. Use **No condition check** or **No application report**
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

**All project rules** lists published project and task rules in pages
of 10, 25 or 50. The sidebar counts these publications once, including
rules on eligible tasks. Projects with matching names show their IDs.
Projects with no rules remain available for writing or copying rules.
Choose **New task defaults** to inspect project-wide rules and drafts.
The task and session lists show current positive decisions by
default. **Show all tasks** and **Show all sessions** reveal eligible
entries without a decision. **Drafts & preview** includes linked tasks
so you can write the first rule for one.

Use the selection column in the shared table to choose up to 50 published
rules across pages. Choose **Copy to project**, pick a destination and
review the selected revisions. Open **Full action** to read a selected
publication in full, even when a newer draft exists. Confirm the change
of scope for task rules.
**Copy drafts** skips duplicates and preserves the summary, condition,
action, change scope and file patterns. If selected rules differ only
in summary, the new draft keeps the first summary in the review list.
Each destination draft has its own history. Decisions, exceptions and
usage stay with the original.
The sidebar refreshes both destination totals even when every selection
is a duplicate. The copy response includes `destinationCounts` with
`published` and `drafts`. Published totals include eligible task rules.
The draft count covers the project-wide drafts you can open here.
Choose **Review drafts**
to open new or matching drafts and publish them. If every match is
already published and no matching draft exists, **Open project** takes
you to the published rules. **Back to activity** returns from drafts to
that project’s published table.

Open a rule’s **Access history** to review decisions, reads and reports.
Use **Older** and **Newer** to move between pages. On narrow screens,
the page controls and **Show all sessions** have 44-pixel touch targets.
The library and search check the same task links and access policy.
A maintenance rule requires a direct link to its device project.

Use **Export Markdown** for all pages in the current selection, or the
download button on one row for just that rule. Each entry includes the
summary, condition, scope of change, file patterns, full Markdown action
and statistics.
**Triggered** counts positive task decisions across revisions. **Applied**
counts distinct task and session pairs that reported applying the rule.
The file lists each such pair once. A read alone contributes no application.

| Sort | Measure |
| --- | --- |
| Most read | Confirmations that the plugin included the rule in a prompt or returned it through a read command |
| Most triggered | Positive task decisions shared by eligible sessions |
| Most recent | Latest decision, check, confirmed read or application report |
| Most helpful votes | Explicit positive ratings for this rule |
| Most repeated text | Bytes of the same rule body after its first confirmed read in that task and session |

Open the date for the task, session, condition at the time, revision and
rating. A skip records a decision. Automatic checks and owner previews
add no reads. Previous versions of the plugin could record decisions
without confirming prompt contents. A missing vote leaves the usefulness
unknown. A rating on the whole response leaves individual rules unrated.

Open **Properties** for the full text. Use the history button to compare
versions. Use **Drafts & preview** for project prompts, unpublished rules
and path matching. A draft leaves the previous publication in effect.

## Project prompts

Open a project from **Projects** in **Conditional Rules** or use
`/rules?project_id=<URL-encoded project ID>`. The library selects that
project and reports an unavailable link if the project was archived or
access changed. Projects with local directories only are supported.

**New task defaults** shows the published prompt, its condition and matching
project rules. Select an open or completed task in the same menu to check
its inherited rules, decisions and session exceptions. On phones, tap the
project name to change projects. The separate **Manual preview** includes
matching published actions even if a task skipped them.

The picker uses `GET /api/v1/rules/tasks?project_id=...` with a personal
web session. The default returns owned tasks with a current positive
decision and an effective link. Adding `all=1` returns all eligible linked
tasks. Use `include_task_id` to include one eligible task for authoring.
Both lists return only IDs, titles and completion flags. Opening an entry
checks the current task snapshot and project link again.

Choose **Drafts & preview → Add project prompt** to write instructions for
the entire project. Fill in all four fields, add a rationale and save a draft.
Use
**Preview project rules with draft** to check it alongside the other matching
rules. **Publish** offers the condition for task-level review when delivery
is enabled. A later draft leaves the previous publication in effect.
**Retire** withdraws it and preserves history. Use **New project rule** to
add separate instructions for particular files.

Each account has one prompt per project. Its history survives changes
to the project's name and locations. The nearest task link and launch
policy still limit delivery. Where several projects match, Conditional
Rules uses an explicit assignment or link.
Only direct task project links and private Rules links establish a scope.
A session's assignment alone cannot activate a rule. Device maintenance
projects require a direct project assignment on the task itself.

## Agent decisions

Summaries allow 100 characters, conditions 1,000, Markdown actions 64 KiB
and change scopes 300 characters. On startup, each connected session
checks eligible global, project and task conditions in L1. It receives
the candidate key, summary, condition, change scope and path restrictions.
It records its observation through `POST /api/v1/plugin/rules`. A refreshed
grant supplies the selected instruction bodies. Unresolved or skipped rules
supply no instruction bodies. A decision belongs to the task and revision.
An inherited Apply stays pending until the session supplies evidence.
The signed-in owner may approve the opposite choice for one eligible
session for up to 24 hours. Revocation, expiry or a session move ends it.
File restrictions still apply to exceptions.

## Version history

Open **History** to browse revisions, loaded ten at a time. The active
publication has its own label. Edit the latest revision or choose **Older
version → Apply → Confirm apply**. Restoring saves the earlier condition,
action, summary, scope and path restrictions in a new draft. Review and publish it
to replace the active version. Inherited rules can be edited in their
original scope.

The history view uses the pinned ContextShare CDK in `lib/ui/history.tsx`.

## Publish reviewed imports

After verifying a backup, an operator can use the deployed application’s
`scripts/import-rule-drafts.mjs` with a private JSON plan on standard input.
Use `--review-plan` first. Check the counts and fingerprint. Pass the same
input to `--publish-reviewed <fingerprint>` only after reviewing the changes.
The input includes `ownerTask` and an `items` array. Each item names the
original `id`, `projectId`, nullable `taskId`, `revision`, full `digest` and
a `rules` array of objects with `title`, `condition`, `changeScope` and `text`.

The first rule updates the original entry. Additional rules receive new
identities with the same file restrictions. An empty array retires a
superseded inactive draft. The transaction preserves earlier revisions,
rejects stale selections and leaves account-wide rules and delivery settings
alone. If it refuses a plan, review the current state before starting again.

## Library entry point

`@contextshare/contextrules` 0.4.21 is a dependency-free Node 22 ESM library
for previewing published Markdown rules. The caller authenticates the owner,
authorizes the project and revisions, and verifies review records before use.
The library reads only the supplied data. It never evaluates Markdown, expands
variables, loads files, contacts a service or changes agent instructions.

The component catalog in the core documentation describes the services
that provide identity, tasks and session history.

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
  case-sensitive, slash-separated project paths or `prefix/**` patterns.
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

An older project can have up to 256 extra drafts from the Markdown import.
The editor shows up to 512 entries so owners can review those drafts while
keeping the limit of 256 active rules. Replacing an active revision keeps
its slot. Retire a rule to make room for a new publication at the limit.

### Delivery

Jenkins runs the package tests offline and publishes the verified npm archive,
source and SHA-256 manifest to the private Linux worker registry keyed by the
full source revision. A successful job triggers the core integration pipeline through
its Jenkins upstream subscription. The application checks the current main
revision again before deployment. Package publication alone never deploys.

### Shared components

Jenkins initializes the pinned ContextShare CDK in `lib` and runs
`ci/verify.sh` before packaging. The host supplies React and the shared
UI controls at build time. Standalone tests work without the shared library.
