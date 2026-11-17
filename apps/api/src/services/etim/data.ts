import type { EtimClass } from '@catalogos/shared';

export interface EtimFeature {
  code: string;
  label: string;
  unit: string | null;
  required: boolean;
  /** Canonical attribute keys this ETIM feature maps onto. */
  sourceKeys: string[];
}

export interface EtimClassRecord extends Omit<EtimClass, 'features'> {
  features: EtimFeature[];
}

/**
 * DEVELOPMENT SAMPLE DATASET — not a licensed ETIM release.
 *
 * Codes and feature lists are illustrative so the assisted-mapping workflow can be built
 * and tested. Before production use, replace this file with a licensed ETIM release
 * (ETIM International / national ETIM organisation) and confirm xChange exchange rules.
 * Set ETIM_DATASET_PATH to load a verified dataset without code changes.
 */
export const ETIM_DATASET_META = {
  scheme: 'ETIM',
  version: 'sample-0.1',
  licensed: false,
  notice:
    'Sample ETIM mapping data for development. Replace with a licensed ETIM release and confirm xChange exchange rules before production use.',
};

export const ETIM_CLASSES: EtimClassRecord[] = [
  {
    code: 'EC000042',
    name: 'Miniature circuit breaker (MCB)',
    group: 'Circuit protection',
    keywords: ['circuit breaker', 'mcb', 'miniature', 'breaker', 'automatic', 'disjoncteur', 'schutzschalter'],
    features: [
      { code: 'EF000001', label: 'Number of poles', unit: null, required: true, sourceKeys: ['poles'] },
      { code: 'EF000002', label: 'Rated current', unit: 'A', required: true, sourceKeys: ['current'] },
      { code: 'EF000003', label: 'Rated voltage', unit: 'V', required: true, sourceKeys: ['voltage', 'voltage_ac'] },
      { code: 'EF000004', label: 'Rated breaking capacity', unit: 'kA', required: true, sourceKeys: ['breaking_capacity'] },
      { code: 'EF000005', label: 'Frequency', unit: 'Hz', required: false, sourceKeys: ['frequency'] },
      { code: 'EF000006', label: 'Degree of protection', unit: null, required: false, sourceKeys: ['protection_rating'] },
      { code: 'EF000007', label: 'Mounting', unit: null, required: false, sourceKeys: ['mounting'] },
    ],
  },
  {
    code: 'EC000045',
    name: 'Moulded case circuit breaker (MCCB)',
    group: 'Circuit protection',
    keywords: ['moulded case', 'molded case', 'mccb', 'circuit breaker', 'breaker', 'leistungsschalter'],
    features: [
      { code: 'EF000001', label: 'Number of poles', unit: null, required: true, sourceKeys: ['poles'] },
      { code: 'EF000002', label: 'Rated current', unit: 'A', required: true, sourceKeys: ['current'] },
      { code: 'EF000003', label: 'Rated voltage', unit: 'V', required: true, sourceKeys: ['voltage', 'voltage_ac'] },
      { code: 'EF000004', label: 'Rated breaking capacity', unit: 'kA', required: true, sourceKeys: ['breaking_capacity'] },
      { code: 'EF000008', label: 'Rated insulation voltage', unit: 'V', required: false, sourceKeys: ['insulation_voltage'] },
      { code: 'EF000006', label: 'Degree of protection', unit: null, required: false, sourceKeys: ['protection_rating'] },
    ],
  },
  {
    code: 'EC000046',
    name: 'Residual current device (RCD)',
    group: 'Circuit protection',
    keywords: ['residual current', 'rcd', 'rccb', 'rcbo', 'earth leakage', 'differential', 'fi'],
    features: [
      { code: 'EF000001', label: 'Number of poles', unit: null, required: true, sourceKeys: ['poles'] },
      { code: 'EF000002', label: 'Rated current', unit: 'A', required: true, sourceKeys: ['current'] },
      { code: 'EF000003', label: 'Rated voltage', unit: 'V', required: true, sourceKeys: ['voltage', 'voltage_ac'] },
      { code: 'EF000006', label: 'Degree of protection', unit: null, required: false, sourceKeys: ['protection_rating'] },
    ],
  },
  {
    code: 'EC000072',
    name: 'Socket outlet',
    group: 'Wiring accessories',
    keywords: ['socket', 'outlet', 'socket outlet', 'steckdose', 'prise', 'schuko'],
    features: [
      { code: 'EF000009', label: 'Rated current', unit: 'A', required: true, sourceKeys: ['current'] },
      { code: 'EF000003', label: 'Rated voltage', unit: 'V', required: true, sourceKeys: ['voltage', 'voltage_ac'] },
      { code: 'EF000010', label: 'Number of poles', unit: null, required: true, sourceKeys: ['poles'] },
      { code: 'EF000006', label: 'Degree of protection', unit: null, required: false, sourceKeys: ['protection_rating'] },
      { code: 'EF000011', label: 'Colour', unit: null, required: false, sourceKeys: ['color'] },
      { code: 'EF000012', label: 'Material', unit: null, required: false, sourceKeys: ['material'] },
    ],
  },
  {
    code: 'EC000001',
    name: 'Wall switch',
    group: 'Wiring accessories',
    keywords: ['switch', 'wall switch', 'light switch', 'schalter', 'interrupteur', 'toggle'],
    features: [
      { code: 'EF000009', label: 'Rated current', unit: 'A', required: true, sourceKeys: ['current'] },
      { code: 'EF000003', label: 'Rated voltage', unit: 'V', required: true, sourceKeys: ['voltage', 'voltage_ac'] },
      { code: 'EF000010', label: 'Number of poles', unit: null, required: false, sourceKeys: ['poles'] },
      { code: 'EF000011', label: 'Colour', unit: null, required: false, sourceKeys: ['color'] },
      { code: 'EF000012', label: 'Material', unit: null, required: false, sourceKeys: ['material'] },
    ],
  },
  {
    code: 'EC000067',
    name: 'Contactor',
    group: 'Industrial control',
    keywords: ['contactor', 'schütz', 'schutz', 'relay', 'motor starter'],
    features: [
      { code: 'EF000009', label: 'Rated current', unit: 'A', required: true, sourceKeys: ['current'] },
      { code: 'EF000003', label: 'Rated voltage', unit: 'V', required: true, sourceKeys: ['voltage', 'voltage_ac'] },
      { code: 'EF000010', label: 'Number of poles', unit: null, required: true, sourceKeys: ['poles'] },
      { code: 'EF000013', label: 'Power rating', unit: 'W', required: false, sourceKeys: ['power'] },
      { code: 'EF000014', label: 'Frequency', unit: 'Hz', required: false, sourceKeys: ['frequency'] },
    ],
  },
  {
    code: 'EC000073',
    name: 'Plug',
    group: 'Wiring accessories',
    keywords: ['plug', 'connector plug', 'stecker', 'fiche'],
    features: [
      { code: 'EF000009', label: 'Rated current', unit: 'A', required: true, sourceKeys: ['current'] },
      { code: 'EF000003', label: 'Rated voltage', unit: 'V', required: true, sourceKeys: ['voltage', 'voltage_ac'] },
      { code: 'EF000010', label: 'Number of poles', unit: null, required: true, sourceKeys: ['poles'] },
      { code: 'EF000006', label: 'Degree of protection', unit: null, required: false, sourceKeys: ['protection_rating'] },
    ],
  },
  {
    code: 'EC000204',
    name: 'Terminal block',
    group: 'Connection technology',
    keywords: ['terminal', 'terminal block', 'connector', 'klemme', 'bornier', 'clamp'],
    features: [
      { code: 'EF000015', label: 'Rated current', unit: 'A', required: true, sourceKeys: ['current'] },
      { code: 'EF000003', label: 'Rated voltage', unit: 'V', required: true, sourceKeys: ['voltage', 'voltage_ac'] },
      { code: 'EF000016', label: 'Connection cross-section', unit: 'mm²', required: true, sourceKeys: ['cable_cross_section'] },
      { code: 'EF000017', label: 'Number of poles', unit: null, required: false, sourceKeys: ['poles'] },
      { code: 'EF000012', label: 'Material', unit: null, required: false, sourceKeys: ['material'] },
    ],
  },
  {
    code: 'EC000196',
    name: 'Power cable',
    group: 'Cables and wires',
    keywords: ['cable', 'wire', 'power cable', 'leitung', 'kabel', 'câble', 'conductor'],
    features: [
      { code: 'EF000018', label: 'Number of cores', unit: null, required: true, sourceKeys: ['poles'] },
      { code: 'EF000019', label: 'Conductor cross-section', unit: 'mm²', required: true, sourceKeys: ['cable_cross_section'] },
      { code: 'EF000003', label: 'Rated voltage', unit: 'V', required: true, sourceKeys: ['voltage'] },
      { code: 'EF000012', label: 'Conductor material', unit: null, required: false, sourceKeys: ['material'] },
      { code: 'EF000011', label: 'Sheath colour', unit: null, required: false, sourceKeys: ['color'] },
    ],
  },
  {
    code: 'EC000074',
    name: 'Distribution board',
    group: 'Circuit protection',
    keywords: ['distribution board', 'consumer unit', 'enclosure', 'verteiler', 'tableau', 'panelboard'],
    features: [
      { code: 'EF000020', label: 'Number of modules', unit: null, required: true, sourceKeys: ['poles'] },
      { code: 'EF000003', label: 'Rated voltage', unit: 'V', required: true, sourceKeys: ['voltage', 'voltage_ac'] },
      { code: 'EF000009', label: 'Rated current', unit: 'A', required: false, sourceKeys: ['current'] },
      { code: 'EF000006', label: 'Degree of protection', unit: null, required: true, sourceKeys: ['protection_rating'] },
      { code: 'EF000021', label: 'Height', unit: 'mm', required: false, sourceKeys: ['height'] },
      { code: 'EF000022', label: 'Width', unit: 'mm', required: false, sourceKeys: ['width'] },
      { code: 'EF000023', label: 'Depth', unit: 'mm', required: false, sourceKeys: ['depth'] },
    ],
  },
  {
    code: 'EC000002',
    name: 'Push button',
    group: 'Industrial control',
    keywords: ['push button', 'pushbutton', 'button', 'taster', 'bouton'],
    features: [
      { code: 'EF000003', label: 'Rated voltage', unit: 'V', required: true, sourceKeys: ['voltage', 'voltage_ac'] },
      { code: 'EF000009', label: 'Rated current', unit: 'A', required: false, sourceKeys: ['current'] },
      { code: 'EF000006', label: 'Degree of protection', unit: null, required: false, sourceKeys: ['protection_rating'] },
      { code: 'EF000011', label: 'Colour', unit: null, required: false, sourceKeys: ['color'] },
    ],
  },
  {
    code: 'EC000108',
    name: 'Fuse',
    group: 'Circuit protection',
    keywords: ['fuse', 'sicherung', 'fusible', 'cartridge'],
    features: [
      { code: 'EF000009', label: 'Rated current', unit: 'A', required: true, sourceKeys: ['current'] },
      { code: 'EF000003', label: 'Rated voltage', unit: 'V', required: true, sourceKeys: ['voltage'] },
      { code: 'EF000004', label: 'Breaking capacity', unit: 'kA', required: false, sourceKeys: ['breaking_capacity'] },
    ],
  },
  {
    code: 'EC000089',
    name: 'Cable gland',
    group: 'Connection technology',
    keywords: ['cable gland', 'gland', 'verschraubung', 'presse-étoupe'],
    features: [
      { code: 'EF000016', label: 'Cable cross-section', unit: 'mm²', required: true, sourceKeys: ['cable_cross_section'] },
      { code: 'EF000006', label: 'Degree of protection', unit: null, required: true, sourceKeys: ['protection_rating'] },
      { code: 'EF000012', label: 'Material', unit: null, required: true, sourceKeys: ['material'] },
    ],
  },
  {
    code: 'EC000248',
    name: 'Industrial socket outlet',
    group: 'Industrial control',
    keywords: ['industrial socket', 'cee', 'socket', 'outlet', 'steckdose'],
    features: [
      { code: 'EF000009', label: 'Rated current', unit: 'A', required: true, sourceKeys: ['current'] },
      { code: 'EF000003', label: 'Rated voltage', unit: 'V', required: true, sourceKeys: ['voltage', 'voltage_ac'] },
      { code: 'EF000010', label: 'Number of poles', unit: null, required: true, sourceKeys: ['poles'] },
      { code: 'EF000006', label: 'Degree of protection', unit: null, required: true, sourceKeys: ['protection_rating'] },
    ],
  },
];
