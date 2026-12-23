# NGAT workbook import guide

[Engineering handoff](../NGAT-HANDOFF.md) · [Schema and migration notes](../DATABASE-ARCHITECTURE.md)

These are operator-run Python tools. They issue SQL through a separate connection. They have no dependency on the page currently open in NGAT. **An Excel review run of a schedule notebook still needs database reads. The program notebook has a write-capable final cell.** Never treat “Run All” as a universal preview.

## Choose the correct tool

| Purpose | Source | Location and configuration | Default behavior |
| --- | --- | --- | --- |
| Add programs and approved lookup entries | [Program notebook](programs/upload_programs.ipynb) | Start inside checkout. Uses repository-root `.env` and workbook path in notebook. | Final cell runs a transaction against the selected schema. No schedule-style preview flag. |
| SDS annual schedules | [SDS notebook](schedules/upload_sds_schedules.ipynb) and [config](schedules/sds_schedule_config.py) | Notebook, config, source workbook and `ngat.env` together. Use that working directory. | `WRITE_TO_SQL = 0` generates a review workbook. |
| WS annual schedules | [WS notebook](schedules/upload_ws_schedules.ipynb) and [config](schedules/ws_schedule_config.py) | Same-folder convention with WS-specific config. | `WRITE_TO_SQL = 0` generates a review workbook. |

Use a compatible Python kernel with pandas, openpyxl, python-dotenv, SQLAlchemy, pyodbc and the SQL Server ODBC driver expected by the connection code. Check the working directory and loaded config after restarting a kernel. Keep filled configs, workbook contents, credentials, employee identifiers, outputs and executed cells inside their approved data boundary. Commit only sanitized templates and intentional code changes.

### Before touching a workbook

1. Confirm the division, schedule year, workbook revision, exact tab, intended schema, operator authorization and purpose. Keep an immutable source copy. Do not sort it after assigning index-based overrides.
2. Check the actual notebook connection’s server, database and target schema without printing connection strings. The application’s `NGAT_ENV` does not control these scripts. Both schedule configs default to `dev` with `ALLOW_DBO = 0`. Production requires explicit selection and the correct override. Schedule writes also require the write switch.
3. Read the lookup rows from the intended schema. Confirm IDs, labels, active flags, scope, parent IDs and duplicate labels. Do not transplant IDs from a screenshot or another schema. Use auditor IDs in auditor dictionaries, not roster MyIDs.
4. Confirm whether this is a first load, correction or rerun. The tools insert rows. They do not reconcile removals from a later workbook, update every matching record or replace the annual schedule.
5. Review synthetic samples for missing, duplicate, multiline, numeric-looking and typed Excel values. Check that formula results are populated where cached workbook values are used. A missing cached result is different from an intentionally blank input.

## Program load

The program notebook searches upward for `mssqlserver.js`. Its sample path is `Dec 2026 Programs.xlsx` and sheet `Data`. Change the local path as needed. Columns A–G are program name, Division label and ID, Business Unit label and ID, Operating Unit label and ID. Preserve the expected order. The reader normalizes headers and checks whole-number IDs.

**Before running the upload cell**, inspect the candidate rows and six exception lists. The three misspelling lists contain pairs of existing database ID and approved workbook spelling. The three new-organization lists contain official names. Comparisons trim surrounding space and normalize case.

| Input condition | Expected interpretation |
| --- | --- |
| Known ID and matching label | Keep the ID. |
| Known ID and mismatched label | Require a reviewed spelling exception for that ID, or correct the workbook. Never match on resemblance alone. |
| Approved new name | Resolve or create the official name and use its resolved ID. This can override an incoming blank or different ID. |
| Other blank ID | Can remain unassigned. Verify that the omission is intentional. |
| Existing program with same name and division | Skip, including an archived program. Inspect skipped rows before assuming the desired association exists. |

`NEW_DIVISIONS`, `NEW_BUSINESS_UNITS` and `NEW_OPERATING_UNITS` can create listed names even when absent from the workbook. An exception list is therefore part of the proposed write set. Resolve divisions before BUs and BUs before OUs. The code derives available parent associations from corresponding workbook rows. New divisions do not automatically receive a sector. Confirm the resulting hierarchy before downstream use.

The upload uses a batch transaction. It prints additions, inserted/skipped counts and skipped source rows. This operation does not assign sites or auditors. The original planning discussion treated production organization creation as a separate decision. The presence of a dbo guard does not establish approval to create reference data in production. Review the actual lookup changes and production policy before any such operation.

## Shared schedule workflow

