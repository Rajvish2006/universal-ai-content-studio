import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { ensureDefaultTenantForUser, nowIso } from '../db.ts';
import type { VerifiedFirebaseUser } from '../auth.ts';

export const TENANT_RBAC_ROLES = [
  'Super Admin',
  'Tenant Admin',
  'Channel Manager',
  'Editor',
  'Creator',
  'Viewer',
  'Worker',
] as const;

export type TenantRbacRole = (typeof TENANT_RBAC_ROLES)[number];

export interface TenantContext {
  tenantId: string;
  tenantName: string;
  workspaceOwnerUid: string;
  role: TenantRbacRole;
  isSuperAdmin: boolean;
  canManageTenant: boolean;
  canManageChannels: boolean;
  canEditContent: boolean;
  canPublish: boolean;
}

const ROLE_WEIGHT: Record<TenantRbacRole, number> = {
  'Super Admin': 100,
  'Tenant Admin': 80,
  'Channel Manager': 60,
  Editor: 50,
  Creator: 40,
  Viewer: 10,
  Worker: 20,
};

export function hasMinimumTenantRole(role: TenantRbacRole, minimum: TenantRbacRole): boolean {
  if (role === 'Worker' && minimum !== 'Worker') return false;
  return (ROLE_WEIGHT[role] || 0) >= (ROLE_WEIGHT[minimum] || 0);
}

export function resolveTenantContext(
  db: Database.Database,
  authUser: VerifiedFirebaseUser,
  requestedTenantId?: string,
): TenantContext {
  const isSuper = authUser.role === 'admin' || authUser.authType === 'admin_password';

  if (requestedTenantId) {
    const member = db
      .prepare(
        `SELECT tm.tenant_id, tm.role, t.name, t.owner_uid
         FROM tenant_members tm
         JOIN tenants t ON t.id = tm.tenant_id
         WHERE tm.tenant_id = ? AND tm.uid = ? AND tm.active = 1
         LIMIT 1`,
      )
      .get(requestedTenantId, authUser.uid) as
      | { tenant_id: string; role: TenantRbacRole; name: string; owner_uid: string }
      | undefined;

    if (member) {
      const effectiveRole: TenantRbacRole = isSuper ? 'Super Admin' : member.role;
      return buildContext(member.tenant_id, member.name, member.owner_uid, effectiveRole, isSuper);
    }

    if (isSuper) {
      const tenant = db
        .prepare('SELECT id, name, owner_uid FROM tenants WHERE id = ? LIMIT 1')
        .get(requestedTenantId) as { id: string; name: string; owner_uid: string } | undefined;
      if (tenant) {
        return buildContext(tenant.id, tenant.name, tenant.owner_uid, 'Super Admin', true);
      }
    }
  }

  const initialRole: TenantRbacRole = isSuper
    ? 'Super Admin'
    : authUser.role === 'viewer'
      ? 'Viewer'
      : authUser.role === 'creator'
        ? 'Creator'
        : 'Tenant Admin';

  const defaultTenantId = ensureDefaultTenantForUser(
    db,
    authUser.uid,
    authUser.email,
    authUser.name,
    initialRole,
  );
  const member = db
    .prepare(
      `SELECT tm.tenant_id, tm.role, t.name, t.owner_uid
       FROM tenant_members tm
       JOIN tenants t ON t.id = tm.tenant_id
       WHERE tm.tenant_id = ? AND tm.uid = ? AND tm.active = 1
       LIMIT 1`,
    )
    .get(defaultTenantId, authUser.uid) as
    | { tenant_id: string; role: TenantRbacRole; name: string; owner_uid: string }
    | undefined;

  const tenantRow = db
    .prepare('SELECT id, name, owner_uid FROM tenants WHERE id = ?')
    .get(defaultTenantId) as { id: string; name: string; owner_uid: string } | undefined;

  const mappedRole: TenantRbacRole = isSuper
    ? 'Super Admin'
    : member?.role ||
      (authUser.role === 'viewer'
        ? 'Viewer'
        : authUser.role === 'creator'
          ? 'Creator'
          : 'Tenant Admin');

  return buildContext(
    defaultTenantId,
    tenantRow?.name || 'Studio Workspace',
    tenantRow?.owner_uid || authUser.uid,
    mappedRole,
    isSuper,
  );
}

