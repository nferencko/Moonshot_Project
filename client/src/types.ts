export type Role = 'call_taker' | 'dispatcher' | 'supervisor' | 'responder';
export type UnitStatus = 'AVAIL' | 'DISP' | 'ACK' | 'ENRT' | 'ONSC' | 'TRAN' | 'ATHOS' | 'OOS';

export interface Me {
  user: { id: number; username: string; displayName: string };
  role: Role;
  permissions: string[];
  unit: { id: number; name: string; kind: string } | null;
  csrfToken: string;
  mfaPending: number;
  mfaEnabled: boolean;
  expiresAt: number;
  idleTimeoutMinutes: number;
  agencyName: string;
  dispatchPhone: string;
}

export interface Nature {
  code: string;
  label: string;
  callType: 'EMS' | 'FIRE' | 'OTHER';
  defaultPriority: 1 | 2 | 3 | 4;
}

export interface Reference {
  natures: Nature[];
  resources: string[];
  hazards: string[];
  callerRelations: string[];
  structureTypes: string[];
  sexes: string[];
  mutualAidAgencies: string[];
  mapCenter: { lat: number; lng: number };
}

export interface Patient {
  id?: number;
  name?: string;
  age?: string;
  sex?: string;
  conscious?: boolean | null;
  breathing?: boolean | null;
  bleeding?: boolean | null;
  complaint?: string;
  history?: string;
}

export interface FireDetails {
  structureType?: string;
  floors?: string;
  hydrant?: string;
  personsTrapped?: boolean;
  smoke?: boolean;
  flames?: boolean;
  gasElectric?: boolean;
}

export interface Assignment {
  id: number;
  unitId: number;
  unitName: string;
  unitKind: string;
  unitStatus: UnitStatus | 'CLEARED';
  crew: string | null;
  assignedAt: number;
  acknowledgedAt: number | null;
  enrouteAt: number | null;
  onSceneAt: number | null;
  transportingAt: number | null;
  atHospitalAt: number | null;
  clearedAt: number | null;
  distanceMiles: number | null;
  etaSeconds: number | null;
}

export interface TimelineEntry {
  id: number;
  type: string;
  at: number;
  label: string;
  sub: string;
  text: string | null;
}

export interface Incident {
  id: number;
  number: string;
  status: 'draft' | 'pending' | 'active' | 'closed';
  priority: number | null;
  callType: string | null;
  nature: string | null;
  address: string | null;
  addressDetail: string | null;
  lat: number | null;
  lng: number | null;
  caller: { name?: string; callback?: string | null; relation?: string } | null;
  fireDetails: FireDetails;
  resources: { items: string[]; other?: string };
  hazards: string[];
  accessNotes: string | null;
  patients: Patient[];
  hospital: { id: number; name: string } | null;
  callReceivedAt: number;
  createdAt: number | null;
  firstDispatchAt: number | null;
  firstOnSceneAt: number | null;
  closedAt: number | null;
  phiPurged: boolean;
  assignments: Assignment[];
  timeline: TimelineEntry[];
  duplicateOverride?: boolean;
  mutualAid?: { id: number; agency: string; need: string; status: string; eta_minutes: number | null; created_at: number }[];
  premise?: { notes: string | null; priorCalls: { id: number; number: string; nature: string | null; call_received_at: number }[] };
}

export interface QueueItem {
  id: number;
  number: string;
  status: Incident['status'];
  priority: number | null;
  nature: string | null;
  address: string | null;
  callReceivedAt: number;
  lat: number | null;
  lng: number | null;
  createdAt: number | null;
  assigned: { unitId: number; name: string; status: UnitStatus }[];
}

export interface Unit {
  id: number;
  name: string;
  kind: string;
  station: number;
  status: UnitStatus;
  statusReason: string | null;
  statusAt: number;
  incidentId: number | null;
  incidentNumber: string | null;
  crew: string | null;
  lat: number;
  lng: number;
  liveGps: boolean;
  mdtLastSeenAt: number | null;
  distanceMiles: number | null;
  etaSeconds: number | null;
}

export interface Recommendation {
  unitId: number;
  name: string;
  kind: string;
  station: number;
  distanceMiles: number;
  etaSeconds: number;
  reason: string;
}

export interface Alert {
  level: 'EMERGENCY' | 'HIGH' | 'MED' | 'LOW';
  kind: string;
  title: string;
  detail: string;
  incidentId?: number;
  unitId?: number;
  hospitalId?: number;
  emergencyId?: number;
  since: number;
}

export interface Hospital {
  id: number;
  name: string;
  capabilities: string;
  status: 'OPEN' | 'DIVERSION';
  statusSince: number;
  distanceMiles: number | null;
}

export interface DuplicateMatch {
  id: number;
  number: string;
  nature: string | null;
  address: string | null;
  openedAt: number;
  units: string[];
}
