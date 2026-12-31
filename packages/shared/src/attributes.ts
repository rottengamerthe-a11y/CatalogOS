import type { AttributeGroup } from './types.js';

export interface AttributeDefinition {
  key: string;
  label: string;
  group: AttributeGroup;
  unit: string | null;
  dataType: 'string' | 'number' | 'boolean' | 'enum';
  /** Header / datasheet aliases used by the deterministic extractor. Lower-case. */
  aliases: string[];
  /** Expected magnitude range for numeric validation (in the canonical unit). */
  range?: [number, number];
  enumValues?: string[];
  required?: boolean;
  description?: string;
}

const def = (
  key: string,
  label: string,
  group: AttributeGroup,
  unit: string | null,
  dataType: AttributeDefinition['dataType'],
  aliases: string[],
  extra: Partial<AttributeDefinition> = {},
): AttributeDefinition => ({ key, label, group, unit, dataType, aliases, ...extra });

/**
 * Canonical attribute dictionary. Extraction maps source terminology onto these keys,
 * while the manufacturer's original wording is preserved on the source reference.
 * Products are not forced into one flat shape: attributes are stored per product.
 */
export const ATTRIBUTE_DEFINITIONS: AttributeDefinition[] = [
  def('sku', 'Manufacturer part number', 'identification', null, 'string', [
    'sku', 'part number', 'part no', 'partno', 'mpn', 'article number', 'article no',
    'catalogue number', 'catalog number', 'product code', 'item number', 'order code', 'type',
  ], { required: true }),
  def('name', 'Product name', 'identification', null, 'string', [
    'product name', 'name', 'description short', 'short description', 'designation', 'title',
  ], { required: true }),
  def('description', 'Description', 'identification', null, 'string', [
    'description', 'product description', 'long description', 'details', 'remarks',
  ], { required: true }),
  def('brand', 'Brand', 'identification', null, 'string', [
    'brand', 'manufacturer', 'make', 'trade name',
  ], { required: true }),
  def('category', 'Product category', 'identification', null, 'string', [
    'category', 'product category', 'product group', 'family', 'range', 'series', 'type group',
  ], { required: true }),
  def('ean', 'EAN / GTIN', 'identification', null, 'string', [
    'ean', 'ean13', 'gtin', 'gtin13', 'barcode', 'upc',
  ]),
  def('tariff_code', 'Customs tariff number', 'commercial', null, 'string', [
    'tariff code', 'hs code', 'customs tariff', 'commodity code',
  ]),
  def('country_of_origin', 'Country of origin', 'commercial', null, 'string', [
    'country of origin', 'origin', 'made in',
  ]),

  def('voltage', 'Rated voltage', 'electrical', 'V', 'number', [
    'voltage', 'rated voltage', 'nominal voltage', 'operating voltage', 'supply voltage', 'ue', 'un', 'u e',
  ], { range: [1, 100000] }),
  def('voltage_ac', 'Rated voltage AC', 'electrical', 'V', 'number', [
    'rated voltage ac', 'ac voltage', 'voltage ac',
  ], { range: [1, 100000] }),
  def('voltage_dc', 'Rated voltage DC', 'electrical', 'V', 'number', [
    'rated voltage dc', 'dc voltage', 'voltage dc',
  ], { range: [1, 100000] }),
  def('current', 'Rated current', 'electrical', 'A', 'number', [
    'current', 'rated current', 'nominal current', 'in', 'i n', 'current rating', 'amperage',
  ], { range: [0.001, 10000] }),
  def('frequency', 'Frequency', 'electrical', 'Hz', 'number', [
    'frequency', 'rated frequency', 'mains frequency',
  ], { range: [1, 1000] }),
  def('poles', 'Number of poles', 'electrical', null, 'number', [
    'poles', 'number of poles', 'pole', 'ways', 'no. of poles', 'nº poles', 'n° poles', 'no poles',
  ], { range: [1, 24] }),
  def('breaking_capacity', 'Breaking capacity', 'electrical', 'kA', 'number', [
    'breaking capacity', 'rated breaking capacity', 'short circuit capacity', 'short-circuit capacity',
    'short circuit rating', 'short-circuit rating', 'short circuit breaking capacity', 'short-circuit breaking capacity',
    'rated short circuit capacity', 'rated short-circuit capacity', 'icn', 'icu',
    'interr rating', 'interr. rating', 'interrupting rating', 'interrupting capacity',
  ], { range: [0.1, 200] }),
  def('thermal_trip', 'Thermal trip', 'electrical', 'A', 'string', [
    'thermal trip', 'thermal trip (a)', 'thermal setting',
  ]),
  def('instantaneous_trip', 'Instantaneous trip', 'electrical', 'A', 'string', [
    'instantaneous trip', 'instant trip', 'instant. trip', 'instant. trip (a)',
  ]),
  def('thermal_adjustment', 'Thermal adjustment', 'electrical', 'In', 'string', [
    'thermal adjustment',
  ]),
  def('magnetic_setting', 'Magnetic setting', 'electrical', 'In', 'string', [
    'magnetic setting',
  ]),
  def('magnetic_setting_fixed_value', 'Magnetic setting fixed value', 'electrical', 'A', 'number', [
    'magnetic setting fixed value',
  ], { range: [1, 100000] }),
  def('earth_leakage_sensitivity', 'Earth leakage sensitivity', 'electrical', 'A', 'string', [
    'earth leakage sensitivity',
  ]),
  def('earth_leakage_tripping_delay', 'Earth leakage tripping delay', 'electrical', 's', 'string', [
    'earth leakage tripping delay', 'earth leakage delay',
  ]),
  def('earth_leakage_module_display', 'Earth leakage module display', 'electrical', null, 'string', [
    'earth leakage module display',
  ]),
  def('earth_leakage_delay_condition', 'Earth leakage delay condition', 'electrical', null, 'string', [
    'earth leakage delay condition',
  ]),
  def('Ir', 'Overload trip setting (Ir)', 'electrical', null, 'string', [
    'overload trip setting ir',
  ]),
  def('Tr', 'Overload time delay (Tr)', 'electrical', 's', 'string', [
    'overload time delay tr',
  ]),
  def('Isd', 'Short-circuit trip setting (Isd)', 'electrical', null, 'string', [
    'short circuit trip setting isd',
  ]),
  def('Tsd', 'Short-circuit time delay (Tsd)', 'electrical', 's', 'string', [
    'short circuit time delay tsd',
  ]),
  def('energy_metering_functions', 'Energy metering functions', 'electrical', null, 'string', [
    'energy metering functions',
  ]),
  def('trip_unit', 'Trip unit', 'electrical', null, 'string', [
    'trip unit', 'trip unit type',
  ]),
  def('power', 'Power rating', 'electrical', 'W', 'number', [
    'power', 'power rating', 'rated power', 'wattage',
  ], { range: [0.001, 10000000] }),
  def('power_loss', 'Power loss', 'electrical', 'W', 'number', ['power loss', 'dissipation']),
  def('insulation_voltage', 'Insulation voltage', 'electrical', 'V', 'number', [
    'insulation voltage', 'rated insulation voltage', 'ui',
  ], { range: [1, 100000] }),
  def('impulse_voltage', 'Impulse withstand voltage', 'electrical', 'kV', 'number', [
    'impulse voltage', 'rated impulse voltage', 'uimp',
  ], { range: [0.1, 100] }),
  def('connection_type', 'Connection type', 'electrical', null, 'string', [
    'connection type', 'connection', 'terminal type', 'termination',
  ]),
  def('cable_cross_section', 'Cable cross-section', 'electrical', 'mm²', 'number', [
    'cable cross section', 'cross section', 'conductor cross-section', 'cross-sectional area', 'mm2',
  ], { range: [0.01, 1000] }),

  def('height', 'Height', 'mechanical', 'mm', 'number', ['height', 'h'], { range: [0.1, 10000] }),
  def('width', 'Width', 'mechanical', 'mm', 'number', ['width', 'w'], { range: [0.1, 10000] }),
  def('depth', 'Depth', 'mechanical', 'mm', 'number', ['depth', 'd', 'length of installation'], { range: [0.1, 10000] }),
  def('length', 'Length', 'mechanical', 'mm', 'number', ['length'], { range: [0.1, 100000] }),
  def('frame_compatibility', 'Frame compatibility', 'mechanical', null, 'string', [
    'frame compatibility', 'compatible frame', 'compatible frames',
  ]),
  def('dimensions', 'Dimensions', 'mechanical', 'mm', 'string', [
    'dimensions', 'size', 'dimension', 'overall dimensions',
  ]),
  def('weight', 'Weight', 'mechanical', 'kg', 'number', ['weight', 'net weight', 'mass'], { range: [0.0001, 100000] }),
  def('mounting', 'Mounting', 'mechanical', null, 'string', [
    'mounting', 'mounting type', 'installation', 'mounting method',
  ]),
  def('protection_rating', 'Protection rating (IP)', 'mechanical', null, 'string', [
    'protection rating', 'ip rating', 'ip protection', 'degree of protection', 'ingress protection',
  ]),
  def('operating_temperature', 'Operating temperature', 'mechanical', '°C', 'number', [
    'operating temperature', 'temperature range', 'ambient temperature',
  ], { range: [-60, 200] }),

  def('material', 'Material', 'materials', null, 'string', [
    'material', 'housing material', 'body material', 'insulation material',
  ]),
  def('color', 'Colour', 'materials', null, 'string', ['color', 'colour', 'finish']),

  def('certifications', 'Certifications', 'compliance', null, 'string', [
    'certifications', 'certification', 'approvals', 'marks',
  ]),
  def('standards', 'Standards', 'compliance', null, 'string', [
    'standards', 'standard', 'norm', 'compliant with',
  ]),
  def('rohs', 'RoHS', 'compliance', null, 'boolean', ['rohs', 'rohs compliant']),
  def('reach', 'REACH', 'compliance', null, 'boolean', ['reach']),

  def('packaging_quantity', 'Packaging quantity', 'packaging', 'pcs', 'number', [
    'packaging quantity', 'pack quantity', 'units per pack', 'minimum order quantity', 'moq', 'pieces per box',
  ], { range: [1, 1000000] }),
  def('packaging_type', 'Packaging type', 'packaging', null, 'string', [
    'packaging type', 'packaging', 'package',
  ]),
  def('warranty', 'Warranty', 'commercial', 'months', 'number', ['warranty', 'warranty period'], { range: [1, 600] }),
  def('image_reference', 'Image reference', 'other', null, 'string', [
    'image', 'image url', 'image reference', 'photo', 'picture', 'datasheet', 'datasheet url',
  ], { description: 'Link or file reference to product imagery supplied by the manufacturer.' }),
];

