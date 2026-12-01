const parseMaybeArray = (value) => {
    if (Array.isArray(value)) return value;
    if (value === null || value === undefined || value === '') return [];
    if (typeof value !== 'string') return [value];

    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed;
    } catch {
        // Some legacy rows use comma-delimited values rather than JSON.
    }

    return trimmed
        .replace(/^\[|\]$/g, '')
        .split(',')
        .map((item) => String(item).trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean);
};

export const parseNumberArray = (value) => parseMaybeArray(value)
    .map((item) => Number(item))
    .filter(Number.isFinite);

export const parseStringArray = (value) => parseMaybeArray(value)
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);

export const readOrgViewAccess = (row) => ({
    divisionIds: parseNumberArray(row.viewdivisionids),
    businessUnitIds: parseNumberArray(row.viewbusinessunitids),
    operatingUnitIds: parseNumberArray(row.viewoperatingunitids)
});

const canAdminEditAudit = ({ audit, userInfo }) => {
    if (!userInfo?.admin || !userInfo?.divisionid) return false;
    const auditDivisionIds = parseNumberArray(audit?.divisionId);
    return auditDivisionIds.includes(Number(userInfo.divisionid));
};

export const canManageAudit = ({ audit, userInfo }) => {
    if (canAdminEditAudit({ audit, userInfo })) return true;
    if (!userInfo?.auditorid) return false;
    const auditorId = Number(userInfo.auditorid);
    return Number(audit?.leadAuditorId) === auditorId
        || parseNumberArray(audit?.additionalAuditorIds).includes(auditorId);
};

export const canEditAudit = ({ audit, userInfo }) => (
    Number(audit?.stage) !== -2
    && Number(audit?.stage) !== -3
    && canManageAudit({ audit, userInfo })
);

export const canViewAuditByProgram = ({ audit, userInfo }) => {
    if (!userInfo?.auditorid) return false;
    const userProgramIds = parseNumberArray(userInfo.programids ?? userInfo.programIds);
    const auditProgramIds = parseNumberArray(audit?.programIds);
    return userProgramIds.length > 0
        && auditProgramIds.some((programId) => userProgramIds.includes(programId));
};

const canViewByOrganization = ({ audit, userInfo }) => {
    if (!userInfo.auditorid || Number(userInfo.active) !== 1 || !userInfo.viewAccess) return false;
    if (Number(audit.cui) === 1 && Number(userInfo.cuiapproved) !== 1) return false;

    const { divisionIds, businessUnitIds, operatingUnitIds } = userInfo.viewAccess;
    return divisionIds.some((id) => audit.divisionId?.includes(id))
        || businessUnitIds.some((id) => audit.businessUnitIds?.includes(id))
        || operatingUnitIds.some((id) => audit.operatingUnitIds?.includes(id));
};

export const canAccessAudit = ({ audit, userInfo, report = false, approverScheduleIds = new Set() }) => {
    if (!userInfo || Number(audit?.stage) === -3) return false;

    const myId = userInfo.myid;
    const isAuditor = canManageAudit({ audit, userInfo });
    const isProgramAuditor = canViewAuditByProgram({ audit, userInfo });
    const hasOrgAccess = canViewByOrganization({ audit, userInfo });

    if (!report) return isAuditor || isProgramAuditor || hasOrgAccess;

    const isInterviewee = Boolean(
        myId && audit?.approvedAt && parseStringArray(audit?.intervieweeIds).includes(String(myId))
    );
    const isApprover = Boolean(
        myId && approverScheduleIds.has(Number(audit?.scheduleId)) && (audit?.locked || audit?.approvedAt)
    );

    return isAuditor || isProgramAuditor || hasOrgAccess || isInterviewee || isApprover;
};
