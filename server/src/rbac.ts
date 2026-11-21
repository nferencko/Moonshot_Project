// Role permissions from the sign-in wireframe ("What each role can do").
// Draft: adjust to the agency's policy. Enforced on the server for every
// request; the client only uses this to hide buttons.

export const ROLES = ['call_taker', 'dispatcher', 'supervisor', 'responder'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = {
  /** Enter call and patient info */
  enter_call: ['call_taker', 'dispatcher', 'supervisor'],
  /** Assign and reassign units */
  assign_units: ['dispatcher', 'supervisor'],
  /** Update unit status (responders: own unit only) */
  update_unit_status: ['dispatcher', 'supervisor', 'responder'],
  /** See full patient details (responders: own incident only) */
  view_patient: ['call_taker', 'dispatcher', 'supervisor', 'responder'],
  /** Close incidents */
  close_incident: ['dispatcher', 'supervisor'],
  /** View reports and audit log */
  view_reports: ['supervisor'],
  /** Change alert thresholds and settings */
  change_settings: ['supervisor'],
  /** See and call crew personal phone numbers */
  view_personal_phones: ['dispatcher', 'supervisor'],
  /** Use the dispatch console at all */
  use_console: ['call_taker', 'dispatcher', 'supervisor'],
  /** Use the responder app */
  use_field_app: ['responder'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role, perm: Permission): boolean {
  return (PERMISSIONS[perm] as readonly Role[]).includes(role);
}

export function permissionsFor(role: Role): Permission[] {
  return (Object.keys(PERMISSIONS) as Permission[]).filter((p) => can(role, p));
}

export function isRole(x: unknown): x is Role {
  return typeof x === 'string' && (ROLES as readonly string[]).includes(x);
}
