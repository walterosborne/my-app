# NGAT data architecture and SQL transitions

**3.1.3 development baseline · December 2026**  
[Engineering guide](NGAT-HANDOFF.md) · [Runtime](OPENSHIFT-NGAT.md) · [Release history](VERSION-HISTORY.md) · [Workbook tools](tools/IMPORTS.md)

Use the live catalog in the authorized environment for definitive column types, constraints and deployment state. This guide explains what the source expects. It does not assert that any transition has run.

## Connections and environment boundaries

The React client calls Express through `/api`. [mssqlserver.js](mssqlserver.js) opens two SQL Server pools. Audit and FOE data use the audit connection (`auditserver`, `auditdb`, `audituser`, `auditpassword`). The directory lookup uses the roster connection (`server`, `database`, `user`, `password`). An auditor is an application identity linked through a roster MyID. A roster match does not imply an auditor row. Verify both connections when login succeeds and workflow permissions are empty.

[environment-config.js](environment-config.js) selects the runtime mode from `NGAT_ENV`. Names containing “ForHost” survive for compatibility. The host argument does not select a database.

| Explicit mode | Application schema | Scope |
| --- | --- | --- |
| `dev` or `development` | `dev` | Development |
| `stg` or `staging` | `stag` | Legacy runtime staging. Current 3.1.2 and 3.1.3 scripts accept only dev and dbo. |
| `prod` or `production` | `dbo` | Production |

Set the mode explicitly. The local non-production default for a missing mode does not establish a safe SQL target for another process. Inspect `GET /api/environment`, the startup mode/schema log and the actual database connection. Never infer the target from the Route, namespace, local port, banner color or a script filename.

### SQL adapter details

- The application uses SQL Server. `prepareSql` adapts positional `$1` parameters to bound names like `@p1`. `applyReturningClause` handles specific INSERT and UPDATE patterns using SQL Server OUTPUT. These are application conventions. Do not paste the unconverted syntax into SSMS.
- `normalizeRow` lowercases returned keys. Full and lightweight mappers restore API representations. Adding a SQL column can require edits to the select list, mapper, access projection, bundle, form, serializer, server allowlist, report and import code.
- `pool.query` enables schema processing. `pool.queryWithSchema` supplies an explicit schema. `applyAuditSchemaToSql` qualifies unqualified `*_r` identifiers and redirects recognized qualified FOE `Fode*` names. Treat the rewrite as pattern-based. Inspect generated SQL for new query shapes. Standalone SQL and notebooks do not use this adapter.
- `getCurrentAuditSchema` has a production fallback when request context is missing. For work outside the usual HTTP path, explicitly establish the intended schema. Never assume the process’s development setting automatically follows a detached job or direct database driver.
- `pool.connect()` provides a transaction-aware wrapper. Keep related writes on the same client. Check all early returns for rollback, all success paths for commit and error paths for cleanup. Outbound SMTP is a separate side effect.
- Affected row counts and returned records are distinct. Check both. When changing trigger-bearing tables review SQL Server OUTPUT restrictions and the exact generated statement. An existing trigger can matter even for an update that appears correct in isolation.

## Relationship map

| Logical owner | Child or reference | Key and meaning |
| --- | --- | --- |
| `audits_r` | `audits_r` | `previousScheduleId` links a repeat to its source `scheduleId`. The repeated audit is independent. |
| `audits_r` | `audit_questions_r` | One `scheduleId` can own many saved questions. |
| `audit_questions_r` | `audit_findings_r` | One `questionId` can have several responses, ordered separately. `findingId` also appears as `ncId` in compatibility payloads. |
| `audit_findings_r` | `auditor_files_r` | `files` contains file-ID references. Follow the question to establish the audit. A file can be reused. |
| `auditors_r` | `auditor_files_r` | Personal library ownership by `auditorId`. Do not infer audit membership from uploader identity. |
| `audits_r` | `approvals_r` and `cars_r` | Approval assignments and corrective action records are separate child sets. Joining both at once can multiply rows. |
| `audits_r` | `customers_r`, `int_ext_r`, `audit_types_r` | Customer ID, classification and audit type are distinct. Preserve historical customer links when a customer is inactive. |
| `auditors_r` | `auditor_program_assignments_r` | Program grants are associations. Organizational view-only grants are separate JSON lists on the auditor. |
| `roster_r` | `auditors_r` | MyID links the separate roster identity to the application account. Resolve across the correct connections. |
| `standards_r` | Saved standard IDs and clause content | Name and applicability can change without changing the ID. Null is a legacy classification. |
| `improvement_requests_r` | Requestor and submission key | One request per requestor/key. Status and time are persisted even when notification fails. |
| `RiskRatings_r` | Organization, process area, subcategory and year | Review replace/delete scope and preserve comments. |
| FOE `Fode*` tables | FOE-specific lookup and audit records | FOE uses its own user and reference IDs within the selected environment. |

