/*
NGAT 3.1.3 — Auditor view access and improvement request tracking.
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
            status NVARCHAR(32) NOT NULL DEFAULT N''Submitted'' CHECK (status IN
                (N''Submitted'', N''In Review'', N''In Progress'', N''Completed'', N''Declined'')),
            requestedAt DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            updatedAt DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            UNIQUE (requestorMyId, submissionKey)
        );');

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;
