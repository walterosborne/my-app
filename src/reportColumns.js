export const stageColumns = [
  { key: 'stagePlanning', label: 'Planning' },
  { key: 'stageConduct', label: 'Conduct Audit' },
  { key: 'stageNonconformities', label: 'Nonconformities' },
  { key: 'stagePending', label: 'Pending Approval' },
  { key: 'stageApproved', label: 'Approved' },
  { key: 'stageHistorical', label: 'Historical' }
];

export const findingColumns = [
  { key: 'findingNonconformities', label: 'Nonconformities' },
  { key: 'findingConformities', label: 'Conformities' },
  { key: 'findingOfis', label: 'OFIs' },
  { key: 'findingObservations', label: 'Observations' }
];

const plannedCompletedColumns = [
  { field: 'intExt', headerName: 'Int/Ext', width: 140 },
  { field: 'division', headerName: 'Division', width: 180 },
  { field: 'businessUnit', headerName: 'Business Unit', width: 180 },
  { field: 'operatingUnit', headerName: 'Operating Unit', width: 180 },
  { field: 'program', headerName: 'Program', width: 200 },
  ...stageColumns.map((col) => ({ field: col.key, headerName: col.label, width: 150 })),
  ...findingColumns.map((col) => ({ field: col.key, headerName: col.label, width: 150 }))
];

const rollupResultsColumns = [
  { field: 'scheduleId', headerName: 'Schedule ID', width: 130 },
  { field: 'intExt', headerName: 'Int/Ext', width: 140 },
  { field: 'divisions', headerName: 'Division(s)', width: 180 },
  { field: 'businessUnits', headerName: 'BU(s)', width: 180 },
  { field: 'operatingUnits', headerName: 'OU(s)', width: 180 },
  { field: 'programs', headerName: 'Program(s)', width: 200 },
  { field: 'standards', headerName: 'Standard(s)', width: 200 },
  { field: 'plannedStartMonth', headerName: 'Planned Start Month', width: 170 },
  { field: 'actualStartMonth', headerName: 'Actual Start Month', width: 170 },
  { field: 'major', headerName: 'Major NCs', width: 130 },
  { field: 'minor', headerName: 'Minor NCs', width: 130 },
  { field: 'obs', headerName: 'Observations', width: 130 },
  { field: 'ofi', headerName: 'OFIs', width: 110 }
];

const rollupScheduleColumns = [
  { field: 'scheduleId', headerName: 'Schedule ID', width: 130 },
  { field: 'divisions', headerName: 'Division(s)', width: 180 },
  { field: 'businessUnits', headerName: 'BU(s)', width: 180 },
  { field: 'operatingUnits', headerName: 'OU(s)', width: 180 },
  { field: 'programs', headerName: 'Program(s)', width: 200 },
  { field: 'props', headerName: 'PrOPs', width: 260 },
  { field: 'auditType', headerName: 'Audit Type', width: 160 },
  { field: 'intExt', headerName: 'Int/Ext', width: 140 },
  { field: 'stage', headerName: 'Stage', width: 170 },
  { field: 'scheduledMonth', headerName: 'Scheduled Month', width: 170 },
  { field: 'auditors', headerName: 'Auditors', width: 220 }
];

const clausesAuditedColumns = [
  { field: 'standard', headerName: 'Standard', width: 180 },
  { field: 'clause', headerName: 'Clause', width: 140 },
  { field: 'scheduleId', headerName: 'Schedule ID', width: 130 },
  { field: 'divisions', headerName: 'Div', width: 180 },
  { field: 'businessUnits', headerName: 'BU', width: 180 },
  { field: 'operatingUnits', headerName: 'OU', width: 180 },
  { field: 'programs', headerName: 'Program', width: 200 },
  { field: 'auditType', headerName: 'Audit Type', width: 160 },
  { field: 'stage', headerName: 'Stage', width: 170 },
  { field: 'scheduledMonth', headerName: 'Scheduled Month', width: 170 }
];

const processesAuditedColumns = [
  { field: 'process', headerName: 'Process', width: 220 },
  { field: 'scheduleId', headerName: 'Schedule ID', width: 130 },
  { field: 'divisions', headerName: 'Division', width: 180 },
  { field: 'businessUnits', headerName: 'BU', width: 180 },
  { field: 'operatingUnits', headerName: 'OU', width: 180 },
  { field: 'programs', headerName: 'Program', width: 200 },
  { field: 'auditType', headerName: 'Audit Type', width: 160 },
  { field: 'stage', headerName: 'Stage', width: 170 },
  { field: 'scheduledMonth', headerName: 'Scheduled Month', width: 170 },
  { field: 'auditTime', headerName: 'Audit Time (hrs)', width: 150 }
];

const scheduleCommentsColumns = [
  { field: 'scheduleId', headerName: 'Schedule ID', width: 130 },
  { field: 'divisions', headerName: 'Division', width: 180 },
  { field: 'businessUnits', headerName: 'BU', width: 180 },
  { field: 'operatingUnits', headerName: 'OU', width: 180 },
  { field: 'programs', headerName: 'Program', width: 200 },
  { field: 'processes', headerName: 'Processes', width: 260 },
  { field: 'stage', headerName: 'Stage', width: 170 },
  { field: 'startDate', headerName: 'Start Date', width: 140 },
  { field: 'comment', headerName: 'Comment', width: 320 }
];


export const reportColumns = {
  'planned-vs-completed': plannedCompletedColumns,
  'rollup-results': rollupResultsColumns,
  'rollup-schedule': rollupScheduleColumns,
  'clauses-audited': clausesAuditedColumns,
  'processes-audited': processesAuditedColumns,
  'schedule-comments': scheduleCommentsColumns
};

export function workbookHeaders(type) {
  const columns = reportColumns[type];
  return columns ? columns.map((column) => column.headerName)
    : ['Schedule ID', 'Auditors', 'Planned Start Date', 'Scope', 'Program', 'Sites'];
}