function buildContext(
  tenantId: string,
  tenantName: string,
  workspaceOwnerUid: string,
  role: TenantRbacRole,
  isSuperAdmin: boolean,
): TenantContext {
  return {
    tenantId,
    tenantName,
    workspaceOwnerUid,
    role,
    isSuperAdmin,
    canManageTenant: role === 'Super Admin' || role === 'Tenant Admin',
    canManageChannels: ['Super Admin', 'Tenant Admin', 'Channel Manager'].includes(role),
    canEditContent: ['Super Admin', 'Tenant Admin', 'Channel Manager', 'Editor', 'Creator'].includes(role),
    canPublish: ['Super Admin', 'Tenant Admin', 'Channel Manager'].includes(role),
  };
}

export function recordAuditLog(
  db: Database.Database,
  input: {
    tenantId?: string;
    ownerUid?: string;
    actorUid?: string;
    actorRole?: string;
    action: string;
    resourceType: string;
    resourceId?: string | number;
    details?: Record<string, unknown>;
    ipAddress?: string;
  },
): void {
  try {
    const actorUid = input.actorUid || input.ownerUid || 'system';
    const tenantId = input.tenantId || (input.ownerUid ? ensureDefaultTenantForUser(db, input.ownerUid) : '');
    db.prepare(
      `INSERT INTO audit_logs (tenant_id, actor_uid, actor_role, action, resource_type, resource_id, details_json, ip_address, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      tenantId,
      actorUid,
      input.actorRole || '',
      input.action.slice(0, 120),
      input.resourceType.slice(0, 80),
      String(input.resourceId ?? '').slice(0, 128),
      JSON.stringify(input.details || {}),
      (input.ipAddress || '').slice(0, 64),
      nowIso(),
    );
  } catch {
    // Non-blocking audit trail write
  }
}

export function listTenantMembers(db: Database.Database, tenantId: string) {
  return db
    .prepare(
      `SELECT tm.id, tm.tenant_id, tm.uid, tm.email, tm.role, tm.active, tm.invited_by, tm.created_at, tm.updated_at,
              COALESCE(u.display_name, '') as display_name
       FROM tenant_members tm
       LEFT JOIN users u ON u.uid = tm.uid
       WHERE tm.tenant_id = ?
       ORDER BY tm.id ASC`,
    )
    .all(tenantId) as Array<{
    id: number;
    tenant_id: string;
    uid: string;
    email: string;
    role: TenantRbacRole;
    active: number;
    invited_by: string;
    display_name: string;
    created_at: string;
    updated_at: string;
  }>;
}

export function addOrUpdateTenantMember(
  db: Database.Database,
  input: {
    tenantId: string;
    actorUid: string;
    targetUid?: string;
    email: string;
    role: TenantRbacRole;
    active?: boolean;
  },
) {
  const emailLower = input.email.trim().toLowerCase();
  const userRow = input.targetUid
    ? (db.prepare('SELECT uid, email FROM users WHERE uid = ?').get(input.targetUid) as
        | { uid: string; email: string }
        | undefined)
    : (db.prepare('SELECT uid, email FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1').get(emailLower) as
        | { uid: string; email: string }
        | undefined);

  const memberUid =
    userRow?.uid || input.targetUid || `mbr_${crypto.createHash('sha256').update(emailLower).digest('hex').slice(0, 16)}`;
  const now = nowIso();
  const activeFlag = input.active === false ? 0 : 1;

  db.prepare(
    `INSERT INTO tenant_members (tenant_id, uid, email, role, active, invited_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, uid) DO UPDATE SET
       email = excluded.email,
       role = excluded.role,
       active = excluded.active,
       updated_at = excluded.updated_at`,
  ).run(input.tenantId, memberUid, emailLower || userRow?.email || '', input.role, activeFlag, input.actorUid, now, now);

  recordAuditLog(db, {
    tenantId: input.tenantId,
    actorUid: input.actorUid,
    action: 'tenant_member.upsert',
    resourceType: 'tenant_members',
    resourceId: memberUid,
    details: { role: input.role, active: activeFlag === 1, email: emailLower },
  });

  return listTenantMembers(db, input.tenantId);
}
