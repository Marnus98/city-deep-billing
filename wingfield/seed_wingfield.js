// seed_wingfield.js - imports the parsed Wingfield Business Park workbook JSON (produced by
// extract_wingfield.py, one file per month, July 2025 - July 2026) into Wingfield's own SQLite
// database (see properties.js: dbFile 'wingfield.db', completely separate from City Deep's
// 'city-deep.db' - no shared tables, no property_id column to forget in a WHERE clause).
//
// Mirrors seed.js's structure and discipline (independently recompute every bill from raw
// consumption + tariff rates via calc_wingfield.js, store the workbook's own cached totals in
// excel_reference purely for the reconciliation report, document quirks instead of silently
// "fixing" them) but is intentionally its own file rather than a generic property-agnostic
// importer: Wingfield's tariff structure, sheet layout, and a handful of source-data quirks
// (see below) are different enough from City Deep's that sharing one script would mean threading
// property-specific special cases through a single function - two small clear scripts beat one
// tangled one.
const fs = require('fs');
const path = require('path');
const { open, migrate } = require('../db');
const calc = require('./calc_wingfield');
const { seedUsers: seedUsersShared } = require('../shared_seed_users');

let db;

function run(sql, params = []) { return db.prepare(sql).run(...params); }
function get(sql, params = []) { return db.prepare(sql).get(...params); }
function all(sql, params = []) { return db.prepare(sql).all(...params); }

// ---------- Users ----------
// Same shared-login pool as every other property (see shared_seed_users.js) - one set of
// admin/billing/reviewer/viewer credentials works across the whole platform (user's explicit
// choice, not assumed).
function seedUsers() {
  if (seedUsersShared(db)) {
    console.log('Seeded users: admin/admin123, billing/billing123, reviewer/reviewer123, viewer/viewer123');
  }
}

// ---------- Tenant name aliasing ----------
// The Electrical Billing and Water Billing sheets spell a handful of the same real tenant
// differently between the two sheets (confirmed by cross-checking meter serials/locations, not
// guessed): 'Cards Plus' vs 'Card Plus', 'TRVSA' vs 'TRSAV' (a transposition typo on one side -
// which spelling is "correct" is not determinable from the data alone, so 'TRVSA' - the
// Electrical Billing spelling - was picked as canonical, arbitrarily but consistently), and
// 'Common Area/Refinery' vs 'Common area'. Filenames also vary a trailing-space/suffix on the
// Electrical side across months ('Overnight Logistics ', 'Sange SA ', one month's
// 'Arch International Logistics (Pyt) Ltd' vs every other month's 'Arch International
// Logistics'). All names are trimmed first, then run through this map.
const TENANT_NAME_ALIASES = {
  'Card Plus': 'Cards Plus',
  'TRSAV': 'TRVSA',
  'Common area': 'Common Area/Refinery',
  'Arch International Logistics (Pyt) Ltd': 'Arch International Logistics',
};
function canonicalTenantName(name) {
  const trimmed = (name || '').trim();
  return TENANT_NAME_ALIASES[trimmed] || trimmed;
}

// These three blocks are bulk/reference supply meters, not tenants - 'Main Council Meter' and
// 'Subatation Totals' on the electrical side, and (by the same logic, same magnitude of scale -
// R126,175 for July 2026 alone vs the largest real tenant water bill of ~R10,700) 'Council' on
// the water side. Its own meter serials (100087357, 60351776, 8SEN0118757810, CRICW617N) match
// the raw 'Water' sheet's own labels for the bulk Council supply/check meters. Matches the user's
// explicit decision to exclude the electrical bulk meters from tenant billing, extended here to
// water's equivalent bulk meter for consistency. Their raw readings are still imported (see
// seedBulkMeters below) so nothing is silently discarded - they just never generate a tenant bill.
const EXCLUDED_TENANT_NAMES = new Set(['Main Council Meter', 'Subatation Totals', 'Council']);

