# Fill in your local copy only. Keep it beside the notebook, workbook and ngat.env.
WORKBOOK = ""
SHEET = ""  # Only this schedule tab is read.
ENV_FILE = "ngat.env"

TARGET_SCHEMA = "dev"
ALLOW_DBO = 0
WRITE_TO_SQL = 0  # 0 exports Excel only. 1 inserts the entire validated batch.

YEAR = None
TITLE_PREFIX = ""  # Titles use PREFIX-YEAR-001 - Topic. Keep source order stable.

# Integer IDs in the target schema. Leave the optional BU_ID as None to omit.
SECTOR_ID = None
DIVISION_ID = None
BU_ID = None
AUDIT_TYPE_ID = None
INT_EXT_ID = None  # Internal
EXTERNAL_INT_EXT_ID = None  # External
EXTERNAL_CUSTOMER_ID = None  # Default for external rows only
CUSTOMER_BY_INDEX = {}  # Audit Index -> customer ID, overrides the default
# One full name -> active auditor ID for both H (lead) and I (additional).
# Use the name alone without the trailing availability note.
AUDITOR_IDS = {}
FUNCTION_ID = None
DEFAULT_STANDARD_ID = None

# Map each individual location label to a site ID or list of IDs.
SITE_IDS = {}
# Map full document cells to a standard ID or list. Unmatched cells use the default.
# Both dictionaries ignore case and normalize whitespace.
STANDARD_IDS = {}
# Keys are 1-based Audit Index numbers from Original. Values are optional reasons.
# Excluding an audit leaves all later index numbers unchanged.
EXCLUDE_INDEX = {}
EXCLUDE_AUDIT_TYPES = []  # Exact column B labels, ignoring punctuation, spaces and case
