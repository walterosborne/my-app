/*
NGAT 3.1.3 — Auditor view access and tracking for improvements and repeat audits.
Run in the audit database. Existing auditors start with no organizational grants.
*/
SET NOCOUNT ON;
SET XACT_ABORT ON;

DECLARE @TargetSchema SYSNAME = N'dev';
DECLARE @AllowDbo BIT = 0;

IF @TargetSchema IS NULL OR @TargetSchema NOT IN (N'dev', N'dbo')
    THROW 50340, 'Choose dev or dbo as the target schema.', 1;
IF @TargetSchema = N'dbo' AND ISNULL(@AllowDbo, 0) <> 1
    THROW 50341, 'Set @AllowDbo = 1 to alter dbo.', 1;

DECLARE @Auditors NVARCHAR(260) = QUOTENAME(@TargetSchema) + N'.[auditors_r]';
IF OBJECT_ID(@Auditors, N'U') IS NULL
    THROW 50342, 'auditors_r is missing in the selected schema.', 1;

BEGIN TRY
    BEGIN TRANSACTION;
    IF COL_LENGTH(@Auditors, 'cuiCertificationDate') IS NULL
        EXEC (N'ALTER TABLE ' + @Auditors + N' ADD cuiCertificationDate DATE NULL;');
    IF COL_LENGTH(@Auditors, 'viewDivisionIds') IS NULL
        EXEC (N'ALTER TABLE ' + @Auditors + N' ADD viewDivisionIds NVARCHAR(MAX) NULL CHECK (ISJSON(viewDivisionIds) = 1 AND LEFT(viewDivisionIds, 1) = N''['');');
    IF COL_LENGTH(@Auditors, 'viewBusinessUnitIds') IS NULL
        EXEC (N'ALTER TABLE ' + @Auditors + N' ADD viewBusinessUnitIds NVARCHAR(MAX) NULL CHECK (ISJSON(viewBusinessUnitIds) = 1 AND LEFT(viewBusinessUnitIds, 1) = N''['');');
    IF COL_LENGTH(@Auditors, 'viewOperatingUnitIds') IS NULL
        EXEC (N'ALTER TABLE ' + @Auditors + N' ADD viewOperatingUnitIds NVARCHAR(MAX) NULL CHECK (ISJSON(viewOperatingUnitIds) = 1 AND LEFT(viewOperatingUnitIds, 1) = N''['');');
    DECLARE @Requests NVARCHAR(260) = QUOTENAME(@TargetSchema) + N'.[improvement_requests_r]';
    IF OBJECT_ID(@Requests, N'U') IS NULL
        EXEC (N'CREATE TABLE ' + @Requests + N' (
            improvementId INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
            requestorMyId NVARCHAR(128) NOT NULL,
            requestorName NVARCHAR(256) NULL,
            submissionKey UNIQUEIDENTIFIER NOT NULL,
            improvementType NVARCHAR(32) NOT NULL CHECK (improvementType IN
                (N''Enhancement'', N''Bug Report'', N''Feature Request'', N''Other'')),
            reason NVARCHAR(MAX) NOT NULL,
            status NVARCHAR(32) NOT NULL,
            requestedAt DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            updatedAt DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            UNIQUE (requestorMyId, submissionKey)
        );');

    -- Earlier 3.1.3 installs used SQL Server-generated names for these constraints.
    DECLARE @RequestTableId INT = OBJECT_ID(@Requests, N'U');
    DECLARE @StatusColumnId INT = COLUMNPROPERTY(@RequestTableId, N'status', 'ColumnId');
    DECLARE @OldDefault NVARCHAR(258), @OldStatusCheck NVARCHAR(258);
    SELECT @OldDefault = QUOTENAME(name) FROM sys.default_constraints
        WHERE parent_object_id = @RequestTableId AND parent_column_id = @StatusColumnId
          AND name <> N'DF_improvement_requests_r_status';
    SELECT @OldStatusCheck = QUOTENAME(name) FROM sys.check_constraints
        WHERE parent_object_id = @RequestTableId AND parent_column_id = @StatusColumnId
          AND is_system_named = 1 AND definition LIKE N'%Submitted%';
    IF @OldDefault IS NOT NULL
        EXEC (N'ALTER TABLE ' + @Requests + N' DROP CONSTRAINT ' + @OldDefault);
    IF @OldStatusCheck IS NOT NULL
        EXEC (N'ALTER TABLE ' + @Requests + N' DROP CONSTRAINT ' + @OldStatusCheck);
    EXEC (N'UPDATE ' + @Requests + N' SET status = N''In Review'', updatedAt = SYSUTCDATETIME()
           WHERE status = N''Submitted'';');
    IF NOT EXISTS (SELECT 1 FROM sys.default_constraints WHERE parent_object_id = @RequestTableId AND parent_column_id = @StatusColumnId)
        EXEC (N'ALTER TABLE ' + @Requests + N' ADD CONSTRAINT DF_improvement_requests_r_status DEFAULT N''In Review'' FOR status;');
    IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE parent_object_id = @RequestTableId AND name = N'CK_improvement_requests_r_status')
        EXEC (N'ALTER TABLE ' + @Requests + N' WITH CHECK ADD CONSTRAINT CK_improvement_requests_r_status
               CHECK (status IN (N''In Review'', N''In Progress'', N''Completed'', N''Declined''));');

    -- Keep the displayed update time accurate when a maintainer changes status in SQL.
    DECLARE @StatusTrigger NVARCHAR(260) = QUOTENAME(@TargetSchema) + N'.[tr_improvement_request_status_updated]';
    EXEC (N'CREATE OR ALTER TRIGGER ' + @StatusTrigger + N'
           ON ' + @Requests + N' AFTER UPDATE AS
           BEGIN
               SET NOCOUNT ON;
               IF NOT UPDATE(status) RETURN;
               UPDATE r SET updatedAt = SYSUTCDATETIME()
               FROM ' + @Requests + N' r
               JOIN inserted i ON i.improvementId = r.improvementId
               JOIN deleted d ON d.improvementId = i.improvementId
               WHERE i.status <> d.status;
           END;');

    DECLARE @Audits NVARCHAR(260) = QUOTENAME(@TargetSchema) + N'.[audits_r]';
    DECLARE @AuditsId INT = OBJECT_ID(@Audits, N'U');
    IF @AuditsId IS NULL
        THROW 50343, 'audits_r is missing in the selected schema.', 1;
    IF COL_LENGTH(@Audits, 'previousScheduleId') IS NULL
        EXEC (N'ALTER TABLE ' + @Audits + N' ADD previousScheduleId INT NULL;');

    -- Schema copies made with SELECT INTO can lack the unique key required by a foreign key.
    IF NOT EXISTS (
        SELECT 1 FROM sys.indexes i
        WHERE i.object_id = @AuditsId AND i.is_unique = 1 AND i.has_filter = 0
          AND i.is_disabled = 0 AND i.is_hypothetical = 0
          AND INDEX_COL(@Audits, i.index_id, 1) = N'scheduleId'
          AND NOT EXISTS (SELECT 1 FROM sys.index_columns k
                          WHERE k.object_id = @AuditsId AND k.index_id = i.index_id AND k.key_ordinal > 1)
    )
        EXEC (N'CREATE UNIQUE INDEX UX_audits_r_scheduleId ON ' + @Audits + N' (scheduleId);');
    IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys
                   WHERE parent_object_id = @AuditsId AND name = N'FK_audits_r_previousSchedule')
        EXEC (N'ALTER TABLE ' + @Audits + N' WITH CHECK ADD CONSTRAINT FK_audits_r_previousSchedule
               FOREIGN KEY (previousScheduleId) REFERENCES ' + @Audits + N' (scheduleId);');

    -- 3.1.2 supplies the nullable NVARCHAR(8) classification and its original check.
    DECLARE @Standards NVARCHAR(260) = QUOTENAME(@TargetSchema) + N'.[standards_r]';
    IF COL_LENGTH(@Standards, 'standardScope') IS NULL
        THROW 50344, 'Apply the 3.1.2 transition before updating standard classifications.', 1;
    IF EXISTS (SELECT 1 FROM sys.check_constraints
               WHERE parent_object_id = OBJECT_ID(@Standards) AND name = N'CK_standards_r_standardScope'
                 AND definition NOT LIKE N'%''Both''%')
        EXEC (N'ALTER TABLE ' + @Standards + N' DROP CONSTRAINT CK_standards_r_standardScope;');
    IF NOT EXISTS (SELECT 1 FROM sys.check_constraints
                   WHERE parent_object_id = OBJECT_ID(@Standards) AND name = N'CK_standards_r_standardScope')
        EXEC (N'ALTER TABLE ' + @Standards + N' WITH CHECK ADD CONSTRAINT CK_standards_r_standardScope
               CHECK (standardScope IS NULL OR standardScope IN (N''Internal'', N''External'', N''Both''));');

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;
