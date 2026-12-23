# NGAT engineering handoff

**Working baseline · December 23, 2026 · 3.1.3 development line**

NGAT is the Northrop Grumman Audit Tool. An audit manager schedules an audit, a team plans and conducts it, auditors record responses and findings, and approvers review the result. Report consumers also need to see audits they do not conduct. A single schedule ID connects those activities. Most difficult defects have involved **which representation of an audit was loaded, whose access was evaluated, and which part of the record a save was allowed to replace**.

This is a maintenance guide for the next developer or engineering assistant. It captures prior development decisions and where to check them. It makes no claim about which image, database revision, locally configured workbook, or customer list is live. When using this guide with another checkout, compare file contents and schema first. The historical version number alone does not establish parity.

## Where to start

| If the task concerns… | Start here | Also inspect |
| --- | --- | --- |
| Understanding earlier decisions | [History and design decisions](#history-and-design-decisions) | [Detailed version history](VERSION-HISTORY.md) |
| Missing audits, rights, CUI | [Identity and access](#identity-and-access) | [Troubleshooting](#troubleshooting) |
| Scheduling, repeat, planning | [One audit from creation through approval](#one-audit-from-creation-through-approval) | [Database guide](DATABASE-ARCHITECTURE.md) |
| Conduct, responses, files | [Questions and findings](#questions-and-findings) | [Objective evidence](#objective-evidence) |
| Excel, PDF, PrOP, counts | [Reports and metrics](#reports-and-metrics) | [Open decisions](#open-decisions) |
| Workbook loads or mapping | [Import guide](tools/IMPORTS.md) | Local config and the selected schema’s reference rows |
| Startup, login, SQL, release | [README](README.md) | [Runtime notes](OPENSHIFT-NGAT.md) and [database transitions](DATABASE-ARCHITECTURE.md#upgrade-sequence) |
| Adding a field or tracing an endpoint | [Change recipes](#change-recipes) | [Test index](#test-map-for-the-next-change) |
| Reviewing a change | [Regression scenarios](#regression-scenarios) | [Working agreements](#working-agreements) |

### First session checklist

1. Read the local repository instructions. Identify the actual branch, uncommitted changes, and latest deployment evidence. The historical development branch was `dev`. If the new environment uses a different review flow, follow its conventions.
2. Read `src/VersionHistory.jsx` for the user-facing story, then the relevant section of `VERSION-HISTORY.md` for the underlying change. Check live code before treating an old release note as a current guarantee.
3. Identify the page, selected audit, workflow step, affected role, and expected result. A Schedule Entry list, Conduct list, report picker and metrics chart can legitimately differ. If debugging, record only the minimum sanitized evidence needed.
4. Before any database work verify the active connection, schema and migration level separately. A browser banner establishes an application setting. It cannot establish where an independent SQL client or Python notebook is connected.
5. Determine whether the request is for explanation, diagnosis, design, or implementation. When asked to review, keep it read-only. For a code request, keep the diff scoped, check neighboring readers and writers, add appropriate tests and report exactly what ran.
6. Database writes, deployment, bulk imports and live email tests have separate consequences. Do not infer permission for those from a request to modify source. Use the authorized environment and established release process.

## History and design decisions

The detailed chronology is in [VERSION-HISTORY.md](VERSION-HISTORY.md). The following is the practical reason older behavior still matters.

### 1.0 and 2.0 · Early prototype to the React application

The earliest recorded implementation used Flask and Streamlit. There is little reliable behavioral detail for that prototype. The 2.0 React application became the useful workflow baseline. It introduced the familiar home dashboard, Schedule, Planning, Conduct, Nonconformities, approvals, individual and aggregate reports, evidence, metrics, calendar and administration. The Express and SQL Server path ran behind Windows/IIS. Hash routes and compatibility spellings survive from that period. A link embedded in an old approval email may outlive several deployments.

When reading IIS references, distinguish the original reason for a behavior from the current runtime. A blank current user in the container environment calls for checking the proxy, identity resolution, roster and auditor mapping. Editing IIS rewrite rules would address the older stack.

### 2.1 and 2.2 · June and July 2026

2.1 emphasized separating development writes from operational data and improving evidence and Conduct behavior. 2.2 brought FOE administration into NGAT and refined audit access. Older records and integrations explain several naming inconsistencies. An auditor’s NGAT ID, their roster MyID, an FOE user ID and an email address can all describe the same person while belonging to different domains. Preserve each relationship explicitly.

### 3.0 · September 20 through October 1, 2026

The OpenShift transition changed hosting, authentication and the data model. The built React application and API run together in Node. OAuth2 Proxy and Entra replaced the IIS identity assumptions. Audit and FOE tables follow runtime environment selection. The normalized question and finding model permits multiple answers per question. Cancel, reactivate, archive, historical records, attachments and exports all depend on retaining the original audit identity.

Important consequences for maintenance:

- Old reporting names often describe flattened findings. Conduct edits the nested question structure. Preserve both views.
- Operational email can be generated by a successful action. A development banner on an email does not guarantee it stayed inside the test team.
- Archiving hides retained data. It is different from deleting rows and from cancellation.
- FOE is a native application area with its own tables, admin membership and workflow. Shared hosting does not imply common permission rules.
- Legacy migration scripts translate earlier values. Read their assumptions before applying them to an already normalized schema.

### 3.1 · October 6–25, 2026

Performance work introduced page-specific projections, grouped reference lists, lighter initial report loads and reusable request results. Standard clause sections became collapsible, including saved work and extracted subsection text. PDF audience selection, metric PNG downloads, approval-link routing and SMTP diagnostics also changed. Standard clause preparation under `tools/standard-clauses/` is a separate content preparation process. A standards dropdown entry alone cannot create the corresponding clause content.

A practical failure mode followed the performance changes. A database field may exist and be included by the full route while a smaller page-specific response omits it. Check the actual network response before changing SQL data or broadening the endpoint.

### 3.1.1 and 3.1.2 · October and November 2026

3.1.1 introduced editable standards and Internal/External applicability. Historical standards can remain unclassified until reviewed. A Conduct PrOP defect was traced to missing organizational IDs in the smaller results response and mismatched numeric/string IDs. Correcting those IDs restored choices without making every document available to every audit.

3.1.2 added the Customer entity for external audits, connected it to scheduling, reports and exports, and improved Excel export reliability. The final rule requires a customer for **all External** schedules. An earlier proposal conditioned this on a particular audit type. Do not put that narrower condition back without a new decision. Internal schedules require a lead. Audit Type and Internal/External classification are separate fields. External report inclusion is separately controlled.

### 3.1.3 · November–December 2026

This release accumulated several independent changes. Check the specific feature when an environment is described only as “3.1.3.”

| Area | Implemented behavior | Why it matters |
| --- | --- | --- |
| Auditor administration | Independent view-only Division, BU, OU and Program choices | A reviewer can follow organizational activity without being added as a conducting auditor. |
| CUI | Optional certification date alongside the approval checkbox | The date records information. No automatic approval, expiry or required-date rule was added. |
| Schedule Entry | Consecutive edits and Repeat Audit | Avoid a forced refresh after editing and reduce repeated data entry without cloning completed work. |
| Audit lists | Refetch step-specific lists when opened | Changes in assignment or stage need to appear when returning to a step. |
| Conduct | Prominent per-audit ZIP download | A team member can retrieve saved evidence contributed by others while retaining a personal upload picker. |
| Improvements | Persisted submissions, filters, deep links and admin status editing | The email is a notification. The database record carries the status. |
| Standards | Both is available for shared standards | Avoid duplicate standard records for Internal and External use. |
| Reports | Multi-stage filtering, equal-height report cards and workbook header previews | Users can choose exports by their actual columns. |
| Approval | Individual report action says Approve/Reject Audit | The destination exposes both choices. Rejection still has its own behavior. |
| Metrics | Audits by Stage can group by Audit Type, PrOP and Delay Causes | PrOP association counts can overlap. |
| Manual imports | Program, SDS and WS workbooks have dedicated tools | Local review and controlled inserts support schedule preparation. No recurring synchronization is implied. |

The latest page-layout change lets the current release’s sections flow down two columns above 900 px. A short section previously acquired the height of the longer section beside it. Older releases and narrow layouts use one column. Check the breakpoint and keep headings with their lists when revisiting this layout.

## Application map

### One request through the system

1. `src/main.jsx` uses HashRouter and lazy page imports. The part after `#` is interpreted by React. A server request and a browser hash route have different responsibilities. The application also handles incoming approval paths.
2. `src/Entry.jsx` resolves workflow type and selected audit. The step component may load its own supporting data. Direct routes and `#/entry?type=…&audit=…` should agree. Verify links from Home, reports, saved bookmarks and email.
3. `src/assets/data/apiData.js` builds same-origin `/api` calls. It chooses a reference profile or specialized audit endpoint based on page context. Some components also fetch directly. Look for both patterns.
4. `mssqlserver.js` initializes runtime configuration, pool wrappers, request context, identity and many routes. It calls `registerImprovementRoutes` directly. It also calls `registerFoeAuditRoutes`. **Follow the re-export** in `foeAuditRoutes.js` to `serverRoutes.js`. That registrar installs approval diagnostics, `ngatReadRoutes.js`, `referenceDataRoutes.js` and the actual FOE routes in `foeAuditRoutesOriginal.js`. The FOE name on the call site is historical.
5. The audit pool adapts parameter syntax, applies schema handling, normalizes row keys and returns rows to route-specific mappers. The roster pool is separate. The front end usually expects camel-case properties and parsed arrays.
6. An edit can affect saved SQL, current form state, reference lists, access projections, cached results, email and exports. Verify with a fresh read of the same schedule ID.

### Page and source index

Browser paths below assume the hash prefix. Include the actual route and query parameters in a reproducible issue.

| Page or path | Main source under `src/` | Related behavior |
| --- | --- | --- |
| `/` | `Home.jsx` | Lookahead, shortcuts, My Audits and task context |
| `/entry` and `/schedule` | `Entry.jsx`, `Schedule.jsx` | New, Edit, Repeat, selected schedule and step transitions |
| `/planning` | `Planning.jsx` | Scope, requirements and special considerations |
| `/results` | `Results.jsx`, `components/FindingResponseFields.jsx` | Conduct, response form, evidence and save |
| `/nonconformities` | `Nonconformaties.jsx` | The source spelling differs. A legacy URL with that spelling is also accepted. |
| `/audit` and `/audit/:id` | `Audit.jsx`, `assets/data/auditReportData.js` | Individual report, lifecycle, PDF, evidence, approval action |
| `/approve/:scheduleId` | `Approval.jsx` | Approver decision and rejection email |
| `/audit-reports` | `AuditReports.jsx`, `reportColumns.js` | Selection cards and previews |
| `/myaudits` | `AllReports.jsx` | Audit list, filters, Excel export variants |
| `/reports` | `ThirtySixtyNinety.jsx` | 30/60/90 and reporting views |
| `/metrics` | `Metrics.jsx`, `metricsPrOP.js` | Analytics, grouped counts, chart and workbook exports |
| `/calendar` and `/audit-statuses` | `Calendar.jsx`, `AuditStatuses.jsx` | Scheduling and status views |
| `/admin` | `AdminMenu.jsx` and `components/admin/` | Lookup CRUD, auditor access, standards, customer management |
| `/request-auditor-access` | `RequestAuditorAccess.jsx` | Requesting auditor access is separate from submitting an improvement. |
| `/submit-improvement` | `ImprovementRequest.jsx` | Request form, status list and `?request=` selection |
| `/risk-analysis`, `/edit` and `/view` beneath it | `RiskAnalysis*.jsx` | Year, process area, target group and ratings |
| `/foe` and `/foe/admin` | `FOE.jsx`, `FoeAdminMenu.jsx` | FOE workspace, reports and separate administration |
| `/version-history` | `VersionHistory.jsx`, `VersionHistory.css` | User-visible release notes, maintained separately from Markdown |

## Identity and access

### Identity is a sequence of lookups

1. In the hosted path the authentication proxy forwards an access token. `entraIdentity.js` resolves identity using the configured government Graph profile path. Keep token values and personal profile payloads out of examples and logs shared for diagnosis.
2. `getCurrentUserInfo` tries normalized roster candidates against the separate roster source. Candidate columns are limited to network ID, MyID and email. A successful login can still have no roster match.
3. The roster MyID is used to resolve the schema-specific auditor record. `GET /api/current-user` supplies UI context such as MyID, auditor ID, programs, division, CUI approval, admin and FOE admin indicators. The server uses its own resolved context for permission decisions.
4. A deployment can have the same roster but different auditor rows or grants by schema. A successful local fallback identifies one test identity. It cannot prove that deployed proxy and Graph integration work.
5. Keep role and ID types distinct. `leadAuditorId` and `additionalAuditorIds` use auditor IDs. Approvers and interviewees are compared by MyID in the access helper. Do not coerce a MyID into a number or use a display name as a stable key.

### Permission model in the 3.1.3 source

Read [auditAccess.js](auditAccess.js) together with the endpoint using it. There is no single boolean that answers every question about an audit.

| Relationship | What the helper allows | What to check separately |
| --- | --- | --- |
| Lead or additional auditor | `canManageAudit` through matching auditor ID | Stage, lock, CUI and endpoint-specific validation |
| Administrator | Management when the administrator’s own division belongs to the audit’s division list | Administration of reference data and improvement status has separate guards. Do not assume global edit rights. |
| Program assignment | `canViewAuditByProgram` on any overlapping program | Program visibility alone does not grant management. |
| Division, BU or OU grant | Active auditor and a same-level match on any configured list. The organizational path checks CUI approval. | Same numeric value in a different level is unrelated. The home division is distinct from explicit grants. |
| Interviewee | Additional report visibility for an approved audit with that MyID in the interviewee list | Being interviewed does not grant workflow editing. |
| Approver | Additional report visibility for a matching approval assignment while locked or approved | The caller must supply the relevant schedule IDs. Approval authority is evaluated by the approval endpoint. |
| Archived audit | Excluded by the shared access helper and ordinary audit reads | Data retention and UI visibility are different questions. |

`canEditAudit` excludes cancelled and archived audits and uses management eligibility. A view-only grant does not cancel separate lead or admin rights. Conversely, a visible list entry is insufficient evidence of permission to open sensitive detail. `canAccessAudit` distinguishes report context from entry context. It is not a universal CUI filter for all branches. Review `hasCuiAccess` and route-specific checks for protected detail, evidence and lifecycle operations. Treat aggregate reporting and individual access as distinct contracts.

**Example.** An active auditor’s home division is 3, their explicit BU grant is 12 and a particular audit belongs to division 12 and BU 14. The BU grant does not match division 12. If that audit instead contains BU 12, the grant can provide view access. It does not make the viewer an additional auditor. If the record is CUI, check actual approval separately.

**CUI date.** `AdminMenu.jsx` owns the date state and the create, edit and archive payloads. `AuditorsSection.jsx` renders a date input. The API returns a date-only string or null. Clearing the input sends null. An older update that omits the field preserves its value. Read access still uses `cuiApproved`. A date alone grants nothing. An approved auditor can have a blank date. Preserve this independence unless a future policy explicitly changes it.

## One audit from creation through approval

### Stage versus action

A new schedule is stored at stage 1. That means the next ordinary step is Planning. The screen that writes a stage and the status displayed to a report consumer can have different names. Use [reportStages.js](src/reportStages.js) for Excel stage labels. Do not assume that every dashboard calculates status identically.

| Stored condition | Interpretation | Consequence |
| --- | --- | --- |
| Stage −3 | Archived | Excluded before most displays. Do not reintroduce with an “all” filter. |
| Stage −2 | Cancelled | Can appear through applicable report filters. Ordinary edits are blocked. |
| Stage −1 | Historical | Available in relevant historical views and as an eligible repeat source. |
| `approvedAt` present on an ordinary audit | Approved | Takes precedence over a remaining lock in the report label. |
| `locked = 1` without approval | Pending Approval | Prevent ordinary editing and show approval context. |
| Stage 1 | Scheduled, awaiting Planning | A prefilled scope does not advance the audit. |
| Stage 2 | Planning saved, ready for Conduct | Confirm assignments and required planning content. |
| Stage 3 or 4 without lock or approval | Nonconformities in the shared report helper | Distinguish Conduct save from later nonconformity work in diagnostics. |
| Other | Unknown in the shared helper | Inspect source data before assigning a business meaning. |

`targetStage` identifies a write group. `stage` describes progress. The ordinary grouped update uses `GREATEST` to avoid moving progress backward while editing earlier fields. Special lifecycle operations use their own transitions. The write allowlist lives in `stageColumnGroups` in `mssqlserver.js`. Confirm the create path, grouped update and narrower read projection when adding any field.

### 1. Schedule Entry

- The operator selects New Entry, Edit Entry or Repeat Audit. Edit updates an existing schedule. Repeat uses a visible source to build a new record. Consecutive edits should not require a browser reload.
- Preserve the difference between `auditTypeId`, `intExtId` and `customerId`. Resolve local IDs from actual lookups. Internal/External behavior is inferred from classification labels at relevant boundaries. Do not assume a fixed numeric ID across environments.
- Internal requires a lead auditor. External requires a customer even when Audit Type has a different name. Switching to Internal clears the saved customer. Validate the active lookup and legacy references separately.
- Standard applicability is Internal, External, Both or legacy null. A shared standard should retain a single ID. Switching classification must remove incompatible choices. Renaming an existing standard should not detach historical clauses.
- Functions, programs, sites, divisions, BUs and OUs are separate concepts. The scheduling form uses array-valued fields with some singular names. See the [database field guide](DATABASE-ARCHITECTURE.md#field-shapes). Confirm a mapping against the actual serializer.
- The schedule contains expected dates. Conduct can record actual timing. Check the field behind any month, annual filter or overdue metric. A completion month from an import is not a recorded completion event.
- Schedule creation and editing can trigger notifications. A repeat is a new schedule for workflow purposes. A failed mail attempt requires separate investigation from a failed insert.

### Repeat Audit in detail

The form prefills scheduling information, including dates and assignments that the operator should review. Saving uses `previousScheduleId` and an allowlisted copy of scheduling fields. The source must be available to the user. Historical sources can qualify. Cancelled and archived sources do not. The resulting record has its own schedule ID and starts at stage 1. The link is a database relationship. Do not promise a visible chain viewer.

Test with a completed audit containing questions, evidence, nonconformity details, CARs and approvals. The copy must leave the source intact. It should not acquire the prior findings, submitted state, approvals, evidence associations or previous Planning narrative. Verify the new audit through a fresh read. A completed audit does not automatically schedule its successor. Cadence-based automation is still a separate feature request.

### 2. Planning

`Planning.jsx` fills in scope, FAMA selections, safety, clearance, equipment, training and special considerations. Planning requires scope. The grouped write targets stage 2. A prefilled scope from an SDS upload should be editable here and should survive selection, reset and form initialization. The user still submits Planning. Test selecting two audits in sequence, especially when one has a blank scope, to catch stale state.

### 3. Conduct Audit

`Results.jsx` loads context for the selected audit, reference lists and saved questions. It assembles `questions` and `deletedQuestionIds` alongside Conduct fields for `POST /api/save-audit-results`. The stage-3 group includes overview, standards, programs, interviewees, actual start date, evaluator, program manager, MA lead manager, related items, delay cause, CUI and auditor time. Some fields overlap scheduling. Narrow edits should retain unrelated data.

When moving between audits, reset form values, selected question IDs, deleted sets, loading/error state, collapse state and the currently loaded schedule marker. Avoid applying a late response for audit A to audit B. A view-only user should still be able to retrieve approved-for-view content through the authorized paths.

### 4. Nonconformities and approval

`Nonconformaties.jsx` uses `POST /api/save-nonconformities-data`. Review finding details, CAR references, primary and additional approvers, submission timestamps and the lock together. A stage-4 save and routing for approval have different effects. Look at the submitted lock value. A stage number alone does not tell you whether the audit was sent.

- The report button reads **Approve/Reject Audit**. `Approval.jsx` gets the audit and approval context from `/api/approvals/:scheduleId`. Approval uses a POST. Check the current MyID, approval row, other pending rows and audit-level timestamp.
- **Reject** opens a preaddressed email through `mailto:`. Clicking the button does not by itself prove an email was sent or a rejection status persisted. Do not document an automatic rollback from that action.
- Reminders and unlock/undo actions have their own paths. Check existing approvals and lock/submission fields after undo and resubmission. Do not simply clear a display flag.
- A date mismatch or missing approver may start with roster resolution. A missing task after a role change may instead reflect the list’s role, stage or cache behavior.

### Cancellation, reactivation and archive

`POST /api/audits/:scheduleId/lifecycle` accepts `cancel`, `reactivate` and `archive`. The server checks management, CUI, and pending/approved restrictions. Cancel preserves the prior stage in `stageBeforeInactive` and writes −2. Reactivation restores an eligible saved stage from 1 through 4. Archive writes −3 and retains prior-state information. The normal reactivation action is for cancellation. Do not use it as a general archive reversal. Distinguish audit archive from archiving a personal evidence file or a reference value.

## Questions and findings

**Relationship.** One schedule has many questions. A question can have multiple findings. Each finding can contain multiple evidence IDs and multiple PrOP IDs. Reports can flatten that graph. Count the entity the business question asks about.

| Concept | Stored or mapped identifiers | Maintenance rule |
| --- | --- | --- |
| Question | `questionId`, `scheduleId`, type, source, section, subsection, text and order | An ETQ definition or clause ID is not the saved question ID. |
| Response/finding | `findingId`, legacy `ncId`, `questionId`, response number and sort position | Use the persisted ID to edit. Display position can change. |
| Finding content | Finding type, severity, response, auditor comment, details, AIN | Existing report names such as nonconformances can include several finding types. |
| Document references | `qma`, `sector`, `division`, `other` arrays | These are document associations on findings. They are distinct from organizational assignments on the audit. |
| Evidence | `files` array of file IDs | The binary is held separately. Retain associations across edits. |

The Conduct mapping currently labels 1 Nonconformity, 2 Conformity, 3 OFI and 4 OBS. Keep the numeric mapping, UI labels and PDF rules in agreement. An “external PDF” uses a finding-type filter. It does not certify that information is releasable.

**Question families.** ETQs are configured Every Time Questions. PEQs are Process Evaluation Questions. Standards have clause-based questions. Legacy duplicate ETQ rows can be exposed as PEQs so extra answers remain visible. Avoid deduplicating by displayed text. Repeated wording can belong to different saved objects.

**Write semantics.** Inspect `saveAuditQuestionsForSchedule` and each caller. Its defaults preserve omitted questions, allow explicit deleted question IDs, and replace omitted findings for a submitted question. Callers can change options. Sending only the one edited finding for a question with three responses can therefore remove siblings. Load the correct question and send the intended complete response set. Preserve IDs and verify the resulting nested read and flattened report.

**Worked check.** An audit contains one question with two responses, a conformity and a nonconformity. Both cite document A and file X. A second question cites document B and file Y. That is one audit, two questions, three responses, two distinct audit/document pairs and two distinct linked files. A nonconformity-only PDF may show a single response. A report that counts the joined rows as three audits is wrong.

## Objective evidence

There are two simultaneous requirements. Auditors reuse their own library across audits. Authorized people also need the evidence that the team attached to one audit. The chosen solution retained personal ownership and added a prominent audit-wide download to Conduct.

| Task | Path or source | Scope |
| --- | --- | --- |
| List or upload personal evidence | `GET/POST /api/auditor-files` | Current auditor’s library, including active/archive handling |
| Select files for a response | `Results.jsx` and the response fields | Personal file picker and saved references |
| Retrieve attached evidence | `GET /api/audits/:scheduleId/objective-evidence.zip` | Distinct IDs referenced by saved findings for that audit, from any uploader |
| Retrieve a particular response attachment | `/api/audits/:scheduleId/objective-evidence/:ncId/:fileId/download` | Specific saved relationship checked by the server |
| Inspect evidence in the report | `Audit.jsx` | Selected audit, question and finding context |

The audit ZIP first establishes access using the report-aware path and checks CUI. The query follows the selected schedule’s questions to their findings, parses file IDs, deduplicates them and reads file data. A user who can download the ZIP does not automatically receive someone else’s whole library in the picker. Sharing a file through the ZIP also does not create a new reusable association on another question.

- Uploading alone is insufficient. Attach the file to a response and save. An unsaved change cannot appear in a server-generated ZIP.
- If no attachments exist, Conduct reports that the audit has no saved evidence. A missing/inaccessible audit may also return 404. Check the message and authorized context before interpreting that as an empty ZIP.
- The upload middleware in this snapshot uses memory storage, 50 MiB per file and a 25-file cap. These limits do not guarantee that a full batch will pass upstream limits or fit comfortably in a pod. The download reads selected binaries and the client creates a Blob. Review memory, concurrency, proxy limits and timeouts together before increasing limits.
- Test with two uploaders, an unlinked personal file, repeated attachment of one ID, a second audit, an authorized view-only user and a CUI-restricted case. Use synthetic files and fixtures. Verify the correct ZIP contents and that the form is not accidentally submitted.

## Reports and metrics

### Work backward from the requested output

| Request | Inspect | Common source of differences |
| --- | --- | --- |
| “My audit is missing on the individual report” | `Audit.jsx`, `loadReportAudits`, `report-audits`, selected detail, report-aware access | Summary versus detail, approver/interviewee timing, CUI, stale selection |
| “My Audits is missing a customer” | `AllReports.jsx`, external inclusion toggle, active and historical customer lookup | External and cancelled audits are excluded by default in this view. Customer filtering is conditional. |
| “Excel is missing a column” | Report type, `reportColumns.js`, workbook row construction, `AuditReports.jsx` | The selection card previews at most ten column names. Inspect the file itself. |
| “The stage filter seems wrong” | `reportStages.js`, `AllReports.jsx`, `ThirtySixtyNinety.jsx` | Approval and lock can override ordinary numeric stage labels. Exclusion toggles still apply. |
| “PDF has fewer responses than the screen” | `Audit.jsx`, audience selection, nested versus flattened findings | Internal includes all finding types. External retains nonconformities. |
| “The chart and export counts differ” | Filtered source, date, category, color and export mapping | An audit can belong to several groups. Distinct audit count and summed category counts differ. |

The Audit Reports selection page offers 30/60/90, Planned vs Completed, Rollup Audit Results, Rollup Audit Schedule, Clauses Audited, Processes Audited and Schedule Comments. Check the actual route and `type` parameter. Report variants can represent audits, clauses, findings or other associations. Establish row grain before adding a join. Preserve bounded concurrency, progress feedback and prevention of duplicate export clicks. Verify headers, underlying cell values and row counts, including empty results and multi-valued organization fields.

**Three uses of “external.”** Schedule classification determines requirements such as Customer. The report inclusion control determines which schedules are included. The PDF audience selection changes the displayed finding types. None of these selections independently grants access or makes a document safe to distribute.

### Audits by Stage and PrOP

`Metrics.jsx` defaults to expected start date. The active date field determines eligibility. Actual-start, submitted and approved views can remove records that have not reached the necessary point. Inspect `includeHistorical` and the cancellation branch separately. Stage −3 is filtered at the server in the metrics reads. Bring the same date field, range, organization, historical setting and stage conditions to a comparison.

`ngatReadRoutes.js` provides narrow metrics projections. `src/metricsPrOP.js` builds a map from schedule to distinct document IDs. It accepts the lightweight `propIds` array or existing full finding arrays. Repeated references within one schedule are deduplicated before labeling. Matching document names do not establish identical IDs. Groups can overlap, including color splits.

**Worked count.** Schedule 101 cites document 8 twice and document 9 once. Schedule 102 cites document 8 once. Document 8 has two associated audits. Document 9 has one. There are two unique audits, three distinct audit/document pairs and four raw mentions. If document 10 exists in the catalogue and has no findings, these facts alone cannot establish that an auditor never reviewed it.

### PrOP coverage remains a design question

The requested future report would compare the entire loaded document population to audit activity, including documents with zero recorded activity. It should help reviewers identify possible gaps or repeated attention. The existing stage chart does not establish full coverage. No implementation was authorized as part of the prior review.

Before implementation, agree on the following points with the process owner:

1. Does “audited” mean explicitly reviewed, selected in a finding, attached to a saved response, planned, or part of an approved audit? Can a conforming review leave no document association?
2. Which catalogue is in scope by organization, active status, revision and time? What happens to renamed, retired or superseded records? Use stable IDs and a documented revision policy.
3. What date defines the period? Are in-progress, cancelled, historical and repeated schedules eligible? A repeated schedule with no saved review must not inherit the source’s coverage.
4. At what level are results visible to each viewer? A filtered denominator or restricted evidence can make “zero visible references” very different from “zero activity.”
5. What threshold makes frequency unusual? Avoid classifying a document as overaudited without a defined cadence or risk basis.

A candidate **references** report could start with the eligible catalogue, left join distinct eligible schedule/document pairs, show counts and dates, and keep zero-reference rows. Confirm the underlying association and authorization model first. If explicit reviews are absent from storage, measuring them may require new capture at audit time. Label a reference count honestly until that decision is made.

## Administration and adjacent modules

### Reference data

`AdminMenu.jsx` manages state, payloads and refreshes. Section components render domain-specific fields. Lookups can also be delivered by `referenceDataRoutes.js` in a page bundle. A newly added value may appear through its direct endpoint while one profile still shows stale or incomplete data. Test create, edit, archive and existing-record display where applicable. Validate duplicate names and preserve foreign keys when a label changes.

Auditor management combines roster matching, manual entry, division, approval, optional date, programs, organizational grants and active state. When switching identities clear the previous selection’s state. A request for auditor access is a distinct workflow. It does not itself make someone an auditor.

Standards classification and clause content have different lifecycles. An administrator can create or rename a standard and configure applicability. To diagnose an empty section inspect standard ID, standard text, selected classification, applicable profile and saved audit references. Do not infer production values such as a particular customer or standard from examples.

### Improvement tracking

`improvementOptions.js` supplies Enhancement, Bug Report, Feature Request and Other. The status vocabulary is In Review, In Progress, Completed and Declined. `improvementRoutes.js` registers the three API actions. `src/ImprovementRequest.jsx` handles type/requestor filtering, links and the form.

1. Resolve a roster user. Preserve a stable submission UUID across a retry of the same intended request. The uniqueness key includes requestor MyID. A new request has a new key.
2. `POST /api/submit-improvement` persists the request and returns the saved item. The notification includes a link to `#/submit-improvement?request=<id>`. An email warning can coexist with a saved request. Check for the record before retrying.
3. `GET /api/improvements` returns requests and `canEditStatus`. `PATCH /api/improvements/:id/status` is admin-controlled. The server validates status. The SQL trigger maintains the update timestamp on status change.
4. Keep the development notes complete. The public-facing version page intentionally omits admin status mechanics, timestamps and the extra sentences about initial status and colors.

### Risk and FOE

Risk Analysis uses `RiskAnalysis.jsx`, `RiskAnalysisEdit.jsx` and `RiskAnalysisView.jsx`. Follow the selected risk type, target organization, process area, year, subcategory and rating. When editing or deleting a group, check that scope and year are preserved. `RiskRatings_r` includes comments. The history records comment and hierarchy changes. Verify the exact control and rendering in the target checkout before promising UI parity. A rating and an audit finding are different records.

FOE uses `FOE.jsx`, `FoeAdminMenu.jsx` and `foeAuditRoutesOriginal.js`. Useful reads include `/api/foe-audit-workspace` and `/api/foe-report-data`. Some FOE admin endpoints also live directly in `mssqlserver.js`. Look for `FodeAudits`, `FodeAuditors`, sites, audit areas, shifts, programs, divisions and findings. FOE has its own user and admin mapping. Do not substitute ordinary NGAT auditor IDs. Preserve the schema rewrite described in the database guide.

### Email and links

`queueEmail` calls `sendSmtpEmail` in this source. Its name does not guarantee durable delivery, a background worker, or a transactionally coupled queue. Check the return result, whether suppression applies, and the caller’s handling of failures. Development and staging subjects/banners identify the environment. The special local employee-ID identity suppresses email where that identity context is used. An authenticated development session may still send actual mail. Use approved test recipients or a stubbed transport.

For a broken link, separate the address produced by the server, redirects through sign-in, the resulting hash route, identity resolution and the selected audit. Check links opened with a warm session and a fresh session. Do not share raw tokens, headers, personal details or live audit content in tickets or fixtures.

## Troubleshooting

### A listed audit disappears in Conduct

A prior support case showed a user who could see a schedule in reports, Schedule Entry and Planning but could not find it in Conduct. The case was attributed to a stale list. The 3.1.3 change makes `entry-audits?…` requests bypass both the ordinary resolved cache and in-flight reuse and asks the browser for `cache: 'no-store'`. There is no continuous background subscription.

1. Record the actual running version, schema, route, selected step and sanitized schedule identifier. Check whether the operator means absent row, visible but view-only, blocked detail or a hidden field.
2. Reopen the step and inspect the request URL. `getAudits` uses `entry-audits?type=schedule` for `/schedule` and the selected type or summary for `/entry`. Other routes may use `/audits`. The cache adjustment applies to the entry-list family.
3. Check HTTP status and response shape. The generic `fetchData` helper logs some failures and returns an empty array. A visually empty grid can result from an API error.
4. If absent in the response, verify the read projection, stage, archive/cancel state, current active identity, assignments, grants, CUI eligibility and report-only relationship. Compare list semantics before changing permissions.
5. If present in the response, inspect client filters, ID conversion, stale rows, grid selection, asynchronous load order and step prerequisites. If selection works but details fail, inspect the question/detail request separately.
6. Reproduce with a synthetic schedule, change its assignment or stage in a second session, leave and reopen the step, and verify both grant and revocation without a full reload. Never use a broader data query as a permanent substitute for a correctly scoped workflow list.

### A schedule edit saves once and then stops

Reproduce Edit A → Save → Edit B → Save with no browser refresh. Confirm mode, picked ID, confirmation state, disabled buttons, form reset and callback dependencies. The corrected edit flow clears the new-schedule confirmation state. New and Repeat should still display their next-step link. Check persisted values on both records and verify no unexpected third ID exists.

### PrOP or standards options are unexpectedly empty

First compare the audit’s organization fields in the results projection against the full record. Check Sector, Division, Site, BU, OU and Program IDs and normalize the actual numeric representations. Then check the profile’s reference data and the dropdown predicate. For standards also check applicability, legacy null and Both. For missing text distinguish a loaded standard from populated clauses. Avoid solving a projection defect by widening access or returning the entire table to every page.

### Wrong database, stale release or intermittent load

- Compare the intended image with the running pod image or digest and inspect rollout status in the OpenShift web console. A completed build alone does not establish which image is serving requests.
- Check the selected project, Route destination, proxy, Service, ready endpoints, Deployment environment and mounted configuration. When replacing workloads, preserve the intended links among these objects. Do not delete deployment history just to force a refresh.
- `/healthz` is a simple process response. Check `/api/health` and `/api/healthz` implementations, database connectivity and the actual failing request. `/api/environment` reports mode and audit schema. `/api/current-user` checks the resolved user context.
- Separate initial connection failures, request authorization failures, malformed data and frontend caching. Capture timestamps and sanitized error categories. Avoid copying whole header diagnostics.
- A new column error after updating code is a reason to compare schema metadata with the matching transition. Check for an older partial 3.1.3 migration before attempting any write.

## Change recipes

### Add a field to an existing workflow

Use the certification date and schedule customer as contrasting examples. The first is optional metadata. The second participates in selection rules, validation, historical reporting and exports.

1. Define who owns the value, which screen first writes it, whether later stages may edit it, what “missing” means for old rows, and how it should behave on repeat. Agree on null, empty list, zero and omitted-property behavior explicitly.
2. Choose the narrowest schema change. Include an upgrade path from a previously applied development script. Check compatibility with existing rows, constraints and the old image. Avoid invented defaults for historical records.
3. Trace both initial creation and editing, including archive/reactivate calls that reuse an edit payload. Handle date-only values without accidental timezone shifts. Keep IDs stable when labels change.
4. Check the SQL write allowlist, response mapper, `ngatReadRoutes.js` entry projection and bundled reference profile. A field that is saved but absent from the edit projection can be inadvertently cleared by a subsequent save.
5. Initialize, reset and repopulate the form on selection changes. Include the value in dependencies of callbacks that serialize state. Verify that the previous user’s or audit’s values cannot bleed into the next one.
6. Consider reports, PDF, exported cells, list filters, notifications and scheduled imports individually. A new administrative field should not automatically appear in every consumer. Minimize distribution of restricted or personal data.
7. Add tests for old rows, blank input, valid value, invalid input, clearing a value, an older client that omits it, and editing an unrelated field. Verify a round trip after reload.

### Trace an organization, standard or customer mismatch

Start at the affected schedule. Record the stored IDs and whether each field is scalar or list-valued. Compare with the correct lookup table in the same schema. Verify the lookup is still available for historical rendering. Next inspect the profile response and component filter. Changing Division, BU or OU can prune ineligible children in `Schedule.jsx`. An unspecified parent can leave that level unrestricted. Verify the actual hierarchy before adding a new lookup row or changing the comparison.

When an operator says “the name is wrong,” identify whether the issue is a duplicate lookup, wrong parent, invalid ID/name pair in a workbook, stale bundle, renamed reference or wrong environment. A spelling alias approved for a workbook is not automatically an instruction to rename a shared master record.

### Read the right level of detail

| Starting point | What it is for | What it cannot establish alone |
| --- | --- | --- |
| `/api/home-lookahead` | Home scheduling summary | Complete assignments and every response |
| `/api/entry-audits?type=…` | Fields needed by a particular entry step | Full report contents or all approval relationships |
| `/api/reference-data?profile=…` | Several lists for a chosen page | That a standalone lookup endpoint is absent if a bundle key is missing |
| `/api/report-audits` | Accessible report selection | The contents of every selected report or evidence file |
| `/api/audits/:scheduleId` | Individual record in its route context | Whether a specific person may edit a different workflow step |
| `/api/audit-questions/:scheduleId` | Nested saved questions and responses | Personal ownership of every attached file |
| `/api/nonconformances/:scheduleId` | Compatibility representation of findings | A distinct question or audit count without grouping |
| `/api/metrics/audits` and `/api/metrics/findings` | Narrow analytics inputs | Individual access eligibility or proof of a document review |

### Test map for the next change

| Test source | Scope |
| --- | --- |
| [Identity](tests/entraIdentity.test.js) | Forwarded identity, profile resolution and local identity cases |
| [Auditor access](tests/auditorViewAccess.test.js) | Same-level org matches, revocation and workflow/report pickers |
| [Repeat scheduling](tests/repeatSchedule.test.js) | Allowed source, excluded state and isolation of the new schedule |
| [Improvement routes](tests/improvementRoutes.test.js) | Retry key, notification failure, required inputs and status permissions |
| [Metric categories](tests/metricsCategories.test.js) | Distinct PrOP pairs and fields in lightweight metrics responses |
| [Audit report data](tests/auditReportData.test.js) | Summary and selected-detail loading behavior |
| [Export tasks](tests/exportTasks.test.js) and [All Reports export](tests/allReportsExport.test.js) | Export helpers, concurrency and workbook behavior |

These are useful for fast feedback. A test exercising an extracted handler with fake clients does not validate SQL Server syntax, actual identity resolution, database grants or SMTP delivery. For example, repeat scheduling tests read sections of `mssqlserver.js` as text. If moving the implementation, update those tests to follow the executing code.

### Keep the development and release records distinct

`package.json` has a package version independent of the application release number. The in-app release list, Markdown history, migrations, source revision, compiled app and deployed image can move independently. For a parity check compare the behavior and files, especially when commit IDs differ between checkouts. A prior development session, an email saying “added to admin” and a successful code review do not establish that a lookup exists in the current database.

A useful verification record contains the change being checked, environment, application revision, applied database transition, test role, expected outcome, actual result, and remaining unknowns. Keep it free of live evidence and individual names.

## Regression scenarios

Use existing Node tests and isolated fixtures first. These are suggested acceptance scenarios for changes touching the named area. They are not claims that an integration environment has passed them.

| Scenario | Expected result |
| --- | --- |
| Internal without lead, External without customer | Both invalid in their respective cases. A valid External schedule does not acquire a fabricated lead. |
| Switch Internal to External with Internal-only and Both standards | Incompatible selections cleared, Both remains eligible. |
| Edit two existing schedules | Both persist under their own IDs without manual refresh. |
| Repeat a historical schedule | New stage-1 ID linked to source. Source unmodified and prior findings absent. |
| Repeat cancelled or archived source | Unavailable or denied. |
| Save Planning on imported SDS schedule | Existing scope visible and editable. Planning advances only through explicit workflow action. |
| Edit earlier stage of later audit | Unrelated fields, findings and later progress retained. |
| Organizational match and mismatch | Same-level active grant provides view access. Unrelated grants do not. Revocation takes effect on fresh reads. |
| CUI date without approval, approval without date | Date alone grants nothing. Blank date does not revoke approval. |
| Add, edit and remove one response among siblings | Persisted IDs and unaffected files survive reloading and exporting. |
| Two auditors attach evidence to one audit | Authorized ZIP contains saved linked IDs once, including other uploader’s evidence. Personal library remains personal. |
| Submit, remind, approve, undo and resubmit where allowed | Verify per-approver rows, stage, lock and timestamps after each applicable operation using test mail. |
| Same improvement retried after a failed notification | One stored submission per requestor/key. Only authorized administrators can change status. |
| Excel and metrics comparison | Same population and date semantics, explicit stage and external choices, correctly deduplicated PrOPs. |
| Narrow window and desktop | Forms and buttons remain usable. Release notes keep headings with lists and no forced matching row height. |

## Open decisions

| Topic | Prior decision or unresolved point |
| --- | --- |
| PrOP coverage | Deferred for definition. See the proposed questions above. |
| Shared evidence picker | The selected solution is per-audit download. Reassigning file ownership, copying binaries or enabling direct selection of a teammate’s library would be a new decision. |
| Certification rules | Optional date only. Expiry, reminders, required dates and automated revocation have not been specified. |
| Recurring audits | Manual repeat is implemented. Frequency, triggering event, overlap handling, changed assignments and automatic reminders remain undefined for automation. |
| Program refresh | Workbook tool exists. A direct IPRS connection and automatic refresh have not been established. Confirm ownership and source semantics before designing a sync. |
| Annual schedule upload | Two tailored workbook adapters exist. A universal template, self-service app upload and rollout across all sites remain separate scope. |
| Live reference data | Whether a specific customer, auditor, standard or site is present and active must be checked in the intended environment. No sample ID proves it. |
| Operational readiness | Confirm applied SQL, deployment, actual mail behavior, upload completion and stakeholder acceptance independently. |

## Working agreements

- Keep NGAT, FOE within NGAT, and unrelated analytics projects distinct. Do not import assumptions, tables or metrics from a different application.
- Prefer functional labels. Avoid promotional subtitles and naming requestors in release notes. Treat screenshots as evidence of a workflow or symptom at a point in time.
- Preserve exact IDs and historical rows. A blank optional workbook value, an unresolved lookup and an intentionally excluded row should be distinguishable in review output.
- Prefer read-only diagnostics and parameters before proposing data changes. Explain the business effect of a migration. Keep schema choice explicit and production safeguards intact.
- For operational instructions use the OpenShift web console where possible. Do not assume shell or cluster-admin access.
- Update `src/VersionHistory.jsx` when a user-visible behavior changes. Keep implementation detail, caveats and migration steps in `VERSION-HISTORY.md`, this handoff, the database guide or the import guide. Keep only the latest release marked current. Do not create a release number without a release decision.
- On completion report what changed, where it changed, checks run, checks skipped, required SQL or configuration and whether anything was deployed. Separate a prepared change from a verified rollout.

### Suggested first task for a new maintainer

Read this guide and compare it with the current checkout. Trace one synthetic schedule from `Schedule.jsx` through the stage-1 writer to the Planning projection, then trace the same ID through the Conduct question read and report picker. Record discrepancies, affected files and a small test plan. Keep the exercise read-only. This establishes whether the source, migrations and runtime agree before making the first functional change.
