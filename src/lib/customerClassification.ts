// customerClassification.ts
// ─────────────────────────────────────────────────────────────────────────────
// How wholesale customers are classified (Joe, 23 Dec 2026).
//
// The old Corporate / Wholesaler split told nobody who to call or what to
// pitch. Wholesale customers are now described by:
//   - business type  what kind of outlet it is (baby shop, pharmacy, mangi...)
//   - region         where it is, from a fixed list
//   - area           for Dar es Salaam only, which part of the city
//
// The lists live here and nowhere else, so every screen offers the same
// choices and reports group cleanly. The business-type values are also held
// by a database check (migration 20261223120000), so add a type in both.
//
// The guess functions only SUGGEST values from a customer's name and address
// for the Classify screen. Nothing they return is saved until a person
// confirms it.
// ─────────────────────────────────────────────────────────────────────────────

export const BUSINESS_TYPES = [
  { value: 'baby_shop',           label: 'Baby shop' },
  { value: 'pharmacy',            label: 'Pharmacy' },
  { value: 'supermarket',         label: 'Supermarket' },
  { value: 'mangi_shop',          label: 'Mangi shop (duka)' },
  { value: 'hospital_clinic',     label: 'Hospital or clinic' },
  { value: 'cosmetics_shop',      label: 'Cosmetics shop' },
  { value: 'individual_reseller', label: 'Individual reseller' },
  { value: 'distributor',         label: 'Distributor' },
  { value: 'other',               label: 'Other' },
] as const

export type BusinessType = typeof BUSINESS_TYPES[number]['value']

export const businessTypeLabel = (v?: string | null): string =>
  BUSINESS_TYPES.find(t => t.value === v)?.label || ''

export const DAR = 'Dar es Salaam'
export const OUTSIDE_TZ = 'Outside Tanzania'

/** Dar es Salaam first (most customers), then the other regions A to Z. */
export const REGIONS: string[] = [
  DAR,
  'Arusha', 'Dodoma', 'Geita', 'Iringa', 'Kagera', 'Katavi', 'Kigoma', 'Kilimanjaro',
  'Lindi', 'Manyara', 'Mara', 'Mbeya', 'Morogoro', 'Mtwara', 'Mwanza', 'Njombe',
  'Pwani', 'Rukwa', 'Ruvuma', 'Shinyanga', 'Simiyu', 'Singida', 'Songwe', 'Tabora',
  'Tanga', 'Zanzibar (Unguja)', 'Zanzibar (Pemba)',
  OUTSIDE_TZ,
]

/** Parts of Dar es Salaam, for planning visits and deliveries inside the city. */
export const DAR_AREAS: string[] = [
  'Kariakoo', 'City Centre (Posta)', 'Upanga', 'Ilala', 'Buguruni', 'Tabata', 'Segerea',
  'Ukonga', 'Gongo la Mboto', 'Kinondoni', 'Magomeni', 'Manzese', 'Sinza', 'Mwenge',
  'Mikocheni', 'Masaki / Msasani', 'Kawe', 'Mbezi Beach', 'Tegeta', 'Bunju',
  'Ubungo', 'Kimara', 'Mbezi Luis', 'Kibamba', 'Goba', 'Temeke', 'Mbagala',
  'Chamazi', 'Kigamboni', 'Other part of Dar',
]

// ── Suggestions (Classify screen only) ──────────────────────────────────────

const TYPE_HINTS: [RegExp, BusinessType][] = [
  [/pharm|duka la dawa|chemist|famasi|\bdawa\b|medicare|medics?\b/i, 'pharmacy'],
  [/super ?market|mini ?market|hyper ?market|\bmart\b/i, 'supermarket'],
  [/hospital|clinic|dispensary|health cent|zahanati|polyclinic|\bdr\.? /i, 'hospital_clinic'],
  [/cosmetic|beauty|urembo/i, 'cosmetics_shop'],
  [/distribut|supplier|wholesal|enterprises?\b|traders?\b/i, 'distributor'],
  [/bab(y|ies)|bebe|kids|mama|mtoto|watoto|maternity|mother|\bmom\b|\btoto\b|newborn|new born|diaper|toys|little world/i, 'baby_shop'],
]

/** Best guess at the business type from the trading name, or '' if unclear. */
export function guessBusinessType(name: string): BusinessType | '' {
  for (const [re, type] of TYPE_HINTS) if (re.test(name)) return type
  return ''
}