// ---------- Tariffs ----------
// buildWingfieldTariffParams lives in calc_wingfield.js (shared with the calc engine itself, so
// the B-cell mapping is defined in exactly one place). Confirmed against the Tariff sheet's own
// row labels: B3 Basic charge, B4 Capacity charge (R/Amp), B8 "Active Tariff" (the sheet's own
// season-resolved low/high energy rate - reused as-is rather than re-deriving winter/summer
// ourselves), B12 Water usage, B13 Sewage.
function seedTariffsAndPeriod(monthData) {
  const { period, tariff_raw, label } = monthData;
  const tariff = calc.buildWingfieldTariffParams(tariff_raw);

  let bp = get('SELECT * FROM billing_periods WHERE label = ?', [label]);
  // 'adopt_manual_period' (set in the JSON): the client has already created this month's billing
  // period by hand on the platform (Billing Periods > New) under whatever label they typed. Rather
  // than leaving that empty/partial period behind next to a second, seeded one, take it over: the
  // file's label and dates win. Only periods whose label isn't one of the file labels, and whose
  // start date sits within 20 days of this file's start, are eligible.
  if (monthData.adopt_manual_period) {
    const fileLabels = MONTH_FILES.map((f) => f.replace(/^wingfield_|\.json$/g, ''));
    const lo = new Date(Date.parse(period.start) - 20 * 86400000).toISOString().slice(0, 10);
    const hi = new Date(Date.parse(period.start) + 20 * 86400000).toISOString().slice(0, 10);
    const manual = all('SELECT * FROM billing_periods WHERE start_date BETWEEN ? AND ?', [lo, hi])
      .filter((p) => !fileLabels.includes(p.label) || p.label === label);
    if (manual.length) {
      const keep = (bp && manual.find((p) => p.id === bp.id)) || manual[0];
      run('UPDATE billing_periods SET label=?, start_date=?, end_date=?, invoice_date=?, due_date=? WHERE id=?',
        [label, period.start, period.end, period.end, period.end, keep.id]);
      bp = get('SELECT * FROM billing_periods WHERE id = ?', [keep.id]);
    }
  }
  if (!bp) {
    run('INSERT INTO billing_periods (label, start_date, end_date, invoice_date, due_date) VALUES (?,?,?,?,?)',
      [label, period.start, period.end, period.end, period.end]);
    bp = get('SELECT * FROM billing_periods WHERE label = ?', [label]);
  }

  const tariffDefs = [
    ['electricity', null, 'Wingfield Electrical (basic + capacity + energy)'],
    ['water', null, 'Wingfield Water / Sewage'],
  ];
  for (const [utility, code, name] of tariffDefs) {
    let t = get('SELECT * FROM tariffs WHERE utility_type=? AND (code IS ?)', [utility, code]);
    if (!t) {
      run('INSERT INTO tariffs (utility_type, code, name) VALUES (?,?,?)', [utility, code, name]);
      t = get('SELECT * FROM tariffs WHERE utility_type=? AND (code IS ?)', [utility, code]);
    }
    const params = utility === 'electricity'
      ? { basicCharge: tariff.basicCharge, capacityRatePerAmp: tariff.capacityRatePerAmp, energyRate: tariff.energyRate }
      : { waterRate: tariff.waterRate, sanitationRate: tariff.sanitationRate };
    const openVersion = get('SELECT * FROM tariff_versions WHERE tariff_id=? AND effective_to IS NULL', [t.id]);
    const json = JSON.stringify(params);
    if (!openVersion || openVersion.params_json !== json) {
      if (openVersion) run('UPDATE tariff_versions SET effective_to=? WHERE id=?', [period.start, openVersion.id]);
      run('INSERT INTO tariff_versions (tariff_id, effective_from, effective_to, params_json, vat_rate) VALUES (?,?,?,?,?)',
        [t.id, period.start, null, json, 0.15]);
    }
  }
  return { billingPeriod: bp, tariff };
}

// ---------- Tenants / Meters ----------
const SITE_NAME = 'Wingfield Business Park';
function getOrCreateTenant(name) {
  let site = get('SELECT * FROM sites WHERE name=?', [SITE_NAME]);
  if (!site) { run('INSERT INTO sites (name) VALUES (?)', [SITE_NAME]); site = get('SELECT * FROM sites WHERE name=?', [SITE_NAME]); }
  let tenant = get('SELECT * FROM tenants WHERE name=?', [name]);
  if (!tenant) {
    run('INSERT INTO tenants (site_id, name, unit, status) VALUES (?,?,?,?)', [site.id, name, null, 'active']);
    tenant = get('SELECT * FROM tenants WHERE name=?', [name]);
  }
  return tenant;
}

