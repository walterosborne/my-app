export const standardScopes = ['Internal', 'External', 'Both'];

export function appliesToAuditType(standardScope, auditType) {
    return (auditType === 'Internal' || auditType === 'External')
        && (standardScope === auditType || standardScope === 'Both');
}