// Town or district as it appears in names and addresses -> region.
const TOWN_TO_REGION: [RegExp, string][] = [
  [/mwanza/i, 'Mwanza'], [/arusha/i, 'Arusha'], [/dodoma/i, 'Dodoma'], [/mbeya/i, 'Mbeya'],
  [/morogoro/i, 'Morogoro'], [/\btanga\b/i, 'Tanga'], [/moshi|kilimanjaro/i, 'Kilimanjaro'],
  [/mtwara/i, 'Mtwara'], [/iringa/i, 'Iringa'], [/tabora/i, 'Tabora'], [/kigoma/i, 'Kigoma'],
  [/shinyanga|kahama/i, 'Shinyanga'], [/songea|ruvuma/i, 'Ruvuma'], [/singida/i, 'Singida'],
  [/bukoba|kagera/i, 'Kagera'], [/musoma|tarime|\bmara\b/i, 'Mara'], [/tunduma|songwe/i, 'Songwe'],
  [/geita/i, 'Geita'], [/chalinze|kibaha|bagamoyo|mkuranga|pwani/i, 'Pwani'], [/\blindi\b/i, 'Lindi'],
  [/sumbawanga|rukwa/i, 'Rukwa'], [/njombe|makambako/i, 'Njombe'], [/babati|manyara/i, 'Manyara'],
  [/mpanda|katavi/i, 'Katavi'], [/bariadi|simiyu/i, 'Simiyu'],
  [/pemba/i, 'Zanzibar (Pemba)'], [/zanzibar|unguja/i, 'Zanzibar (Unguja)'],
  [/nairobi|kenya|kampala|uganda|kigali|rwanda|lusaka|zambia|malawi|burundi|congo/i, OUTSIDE_TZ],
]

// Dar es Salaam place names -> area. Longer names first so "Mbezi Beach" is
// not read as "Mbezi Luis".
const PLACE_TO_AREA: [RegExp, string][] = [
  [/kariakoo|k\/koo|gerezani|msimbazi/i, 'Kariakoo'], [/posta|city cent|kivukoni|kisutu/i, 'City Centre (Posta)'],
  [/upanga/i, 'Upanga'], [/buguruni/i, 'Buguruni'], [/tabata/i, 'Tabata'], [/segerea/i, 'Segerea'],
  [/ukonga|tazara|airport|kipawa/i, 'Ukonga'], [/gongo ?la ?mboto|g\/mboto/i, 'Gongo la Mboto'],
  [/magomeni/i, 'Magomeni'], [/manzese/i, 'Manzese'], [/sinza|mabibo|mori\b/i, 'Sinza'],
  [/mwenge|makumbusho|kijitonyama/i, 'Mwenge'], [/mikocheni|victoria/i, 'Mikocheni'],
  [/masaki|msasani|oyster ?bay/i, 'Masaki / Msasani'], [/\bkawe\b/i, 'Kawe'],
  [/mbezi beach|africana/i, 'Mbezi Beach'], [/tegeta|boko/i, 'Tegeta'], [/bunju/i, 'Bunju'],
  [/ubungo/i, 'Ubungo'], [/kimara/i, 'Kimara'], [/mbezi lu|mbezi mwisho|magufuli/i, 'Mbezi Luis'],
  [/kibamba/i, 'Kibamba'], [/\bgoba\b/i, 'Goba'], [/mbagala/i, 'Mbagala'], [/chamazi/i, 'Chamazi'],
  [/kigamboni/i, 'Kigamboni'], [/temeke|chang'?ombe/i, 'Temeke'], [/kinondoni/i, 'Kinondoni'],
  [/\bilala\b/i, 'Ilala'],
]

/** Best guess at region and (for Dar) area from the name and address. */
export function guessLocation(name: string, address?: string | null): { region: string; area: string } {
  const text = `${name} ${address || ''}`
  for (const [re, area] of PLACE_TO_AREA) if (re.test(text)) return { region: DAR, area }
  for (const [re, region] of TOWN_TO_REGION) if (re.test(text)) return { region, area: '' }
  if (/dar es salaam|\bdsm\b|\bdar\b/i.test(text)) return { region: DAR, area: '' }
  return { region: '', area: '' }
}