export const ATTRIBUTE_BY_KEY: Record<string, AttributeDefinition> = Object.fromEntries(
  ATTRIBUTE_DEFINITIONS.map((a) => [a.key, a]),
);

/** Lookup used by the extractor: normalised header -> canonical attribute key. */
export const ATTRIBUTE_ALIAS_INDEX: Record<string, string> = (() => {
  const index: Record<string, string> = {};
  for (const a of ATTRIBUTE_DEFINITIONS) {
    for (const alias of new Set([a.key.replace(/_/g, ' '), a.label.toLowerCase(), ...a.aliases])) {
      index[normaliseHeader(alias)] = a.key;
    }
  }
  return index;
})();

export function normaliseHeader(input: string): string {
  return input
    .toLowerCase()
    .replace(/[()[\]{}]/g, ' ')
    .replace(/[^a-z0-9²°]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Fields every product needs before it can be exported (overridable per category). */
export const DEFAULT_REQUIRED_ATTRIBUTES = ['sku', 'name', 'category', 'brand', 'description'];

export const CERTIFICATION_PATTERN =
  /\b(CE|UKCA|UL|cULus|CSA|VDE|TÜV|TUV|SEMKO|KEMA|CCC|CQC|EAC|GOST|SAA|RCM|IECEE|CB|ENEC|RoHS|REACH|NF|IMQ)\b/g;

export const STANDARD_PATTERN = /\b(IEC|EN|ISO|DIN|VDE|UL|ANSI|BS|NF|GB|ASTM)[\s-]?\d{3,5}(?:[-:]\d+)*/gi;
