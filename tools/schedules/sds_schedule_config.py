# SDS schedule upload settings. Edit this file, then run all notebook cells.
# Keep the workbook, ngat.env, config, and notebook in the same folder.
# Relative file paths are resolved from the notebook's working folder.

WORKBOOK = "2027 SDS Internal Audit Schedule Record.xlsx"
SHEET = "Working 2027 IA Schedule"
ENV_FILE = "ngat.env"  # Credentials stay in this file, not in the config.

# 0 = export review workbook only; 1 = insert. dbo inserts require both flags set to 1.
TARGET_SCHEMA = "dev"
ALLOW_DBO = 0
WRITE_TO_SQL = 0

# Audit Index keys to skip in the review workbook and SQL. Values are notes only.
EXCLUDE_INDEX = {
    # 12: "Cancelled",
}

# Required positive integer IDs in the selected NGAT schema.
SECTOR_ID = None
SDS_DIVISION_ID = None
AS9100_STANDARD_ID = None

# Match the Excel labels exactly (after whitespace normalization).
# Replace the example comments with real IDs.
SITE_IDS = {
    # "Roy (RIC)": 123,
}
AUDIT_TYPE_IDS = {
    # "Process": 123,
}

# BU and Program mappings also accept lists of IDs.
# Nonblank BU and Program labels need an ID or explicit None to omit.
BU_IDS = {
    # "Excel BU name": 123,
}
PROGRAM_IDS = {
    "Division": None,
    # "Excel program name": 123,
}

# Active auditors are automatically matched by name when no override is set.
LEAD_AUDITOR_IDS = {
    # "Excel auditor name": 123,
}
# Overrides by Audit ID take precedence; useful for blank/ambiguous names.
LEAD_AUDITOR_BY_TITLE = {
    # "Excel Audit ID": 123,
}

# Excel Process Area -> NGAT function ID. Use a list for multiple functions.
FUNCTION_IDS = {
    # "Production Operations": 123,
}