function getOrCreateMeter(serial, utilityType, role, location) {
  let m = get('SELECT * FROM meters WHERE serial=?', [serial]);
  if (!m) {
    run('INSERT INTO meters (serial, utility_type, role, location, unit_scale) VALUES (?,?,?,?,1)', [serial, utilityType, role, location]);
    m = get('SELECT * FROM meters WHERE serial=?', [serial]);
  }
  return m;
}

// Fixed 2026-09-30 (same root-cause fix applied to city-deep/seed.js's own upsertAssignment - see
// that file's comment for the full story): looking up "whichever row currently has effective_to IS
// NULL, most recently inserted" only works the very first time a meter's history is built
// chronologically into an empty table. server.js re-runs this whole historical seed on every boot
// against the same persistent db, so a re-seed reprocesses month 1 while the "open" row is actually
// whatever the LAST prior run left open (the newest month) - unrelated to month 1's own periodStart.
// That mismatch silently duplicated every assignment row on every redeploy (or worse, corrupted
// effective_to). Fixed by keying lookups on (meter_id, effective_from) - one historical episode's
// natural identity - instead of "the currently open row".
function upsertAssignment({ meterId, tenantId, sign, breakerAmp, periodStart }) {
  const matches = (row) => !!row && row.tenant_id === tenantId && row.sign === sign &&
    Math.abs((row.capacity_charge_override ?? 0) - (breakerAmp ?? 0)) < 1e-6;
  const existingAtStart = get('SELECT * FROM meter_assignments WHERE meter_id=? AND effective_from=?', [meterId, periodStart]);
  if (matches(existingAtStart)) return existingAtStart;
  if (existingAtStart) {
    run('UPDATE meter_assignments SET tenant_id=?, sign=?, capacity_charge_override=? WHERE id=?',
      [tenantId, sign, breakerAmp ?? null, existingAtStart.id]);
    return get('SELECT * FROM meter_assignments WHERE id=?', [existingAtStart.id]);
  }
  const covering = get(
    'SELECT * FROM meter_assignments WHERE meter_id=? AND effective_from<? AND (effective_to IS NULL OR effective_to>?) ORDER BY effective_from DESC LIMIT 1',
    [meterId, periodStart, periodStart]
  );
  if (covering) run('UPDATE meter_assignments SET effective_to=? WHERE id=?', [periodStart, covering.id]);
  run(`INSERT INTO meter_assignments
      (meter_id, tenant_id, tariff_code, service_charge_flag, sign, allocation_pct, capacity_charge_override, effective_from)
      VALUES (?,?,?,?,?,?,?,?)`,
    [meterId, tenantId, null, 1, sign, 1, breakerAmp ?? null, periodStart]);
  return get('SELECT * FROM meter_assignments WHERE meter_id=? AND effective_from=?', [meterId, periodStart]);
}

// A handful of meters physically sit on one tenant's board but are billed to a different tenant
// (e.g. an MTN or Vodacom antenna wired through another tenant's DB). Confirmed by cross-checking
// the source sheet: the antenna's meter appears twice each month - once as a positive charge
// under its real payer (MTN/Vodacom), and once inside the host tenant's own block as an equal and
// opposite negative "energy_charge" line, netting the load back out of the host's bill. Sign is
// detected from that polarity rather than a hardcoded meter/tenant list - safer against next
// month's roster changing.
//
// `hasBasicCharge`/`hasCapacityCharge` are read independently, straight off whether the source
// row's own basic_charge/capacity_charge columns are populated - confirmed these are two separate,
// consistent business rules (not "credit rows only"): every row in the "Common Area/Refinery"
// block, for instance, carries a basic charge but never a capacity charge, all 13 months.
//
// Quantity is taken as the absolute value of the source consumption reading, not the raw signed
// figure: one row in Nov 2025 ("Lear Security Meter Entrance") has a meter-rollover artifact
// (end < start, so raw consumption reads negative) but a genuine positive energy_charge - Excel's
// own figure confirms the true billed direction is positive, so abs(consumption) with the
// detected sign reproduces it exactly, while still correctly flipping true credit rows negative.
function signAndCharges(row) {
  const isCredit = (row.energy_charge != null && row.energy_charge < 0) || (row.row_total != null && row.row_total < 0);
  return {
    sign: isCredit ? -1 : 1,
    hasBasicCharge: row.basic_charge != null,
    hasCapacityCharge: row.capacity_charge != null,
  };
}