### Field shapes

| Field | Interpretation at the application boundary |
| --- | --- |
| `scheduleId`, `previousScheduleId` | Current and prior record identifiers. A title or Excel index is not a database key. |
| `sectorId`, `auditTypeId`, `intExtId`, `customerId`, `leadAuditorId` | Scalar values in the current schedule mapper. |
| `divisionId`, `functionId` | Numeric lists despite singular names. Do not turn a one-element list into a scalar when writing a schedule. |
| `siteIds`, `programIds`, `businessUnitIds`, `operatingUnitIds`, `standardIds`, `additionalAuditorIds` | Numeric lists. Inspect normalized JSON and legacy representation before joining. |
| `intervieweeIds`, approver MyIDs | String identities. Preserve formatting and do not substitute an auditor ID. |
| `viewDivisionIds`, `viewBusinessUnitIds`, `viewOperatingUnitIds` | Nullable JSON arrays on auditors. Match IDs only against the corresponding audit dimension. |
| `expectedStartDate`, `expectedCompletionDate`, `startDate` | Planned dates and recorded start serve different purposes. Compare the date used by the consuming view. |
| `stage`, `stageBeforeInactive`, `locked`, `submittedAt`, `approvedAt` | Interpret together. Use [workflow semantics](NGAT-HANDOFF.md#stage-versus-action). |
| `cui`, `cuiapproved`, `cuiCertificationDate` | Audit restriction, auditor approval and optional date-only metadata respectively. |
| `active`, `archived` | Older file schemas can use different flags. The file-status helper inspects available columns. Do not assume identical polarity. |

The API accommodates several historical array shapes. For a diagnostic, inspect actual stored values before using OPENJSON. Handle null and invalid JSON separately. Preserve unmapped rows during reconciliation. Avoid substring joins that make ID 1 match 11. Count distinct schedule IDs for audit totals. Flatten at the level needed by the output and aggregate child sets separately.

## Upgrade sequence

The following is a dependency map. Do not run the entire history against an existing installation. Inspect schema and current application revision first.

1. **Existing environment or authorized refresh.** The historical development bootstrap was referred to as “copy R and FO between schemas” followed by the Kubernetes script. A schema copy can replace existing work and copy sensitive data. Use the approved local procedure only when a refresh is actually requested. Check direction, backups, masking, constraints, triggers, identity properties and defaults. An ordinary code update does not require a refresh.
2. **Legacy to Kubernetes-era database.** [Archived consolidated script](sql/archive/kubernetes-script.sql) handles lifecycle backup, hierarchy fields, created-date defaults, legacy standards mapping, normalized question/finding migration and risk comments. It references legacy `nonconformances_r` and preserves legacy ncId values as finding IDs. Validate historical mappings such as ISO9001 before use. **This script also cancels qualifying old Planning records before August 1, 2026 by setting stage −2.** It is a data-changing migration. That operation is distinct from marking historical stage −1. Review the exact predicate and affected counts first.
3. **3.1.1.** [Archived classification script](sql/archive/3.1.1-standard-classification.sql) supplied Internal/External applicability. Preserve existing classifications and IDs. An older script cannot be assumed compatible with later Both values.
4. **3.1.2.** [Customer and standards transition](sql/3.1.2-customer-selection.sql) adds the customer lookup, nullable audit reference and relationship, and handles a missing standardScope column. Check the target type and existing data. Validate that required customer rows were actually provisioned.
5. **3.1.3.** [Current transition](sql/3.1.3-auditor-view-access.sql) expects the earlier standardScope column. It adds auditor view selections and nullable certification date, creates or adjusts improvement tracking and its status trigger, adds the repeat source relationship and permits Both. Its filename covers only the earliest part of the release. If an earlier revision ran, compare every item below. Review and apply the current script through the normal change process before running dependent code.
6. **After a transition.** Verify actual columns, types, defaults, constraints, trigger state, affected rows and app behavior. Record the exact applied script revision alongside the image revision. Reverting an image does not undo database changes. Review backward compatibility before rollback.

Current 3.1.2 and 3.1.3 SQL files start with `@TargetSchema = N'dev'` and `@AllowDbo = 0`. A production target needs both explicit selection and authorization. Do not commit a locally armed copy. Transactional DDL still requires planning for active users, locks and recovery.

### 3.1.3 acceptance checks

- Existing auditors start without unintended grants. Date column is nullable DATE. Grant columns accept the intended array form. Validate actual IDs through the server.
- Improvement status defaults to In Review. Allowed states include In Progress, Completed and Declined. The requestor/submission key is unique. Check the status-change trigger and both UTC timestamps.
- Schedule ID uniqueness supports the nullable reference back to the same table. Existing ordinary schedules need no invented predecessor. Check the relationship against orphaned references.
- Standards allow null, Internal, External and Both. Verify the actual constraint definition. An object name alone does not prove its definition.
- Recheck role-based visibility, both classification paths, repeat behavior and a saved improvement after release. Use approved test data.

## Read-only checks

These examples deliberately use dev and return metadata or aggregate counts. Execute only on an authorized connection. They are diagnostics, not migration scripts. Metadata visibility can be permission-dependent.

```sql
SELECT DB_NAME() AS connected_database, SCHEMA_ID(N'dev') AS dev_schema_id;

SELECT t.name AS table_name, c.name AS column_name,
       TYPE_NAME(c.user_type_id) AS sql_type, c.max_length,
       c.is_nullable, c.is_identity
FROM sys.tables AS t
JOIN sys.columns AS c ON c.object_id = t.object_id
WHERE t.schema_id = SCHEMA_ID(N'dev')
  AND (
    (t.name = N'auditors_r' AND c.name IN
      (N'viewDivisionIds', N'viewBusinessUnitIds', N'viewOperatingUnitIds',
       N'cuiCertificationDate', N'cuiapproved'))
    OR (t.name = N'audits_r' AND c.name IN
      (N'scheduleId', N'previousScheduleId', N'customerId', N'stageBeforeInactive'))
    OR (t.name = N'standards_r' AND c.name = N'standardScope')
    OR t.name IN (N'improvement_requests_r', N'customers_r')
  )
ORDER BY t.name, c.column_id;

SELECT OBJECT_NAME(o.parent_object_id) AS parent_table, o.type_desc, o.name
FROM sys.objects AS o
WHERE o.parent_object_id IN
      (OBJECT_ID(N'dev.audits_r'), OBJECT_ID(N'dev.standards_r'),
       OBJECT_ID(N'dev.improvement_requests_r'), OBJECT_ID(N'dev.auditors_r'))
  AND o.type IN ('C','D','F','TR','UQ','PK')
ORDER BY parent_table, o.type_desc, o.name;
```

After confirming the table and column shapes, compare baseline totals with the intended change. This groups by stored stage and flags. It deliberately includes inactive rows and is not the UI status algorithm.

```sql
SELECT stage, locked,
       CASE WHEN approvedAt IS NULL THEN 0 ELSE 1 END AS has_approval_date,
       COUNT_BIG(*) AS schedules
FROM dev.audits_r
GROUP BY stage, locked, CASE WHEN approvedAt IS NULL THEN 0 ELSE 1 END
ORDER BY stage, locked, has_approval_date;

SELECT COUNT_BIG(*) AS missing_repeat_sources
FROM dev.audits_r AS child
LEFT JOIN dev.audits_r AS parent ON parent.scheduleId = child.previousScheduleId
WHERE child.previousScheduleId IS NOT NULL AND parent.scheduleId IS NULL;

SELECT COUNT_BIG(*) AS findings_without_questions
FROM dev.audit_findings_r AS f
LEFT JOIN dev.audit_questions_r AS q ON q.questionId = f.questionId
WHERE q.questionId IS NULL;
```

If a check fails, capture only the necessary diagnostic facts, isolate the affected workflow and investigate before any repair. Never infer a backfill value from a UI label alone.