1. Fill the local config. Set `TARGET_SCHEMA`, `ALLOW_DBO` and `WRITE_TO_SQL` deliberately. Use review mode first. Keep credentials in `ngat.env`.
2. Run from the correct folder. The parser checks the workbook layout and derives an **Audit Index** before configured exclusions. That index is local to the source revision. Excel row, Audit Index, source Audit ID, generated title and SQL `scheduleId` are distinct.
3. Use `EXCLUDE_INDEX` with positive integer keys and short reasons. Exclusions intentionally disappear from the review sheets and proposed SQL batch. Reconcile them separately. A configured audit-type exclusion can remove additional rows in WS.
4. Read the review output. Resolve each blocking issue or explicitly exclude that source item. A row with optional mapping notes can still be inserted. Validate those blanks with the data owner before proceeding.
5. The schedule title check compares trimmed case-normalized titles with existing rows. The write path repeats the check with locking inside the transaction. A duplicate is an issue to investigate. Do not merely alter punctuation to make an existing audit pass.
6. Only for an approved write, rerun the validated source/config in the intended environment with the write flag enabled. A blocking issue in any included row prevents the batch. There is no automatic “write only the green rows” behavior. Turn the switch back off for future reviews.
7. Reconcile expected and actual records through a fresh read. The direct SQL path does not call the app’s schedule-save notification handler. Do not claim scheduling emails were sent. Check any environment-specific triggers separately.

### Review sheets

| Sheet | How to read it |
| --- | --- |
| Original | Source values with an index for cross-reference. SDS preserves original row heights where carried over. Retain the actual source workbook separately. |
| Processed | Human-readable proposed rows. Notes explain optional omissions. Confirm actual labels, organization, titles, dates and auditor names. |
| Unuploadable | Source rows requiring correction. Filter validation issues and inspect highlighted cells. A workbook layout error or invalid global config can stop processing before any sheet is generated. |

For a successful review, reconcile candidate rows minus distinct exclusions against Processed plus Unuploadable. Compare by Audit Index rather than row position. Keep optional-warning counts separate from rejected-row counts. Rebuild the review after a mapping change.

## SDS field decisions

| Source or config | Destination or behavior |
| --- | --- |
| Process Area, Subprocess, Audit ID | Nonempty pieces form the title separated by ` - `. Keep the source Audit ID for reconciliation. |
| Completion | Expected start is the first of the preceding month. Expected completion is the last of the supplied month. January crosses the year boundary. |
| Process Area | Map through `FUNCTION_IDS` to the function selection. It is not a standard or an audit type. Normalize multiline and whitespace variations consistently. |
| Site and Type | Use `SITE_IDS` and `AUDIT_TYPE_IDS` with target-schema validation. |
| Sector and SDS division | Configured sector ID and a JSON division list. Keep these shapes distinct. |
| BU and Program | Optional mappings. An unmapped optional value can be left blank with a review note. OU and additional auditors are empty lists in this adapter. |
| Lead Auditor | Check the audit-specific override first, then name dictionary, then an unambiguous active name match. Despite its name, `LEAD_AUDITOR_BY_TITLE` is checked with the audit ID argument. |
| Classification and standard | Internal lookup and validated `AS9100_STANDARD_ID`. Confirm project-specific requirements before changing defaults. |
| Notes and Scope | Notes feed schedule comment. Scope prefills Planning. The inserted record stays at stage 1. |

For an isolated Process Area failure inspect the exact saved string, line breaks, punctuation and normalized config key before adding aliases. Verify the destination function exists. The “Process Area/Function” review label describes the same translation. If scope is present in SQL but blank in Planning, inspect the Planning projection and form initialization.

## WS field decisions

- The reader expects its particular header/legend layout, including Audit Type, Audit Topic, Location, Standards, Audit Lead, Internal Auditor and Jan through Dec. A shifted month band requires parser review.
- Titles follow `PREFIX-YEAR-001 - Topic` with the original Audit Index padded to three digits. A resort can change titles, override targets and duplicate detection.
- Only one nonempty planned month marked P qualifies. Expected dates use the first and last day of that same month. Other markers and multiple months require review. This is different from SDS.
- The intended exclusion is the Corporate-DS type. The checked-in `EXCLUDE_AUDIT_TYPES` template can be empty. Configure the exact source label locally and verify normalized matches before running. Keep External audits eligible. Do not silently exclude them because of missing customer data.
- `AUDIT_TYPE_ID` is the NGAT audit type. `INT_EXT_ID` and `EXTERNAL_INT_EXT_ID` identify classification. A source external label selects the external path. Use `CUSTOMER_BY_INDEX` or the reviewed `EXTERNAL_CUSTOMER_ID` for an active customer. Never infer an organization from a generic external label.
- `AUDITOR_IDS` maps names to auditor IDs after normalization. Trailing parenthetical availability notes are stripped by the supported pattern. Audit Lead is the lead. Internal Auditor supplies an additional auditor when valid and different from the lead. A missing internal lead blocks the row. Review optional omissions on external rows and unmapped additional auditors.
- Confirm `SITE_IDS`, `STANDARD_IDS`, `DEFAULT_STANDARD_ID` and `FUNCTION_ID`. A standard must apply to the selected classification or Both. Check BU selection. The current insert leaves OU and programs as empty lists and comment empty. Do not assume SDS scope handling exists here.

### Reconciliation examples

For 105 source candidates with three distinct exclusions, expect 102 included rows. If 98 are Processed and four Unuploadable, the write is still blocked. After correction a clean 102-row batch should produce 102 new schedules if the target has not changed. A second run should identify the existing titles. If counts differ, stop and compare the original review, source revision, effective config and committed IDs.

For a wrong mapping discovered after a write, preserve the exact source-to-schedule mapping and check for Planning, findings or approvals added since import. Prepare a narrowly scoped correction for review. A broad delete by prefix or calendar year can remove unrelated or newly edited records.