// ---------- Bill generation ----------
function generateBill(tenant, billingPeriod, elecMeterRows, waterMeterRows, tariff) {
  const lineItems = [];
  let elecKwhTotal = 0, waterKlTotal = 0;

  for (const row of elecMeterRows) {
    const meter = getOrCreateMeter(row.serial, 'electricity', 'tenant', row.location);
    run(`INSERT OR REPLACE INTO meter_readings (meter_id, billing_period_id, start_reading, end_reading, source)
         VALUES (?,?,?,?,?)`, [meter.id, billingPeriod.id, row.start || 0, row.end || 0, 'excel_import']);

    const { sign, hasBasicCharge, hasCapacityCharge } = signAndCharges(row);
    const consumptionKwh = Math.abs(row.consumption || 0);
    const breakerAmp = hasCapacityCharge ? row.breaker : null;
    upsertAssignment({ meterId: meter.id, tenantId: tenant.id, sign, breakerAmp, periodStart: billingPeriod.start_date });

    const result = calc.calcElectricityMeterLine({
      consumptionKwh, breakerAmp, sign, hasBasicCharge, basicChargeAmount: row.basic_charge, tariff,
    });
    for (const li of result.lineItems) lineItems.push({ ...li, meter_id: meter.id, utility_type: 'electricity' });
    elecKwhTotal += consumptionKwh * sign;
  }

  for (const row of waterMeterRows) {
    const meter = getOrCreateMeter(row.serial, 'water', 'tenant', null);
    run(`INSERT OR REPLACE INTO meter_readings (meter_id, billing_period_id, start_reading, end_reading, source)
         VALUES (?,?,?,?,?)`, [meter.id, billingPeriod.id, row.start || 0, row.end || 0, 'excel_import']);

    upsertAssignment({ meterId: meter.id, tenantId: tenant.id, sign: 1, breakerAmp: null, periodStart: billingPeriod.start_date });

    const result = calc.calcWaterMeterLine({ consumptionKl: row.consumption, tariff });
    for (const li of result.lineItems) lineItems.push({ ...li, meter_id: meter.id, utility_type: 'water' });
    waterKlTotal += row.consumption || 0;
  }

  const subtotal = calc.sumLineItems(lineItems);
  const vatRate = 0.15;
  const vatAmount = calc.round2(subtotal * vatRate);
  const total = calc.round2(subtotal + vatAmount);

  run('DELETE FROM bill_line_items WHERE bill_id IN (SELECT id FROM bills WHERE tenant_id=? AND billing_period_id=?)', [tenant.id, billingPeriod.id]);
  run('DELETE FROM bills WHERE tenant_id=? AND billing_period_id=?', [tenant.id, billingPeriod.id]);
  run(`INSERT INTO bills (tenant_id, billing_period_id, status, subtotal_excl_vat, vat_rate, vat_amount, total_incl_vat,
        electricity_consumption_kwh, water_consumption_m3, invoice_number)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [tenant.id, billingPeriod.id, 'finalised', subtotal, vatRate, vatAmount, total, calc.round2(elecKwhTotal), calc.round2(waterKlTotal),
     `WF-${billingPeriod.label}-${tenant.id}`]);
  const bill = get('SELECT * FROM bills WHERE tenant_id=? AND billing_period_id=?', [tenant.id, billingPeriod.id]);
  for (const li of lineItems) {
    run('INSERT INTO bill_line_items (bill_id, meter_id, utility_type, category, description, quantity, rate, amount) VALUES (?,?,?,?,?,?,?,?)',
      [bill.id, li.meter_id, li.utility_type, li.category, li.description, li.quantity, li.rate, li.amount]);
  }
  return { bill, subtotal };
}

// Main Council Meter / Subatation Totals (electrical) and Council (water) are excluded from
// tenant billing (see EXCLUDED_TENANT_NAMES) but their raw readings are still imported here as
// role='bulk' meters purely so nothing from the source workbook is silently dropped - same
// pattern as seed.js's SOLAR_BULK_EXPORT_METERS for City Deep's mini-substation meters.
function seedBulkMeters(monthData, billingPeriod) {
  const bulkBlocks = [
    ...monthData.electrical_billing.filter((t) => EXCLUDED_TENANT_NAMES.has(canonicalTenantName(t.name))),
    ...monthData.water_billing.filter((t) => EXCLUDED_TENANT_NAMES.has(canonicalTenantName(t.name))),
  ];
  for (const block of bulkBlocks) {
    const utilityType = monthData.electrical_billing.includes(block) ? 'electricity' : 'water';
    for (const row of block.meters) {
      const meter = getOrCreateMeter(row.serial, utilityType, 'bulk', row.location || block.name);
      run(`INSERT OR REPLACE INTO meter_readings (meter_id, billing_period_id, start_reading, end_reading, source)
           VALUES (?,?,?,?,?)`, [meter.id, billingPeriod.id, row.start || 0, row.end || 0, 'excel_import']);
    }
  }
}

function seedMonth(monthData) {
  const { billingPeriod, tariff } = seedTariffsAndPeriod(monthData);
  const elecTenantsByName = {};
  for (const t of monthData.electrical_billing) elecTenantsByName[canonicalTenantName(t.name)] = t;
  const waterTenantsByName = {};
  for (const t of monthData.water_billing) waterTenantsByName[canonicalTenantName(t.name)] = t;

  const allNames = new Set([...Object.keys(elecTenantsByName), ...Object.keys(waterTenantsByName)]);
  let count = 0;
  for (const name of allNames) {
    if (EXCLUDED_TENANT_NAMES.has(name)) continue;
    const tenant = getOrCreateTenant(name);
    const elecBlock = elecTenantsByName[name];
    const waterBlock = waterTenantsByName[name];
    generateBill(tenant, billingPeriod, elecBlock ? elecBlock.meters : [], waterBlock ? waterBlock.meters : [], tariff);

    if (elecBlock && elecBlock.totals) {
      run(`INSERT OR REPLACE INTO excel_reference (tenant_id, billing_period_id, utility_type, consumption, charge_total_excl_vat)
           VALUES (?,?,?,?,?)`,
        [tenant.id, billingPeriod.id, 'electricity',
         elecBlock.meters.reduce((s, m) => s + Math.abs(m.consumption || 0) * signAndCharges(m).sign, 0),
         elecBlock.totals.row_total]);
    }
    if (waterBlock && waterBlock.totals) {
      run(`INSERT OR REPLACE INTO excel_reference (tenant_id, billing_period_id, utility_type, consumption, charge_total_excl_vat)
           VALUES (?,?,?,?,?)`,
        [tenant.id, billingPeriod.id, 'water',
         waterBlock.meters.reduce((s, m) => s + (m.consumption || 0), 0),
         waterBlock.totals.row_total]);
    }
    count++;
  }
  seedBulkMeters(monthData, billingPeriod);
  // One-off tidy-up for an adopted manual period (see seedTariffsAndPeriod): the client had started
  // capturing other tenants' readings on the platform before their data was ready. Those partial
  // bills/manual readings are cleared ONCE (marker in billing_periods.notes) so only the tenants in
  // this file remain; after that, anything entered on the platform is left alone.
  if (monthData.adopt_manual_period && billingPeriod.notes !== 'adopted-manual-period-cleaned') {
    const keepIds = [...allNames].filter((n) => !EXCLUDED_TENANT_NAMES.has(n)).map((n) => getOrCreateTenant(n).id);
    const ph = keepIds.map(() => '?').join(',') || 'NULL';
    run(`DELETE FROM bill_line_items WHERE bill_id IN (SELECT id FROM bills WHERE billing_period_id=? AND tenant_id NOT IN (${ph}))`, [billingPeriod.id, ...keepIds]);
    run(`DELETE FROM bills WHERE billing_period_id=? AND tenant_id NOT IN (${ph})`, [billingPeriod.id, ...keepIds]);
    run("DELETE FROM meter_readings WHERE billing_period_id=? AND source='manual'", [billingPeriod.id]);
    run('UPDATE billing_periods SET notes=? WHERE id=?', ['adopted-manual-period-cleaned', billingPeriod.id]);
  }
  console.log(`Seeded ${count} tenants for period ${monthData.label} (${billingPeriod.start_date} - ${billingPeriod.end_date})`);
}

// All 14 imported months, June 2025 - July 2026 (see extract_wingfield.py for why filenames,
// not period-end dates, were used as labels - each file's own internal period falls entirely
// within the prior calendar month, which would otherwise collide with the following file's label).
//
// Client correction 2026-09-07: every label in this history was shifted back by exactly one
// calendar month (what was '2026-08' is now '2026-07', what was '2026-07' is now '2026-06', etc.,
// down to the original '2025-07' file which is now '2025-06') - the client's own workbooks were
// consistently one month ahead of the actual billing period they covered. Each file's own
// period.start/period.end dates are untouched, only the label (and filename) moved. The newest
// file, now labelled '2026-07', also carries the client's 2026-09-07 correction removing Sange
// SA's ELON086668 meter (see that file's own header/totals for detail).
const MONTH_FILES = [
  'wingfield_2025-06.json', 'wingfield_2025-07.json', 'wingfield_2025-08.json', 'wingfield_2025-09.json',
  'wingfield_2025-10.json', 'wingfield_2025-11.json', 'wingfield_2025-12.json', 'wingfield_2026-01.json',
  'wingfield_2026-02.json', 'wingfield_2026-03.json', 'wingfield_2026-04.json', 'wingfield_2026-05.json',
  'wingfield_2026-06.json', 'wingfield_2026-07.json', 'wingfield_2026-08.json', 'wingfield_2026-09.json',
  'wingfield_2026-10.json', 'wingfield_2026-11.json',
];

// ---------- Ptyprops 348 / Komatsu Offices cross-mirroring ----------
// Client feedback 2026-09-08: "Ptyprops 348 (Pty) Ltd" and "Komatsu Offices" are the same real
// occupant, and the client hasn't yet decided which of the two tenant records to actually invoice.
// From 2026-07 onward the source workbook moved this occupant's water meters (B-XUU984, B-XUV018)
// into a brand-new "Komatsu Offices" block while its electricity meter (ELON087025) stayed under
// "Ptyprops 348 (Pty) Ltd" - so neither record on its own shows the full picture, and before
// 2026-07 "Komatsu Offices" didn't exist as a tenant at all.
//
// Per the client's explicit instruction, both tenant records are kept as separate entries in the
// billing-slip list (not merged into one), but are made to fully mirror each other: for every
// period Ptyprops has data, both tenants show the SAME electricity + water consumption and
// charges, each fully included in that tenant's own total (not a reference-only line) -
// deliberately not deduplicated, so the client can compare both full slips side by side before
// deciding which one to actually send. Runs once, after seedMonth has processed every month's raw
// workbook data (which naturally produces the two lopsided records this function unions).
function mirrorPtypropsKomatsu() {
  const ptyprops = get('SELECT * FROM tenants WHERE name = ?', ['Ptyprops 348 (Pty) Ltd']);
  if (!ptyprops) return;
  const komatsu = getOrCreateTenant('Komatsu Offices');

  const periods = all('SELECT * FROM billing_periods ORDER BY start_date');
  let mirroredCount = 0;
  for (const bp of periods) {
    const ptyBill = get('SELECT * FROM bills WHERE tenant_id=? AND billing_period_id=?', [ptyprops.id, bp.id]);
    if (!ptyBill) continue; // Ptyprops itself has no data this period (e.g. 2025-06) - nothing to mirror

    const elecItems = all("SELECT * FROM bill_line_items WHERE bill_id=? AND utility_type='electricity'", [ptyBill.id]);
    const ptyWaterItems = all("SELECT * FROM bill_line_items WHERE bill_id=? AND utility_type='water'", [ptyBill.id]);
    const komBillExisting = get('SELECT * FROM bills WHERE tenant_id=? AND billing_period_id=?', [komatsu.id, bp.id]);
    const komWaterItemsOwn = komBillExisting
      ? all("SELECT * FROM bill_line_items WHERE bill_id=? AND utility_type='water'", [komBillExisting.id])
      : [];

    // Whichever tenant naturally has real (non-empty) water this period is the source of truth for
    // both copies - see header comment (the workbook only ever puts real water on one of the two).
    const waterSourceItems = ptyWaterItems.length ? ptyWaterItems : komWaterItemsOwn;

    rebuildMirroredBill(ptyprops, bp, elecItems, waterSourceItems);
    rebuildMirroredBill(komatsu, bp, elecItems, waterSourceItems);
    mirroredCount++;
  }
  console.log(`Mirrored Ptyprops 348 / Komatsu Offices electricity + water across ${mirroredCount} periods.`);
}

// Rebuilds one tenant's bill for a period from an already-computed set of electricity and water
// line items - used by mirrorPtypropsKomatsu so both tenants end up with byte-identical
// consumption and charges. Line items are copied by value (quantity/rate/amount), not re-derived
// from tariffs, so this exactly reproduces whatever the source tenant was actually charged.
function rebuildMirroredBill(tenant, billingPeriod, elecItems, waterItems) {
  const lineItems = [...elecItems, ...waterItems];
  const elecKwhTotal = elecItems.filter((li) => li.category === 'energy_charge').reduce((s, li) => s + (li.quantity || 0), 0);
  const waterKlTotal = waterItems.filter((li) => li.category === 'water_charge').reduce((s, li) => s + (li.quantity || 0), 0);
  const subtotal = calc.round2(lineItems.reduce((s, li) => s + li.amount, 0));
  const vatRate = 0.15;
  const vatAmount = calc.round2(subtotal * vatRate);
  const total = calc.round2(subtotal + vatAmount);

  run('DELETE FROM bill_line_items WHERE bill_id IN (SELECT id FROM bills WHERE tenant_id=? AND billing_period_id=?)', [tenant.id, billingPeriod.id]);
  run('DELETE FROM bills WHERE tenant_id=? AND billing_period_id=?', [tenant.id, billingPeriod.id]);
  run(`INSERT INTO bills (tenant_id, billing_period_id, status, subtotal_excl_vat, vat_rate, vat_amount, total_incl_vat,
        electricity_consumption_kwh, water_consumption_m3, invoice_number)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [tenant.id, billingPeriod.id, 'finalised', subtotal, vatRate, vatAmount, total, calc.round2(elecKwhTotal), calc.round2(waterKlTotal),
     `WF-${billingPeriod.label}-${tenant.id}`]);
  const bill = get('SELECT * FROM bills WHERE tenant_id=? AND billing_period_id=?', [tenant.id, billingPeriod.id]);
  for (const li of lineItems) {
    run('INSERT INTO bill_line_items (bill_id, meter_id, utility_type, category, description, quantity, rate, amount) VALUES (?,?,?,?,?,?,?,?)',
      [bill.id, li.meter_id, li.utility_type, li.category, li.description, li.quantity, li.rate, li.amount]);
  }
}

function main(dbFile = 'wingfield.db') {
  db = open(dbFile);
  migrate(db);
  const months = MONTH_FILES
    .map((f) => JSON.parse(fs.readFileSync(path.join(__dirname, 'imports', f), 'utf8')))
    .sort((a, b) => (a.period.start || '').localeCompare(b.period.start || ''));
  db.exec('BEGIN');
  try {
    seedUsers();
    for (const monthData of months) seedMonth(monthData);
    mirrorPtypropsKomatsu();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  console.log(`Seed complete (${months.length} months) into ${dbFile}.`);
  return db;
}

if (require.main === module) {
  main();
  db.close();
}
module.exports = { run: main };
