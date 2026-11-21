// Reference lists used by the intake form. Placeholder codes: replace with
// the agency's own protocol codes (e.g. EMD/EFD determinants).

export interface Nature {
  code: string;
  label: string;
  callType: 'EMS' | 'FIRE' | 'OTHER';
  defaultPriority: 1 | 2 | 3 | 4;
}

export const NATURES: Nature[] = [
  { code: 'ARREST', label: 'Cardiac / respiratory arrest', callType: 'EMS', defaultPriority: 1 },
  { code: 'CHEST', label: 'Chest pain', callType: 'EMS', defaultPriority: 1 },
  { code: 'BREATH', label: 'Breathing problem', callType: 'EMS', defaultPriority: 1 },
  { code: 'UNCON', label: 'Unconscious / unresponsive', callType: 'EMS', defaultPriority: 1 },
  { code: 'STROKE', label: 'Stroke symptoms', callType: 'EMS', defaultPriority: 1 },
  { code: 'SEIZURE', label: 'Seizure', callType: 'EMS', defaultPriority: 2 },
  { code: 'OD', label: 'Overdose / poisoning', callType: 'EMS', defaultPriority: 2 },
  { code: 'MVC', label: 'Traffic collision with injury', callType: 'EMS', defaultPriority: 2 },
  { code: 'TRAUMA', label: 'Bleeding / trauma', callType: 'EMS', defaultPriority: 2 },
  { code: 'ALLERGY', label: 'Allergic reaction', callType: 'EMS', defaultPriority: 2 },
  { code: 'FALL', label: 'Fall', callType: 'EMS', defaultPriority: 3 },
  { code: 'SICK', label: 'Sick person', callType: 'EMS', defaultPriority: 3 },
  { code: 'LIFT', label: 'Lift assist (no injury)', callType: 'EMS', defaultPriority: 4 },
  { code: 'STRUCT', label: 'Structure fire', callType: 'FIRE', defaultPriority: 1 },
  { code: 'RESCUE', label: 'Rescue / extrication', callType: 'FIRE', defaultPriority: 1 },
  { code: 'WATER', label: 'Water rescue', callType: 'FIRE', defaultPriority: 1 },
  { code: 'HAZMAT', label: 'Hazardous materials', callType: 'FIRE', defaultPriority: 2 },
  { code: 'GAS', label: 'Gas leak / odor', callType: 'FIRE', defaultPriority: 2 },
  { code: 'VEHFIRE', label: 'Vehicle fire', callType: 'FIRE', defaultPriority: 2 },
  { code: 'BRUSH', label: 'Brush / wildland fire', callType: 'FIRE', defaultPriority: 2 },
  { code: 'SMOKE', label: 'Smoke investigation', callType: 'FIRE', defaultPriority: 3 },
  { code: 'ALARM', label: 'Fire alarm', callType: 'FIRE', defaultPriority: 3 },
  { code: 'SERVICE', label: 'Public service call', callType: 'OTHER', defaultPriority: 4 },
];

export const RESOURCES = [
  'Extrication tools',
  'Ladder / aerial',
  'Hazmat team',
  'Bariatric stretcher',
  'Water rescue gear',
  'Heavy rescue',
  'Foam',
  'Utility shutoff',
  'Police',
  'Air medical',
] as const;

export const HAZARDS = ['Fire', 'Weapons', 'Hazmat', 'Dangerous dog', 'Violent person', 'Downed lines'] as const;

export const CALLER_RELATIONS = [
  'Patient',
  'Family member',
  'Bystander',
  'Witness',
  'Facility staff',
  'Alarm company',
  'Other agency',
  'Unknown',
] as const;

export const STRUCTURE_TYPES = ['Residential', 'Multi-family', 'Commercial', 'Industrial', 'Institutional', 'Vehicle', 'Outdoor / vegetation', 'Other'] as const;

export const SEXES = ['Unknown', 'Female', 'Male', 'Other'] as const;

export const MUTUAL_AID_AGENCIES = ['North County Fire', 'South County Fire & Rescue', 'Harbor City EMS', 'State Patrol', 'County Sheriff'] as const;

export const UNIT_STATUSES = ['AVAIL', 'DISP', 'ACK', 'ENRT', 'ONSC', 'TRAN', 'ATHOS', 'OOS'] as const;
export type UnitStatus = (typeof UNIT_STATUSES)[number];

export const BUSY_STATUSES: UnitStatus[] = ['DISP', 'ACK', 'ENRT', 'ONSC', 'TRAN', 'ATHOS'];
