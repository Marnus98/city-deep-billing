// city-deep/seed.js - imports the parsed monthly workbook JSON (produced by extract.py, one file
// per month under city-deep/imports/) into the SQLite database, computing bills with calc.js as
// it goes, and storing the workbook's own totals in excel_reference for the reconciliation report.
//
// This is City Deep's property-specific seed script (see properties.js). `db` is opened lazily
// inside main(dbFile) rather than at module load time, because the multi-property platform now
// requires('./city-deep/seed') without necessarily wanting City Deep's database opened - only
// run(dbFile) (or `node city-deep/seed.js`, which defaults to City Deep's own file) actually opens
// anything. Shared platform code (db.js, calc.js, shared_seed_users.js) lives one level up at the
// repo root, hence the '../' requires below.
const fs = require('fs');
const path = require('path');
const { open, migrate } = require('../db');
const calc = require('../calc');
const { seedUsers: seedUsersShared } = require('../shared_seed_users');
const { applySolarRebates } = require('../billing');

let db;

function run(sql, params = []) { return db.prepare(sql).run(...params); }
function get(sql, params = []) { return db.prepare(sql).get(...params); }
function all(sql, params = []) { return db.prepare(sql).all(...params); }

// ---------- Users ----------
// Credentials themselves live in shared_seed_users.js (one place, shared with auth.db and every
// other property's seed script) - this just inserts them into City Deep's own db too, so its
// local audit_log.user_id foreign key has a matching row (see shared_seed_users.js for why).
function seedUsers() {
  if (seedUsersShared(db)) {
    console.log('Seeded users: admin/admin123, billing/billing123, reviewer/reviewer123, viewer/viewer123');
  }
}

// ---------- Tariffs ----------
function buildTariffParams(tariffRaw) {
  const B = (n) => tariffRaw[`B${n}`] ? tariffRaw[`B${n}`].B : null;
  const tariff1 = {
    serviceCharge: B(5), energyRate: B(9), demandKva: B(3), demandKvarh: B(4), surchargePct: B(8),
  };
  const tariff2 = {
    serviceCharge: B(20), capacityCharge: B(21),
    blocks: [
      { upTo: 500, rate: B(14) }, { upTo: 1000, rate: B(15) }, { upTo: 2000, rate: B(16) },
      { upTo: 3000, rate: B(17) }, { upTo: Infinity, rate: B(18) },
    ],
    surchargePct: B(22), networkLevy: B(25), businessSurchargePct: B(26),
  };
  const water = {
    tier1Limit: 200, tier1Rate: B(28), tier2Rate: B(29), surchargePct: 0.02,
    sanitationRate: B(31), sanitationSurchargePct: 0.02, waterLevyBase: 322.97,
  };
  return { tariff1, tariff2, water };
}

function seedTariffsAndPeriod(monthData) {
  const { period, tariff_raw, label } = monthData;
  const params = buildTariffParams(tariff_raw);

  let bp = get('SELECT * FROM billing_periods WHERE label = ?', [label]);
  if (!bp) {
    run('INSERT INTO billing_periods (label, start_date, end_date, invoice_date, due_date) VALUES (?,?,?,?,?)',
      [label, period.start, period.end, period.end, period.end]);
    bp = get('SELECT * FROM billing_periods WHERE label = ?', [label]);
  }

  const tariffDefs = [
    ['electricity', 1, 'Electrical (flat + demand)', params.tariff1],
    ['electricity', 2, 'Electrical Step Tariff (Business Conventional)', params.tariff2],
    ['water', null, 'Water / Sanitation', params.water],
  ];
  const tariffIds = {};
  for (const [utility, code, name, p] of tariffDefs) {
    let t = get('SELECT * FROM tariffs WHERE utility_type=? AND (code IS ? )', [utility, code]);
    if (!t) {
      run('INSERT INTO tariffs (utility_type, code, name) VALUES (?,?,?)', [utility, code, name]);
      t = get('SELECT * FROM tariffs WHERE utility_type=? AND (code IS ?)', [utility, code]);
    }
    // Close any open version, open a new one dated to this period (values happen to be identical
    // March->April in the source data, but this proves the versioning mechanism works).
    const openVersion = get('SELECT * FROM tariff_versions WHERE tariff_id=? AND effective_to IS NULL', [t.id]);
    const json = JSON.stringify(p);
    if (!openVersion || openVersion.params_json !== json) {
      if (openVersion) run('UPDATE tariff_versions SET effective_to=? WHERE id=?', [period.start, openVersion.id]);
      run('INSERT INTO tariff_versions (tariff_id, effective_from, effective_to, params_json, vat_rate) VALUES (?,?,?,?,?)',
        [t.id, period.start, null, json, 0.15]);
    }
    tariffIds[utility + (code || '')] = t.id;
  }
  return { billingPeriod: bp, params };
}

// The Electrical Billing and Water Billing sheets spell a handful of tenant names slightly
// differently (typos / inconsistent abbreviations). Without this alias map the importer would
// create two separate tenant records for the same real tenant. This is a documented Phase-1
// data-quality finding, not something invented here.
const TENANT_NAME_ALIASES = {
  'AGRANA Fruit Office and Warehouse - Industrial Park': 'AGRANA Fruit Warehouse/Office - Industrial Park',
  'Shop 3 Unit 9 SANSKAR Teading': 'Shop 3 Unit 9 SANSKAR Trading',
  'Unit 10 Berzack Brothers (PTY)LTD T/A Bloch & Levitan': 'Unit 10 Berzack Brothers (PYY) Ltd',
  'Unit 3 Bitzer Kuhlmaschinenbau SA (PTY)LTD': 'Unit 3 Bitzer Kuhlmaschinenba U SA (PTY)LTD',
};
function canonicalTenantName(name) { return TENANT_NAME_ALIASES[name] || name; }

// Client-requested display renames for the Industrial Park section (2026-08-24), giving each
// tenant its correct registered company name plus a proper unit number instead of the informal
// name that came off the source workbook tabs. This is intentionally a SEPARATE map from
// TENANT_NAME_ALIASES above: TENANT_NAME_ALIASES is a create/lookup key used *before* a tenant
// row exists (so two entries that alias to the same value get merged into one row), whereas two
// of these renames deliberately point at the SAME new company name for two different, separately
// metered units (AGRANA Fruit's Unit 2B and Unit 2C) - folding those into TENANT_NAME_ALIASES
// would collapse them into a single tenant record and silently merge their meters/bills on the
// next fresh reseed. So this map is applied as a post-creation UPDATE instead, keyed by each
// tenant's own original workbook name, after every tenant row for the month already exists.
const TENANT_DISPLAY_OVERRIDES = {
  'Kimmo (PTY) LTD - Industrial Park': { name: 'Kimmo (Pty) Ltd', unit: 'Unit 1' },
  // Corrected 2026-09-30 (client screenshot, Twinpouch/Agrana solar-rebate question): these two
  // unit numbers were swapped relative to the client's own workbook meter labels ever since the
  // original 2026-08-24 rename. Serial 35775957 (the meter with its own dedicated PV production/
  // export sub-meters) is labelled "DB-B1 Unit 2C Import" on the client's own Electrical Billing
  // sheet, and serial 35775955 (the shared mains/office meter, no direct solar connection) is
  // labelled "DB-BB Unit 2B" there - the reverse of what was assigned here. See
  // fixAgranaUnitLabels() below for the one-time correction applied to already-seeded history.
  'AGRANA Fruit - Industrial Park': { name: 'Agrana Fruit South Africa (Pty) Ltd', unit: 'Unit 2C' },
  'AGRANA Fruit Warehouse/Office - Industrial Park': { name: 'Agrana Fruit South Africa (Pty) Ltd', unit: 'Unit 2B' },
  'Lesco - Industrial Park': { name: 'Lesco Manufacturing (Pty) Ltd', unit: 'Unit 2A' },
  'Unit 3 HUDACO Trading - Industrial Park': { name: 'Hudaco Trading (Pty) Ltd', unit: 'Unit 3' },
  'Unit 4A JC Bakery (PTY) LTD - Industrial Park': { name: 'JC Bakeries (Pty) Ltd', unit: 'Unit 4A' },
  'Unit 4B JC Bakery (PTY) LTD - Industrial Park': { name: 'JC Bakeries (Pty) Ltd', unit: 'Unit 4B' },
  'Unit 5A Skillcraft Agencies - Industrial Park': { name: 'Skillcraft Agencies (Pty) Ltd', unit: 'Unit 5A' },
  'Unit 5B Skillcraft Agencies - Industrial Park': { name: 'Skillcraft Agencies (Pty) Ltd', unit: 'Unit 5B' },
  'Unit 6A&B TERAOKA SA- Industrial Park': { name: 'Teraoka Sa (Pty) Ltd', unit: 'Unit 6A&B' },
  'Unit 6C TERAOKA SA- Industrial Park': { name: 'Teraoka Sa (Pty) Ltd', unit: 'Unit 6C' },
  'Unit 4 ATC SA Wireless Infrastructure (PTY) LTD': { name: 'ATC SA Wireless Infrastructure (Pty) Ltd', unit: 'Unit 6' },

  // Mini Park + Rittle section renames (2026-08-24), same client request extended to the rest of
  // City Deep. Two notes from the client's own mapping table that affect how this is applied:
  //  - There are two distinct DB tenants that both source-workbook-named themselves
  //    "Shop 3 Unit 9 SANSKAR Trading" in the client's table (a copy/paste artefact in their
  //    sheet) - disambiguated here using each DB tenant's OWN embedded unit number: the tenant
  //    whose real name says "Unit 3" is Unit 3, the one whose real name says "Unit 9" is Unit 9.
  //    Both correct to "Sanskar Trading CC".
  //  - Two Mini Park units (4 and 5, Americandy and this section's separate Agrana entity - not
  //    to be confused with the two Industrial Park Agrana units above) are noted as being taken
  //    over by a new tenant "Twinpouch": Unit 5 (Agrana) from 1 Aug 2026, Unit 4 (Americandy) only
  //    from 1 Sep 2026 (Americandy stayed through all of August, vacating right at month-end - see
  //    TENANT_HANDOVERS' own fromLabel comment). Since tenant name isn't period-specific in this
  //    schema, renaming Americandy/Agrana here would incorrectly relabel their pre-handover history
  //    too - so this only corrects their legal names for the tenancy as it stood, and Twinpouch
  //    itself is deliberately NOT added here (no workbook data exists for them yet - add it as a
  //    new tenant via getOrCreateTenant when the first Twinpouch month is imported).
  //    Same reasoning applies to the Sanskar Unit 9 -> Uber Nutrition handover noted for 1 Sep 26.
  'Unit 1 Network Dynamics (PTY)LTD': { name: 'Network Dynamics (Pty) Ltd', unit: 'Unit 1' },
  'Shop 10 Unit 2 Express Chef Sauces': { name: 'Express Chef Sauces (Pty) Ltd', unit: 'Unit 2 (Shop 10)' },
  'Unit 3 SANSKAR Trading': { name: 'Sanskar Trading CC', unit: 'Unit 3' },
  'Unit 4 Americandy Manufacturers (PTY)LTD': { name: 'Americandy Manufacturers (Pty) Ltd', unit: 'Unit 4' },
  'Unit 5 AGRANA': { name: 'Agrana Fruit South Africa (Pty) Ltd', unit: 'Unit 5' },
  // The two synthetic post-handover tenant identities TENANT_HANDOVERS redirects Unit 4/5 to from
  // 2026-08 onward (see that const's own header comment) - display-overridden the same way as
  // every other raw-workbook-name entry in this map, just keyed by a name that never came off a
  // real workbook tab.
  '__HANDOVER_TWINPOUCH_UNIT4__': { name: 'Twinpouch (Pty) Ltd', unit: 'Unit 4' },
  '__HANDOVER_TWINPOUCH_UNIT5__': { name: 'Twinpouch (Pty) Ltd', unit: 'Unit 5' },
  // Sanskar Trading CC's Unit 9 tenancy (see 'Shop 3 Unit 9 SANSKAR Trading' below, which keeps its
  // own pre-handover history under that name untouched) was taken over by Uber Nutrition from
  // 2026-09 - same synthetic-identity pattern as the two Twinpouch entries above, just its own
  // third unit under a company that already has Units 6 and 7 (see TENANT_HANDOVERS).
  '__HANDOVER_UBER_UNIT9__': { name: 'Uber Nutrition (Pty) Ltd', unit: 'Unit 9' },
  'Shop 6 Unit 6 URBER Nutrition (PTY) LTD': { name: 'Uber Nutrition (Pty) Ltd', unit: 'Unit 6' },
  'Shop 5 Unit 7 URBER Nutrition (PTY) LTD': { name: 'Uber Nutrition (Pty) Ltd', unit: 'Unit 7' },
  'Shop 4 Unit 8 Citrashine': { name: 'Citrashine (Pty) Ltd', unit: 'Unit 8 (Shop 4)' },
  'Shop 3 Unit 9 SANSKAR Trading': { name: 'Sanskar Trading CC', unit: 'Unit 9' },
  'Unit 10 Berzack Brothers (PYY) Ltd': { name: 'Berzack Brothers (Pty) Ltd', unit: 'Unit 10' },
  'Unit 11 Surplus Grain Traders CC': { name: 'Surplus Grain Traders CC', unit: 'Unit 11' },
  'Shop 2 Growers Connect - Mini Park': { name: 'Growers Connect (Pty) Ltd', unit: 'Shop 2' },
  // Skillcraft Agencies took over Shop 2 from Growers Connect on 3 Nov 2026 - see TENANT_HANDOVERS.
  '__HANDOVER_SKILLCRAFT_SHOP2__': { name: 'Skillcraft Agencies (Pty) Ltd', unit: 'Shop 2' },
};
function applyTenantDisplayOverrides() {
  for (const [oldName, { name, unit }] of Object.entries(TENANT_DISPLAY_OVERRIDES)) {
    run('UPDATE tenants SET name=?, unit=? WHERE name=?', [name, unit, oldName]);
  }
}

// One-time correction for the Agrana Unit 2B/2C swap (see TENANT_DISPLAY_OVERRIDES' own comment
// above) on an ALREADY-SEEDED db, where the wrong unit labels may already be baked into existing
// tenant rows from every prior boot. Must run BEFORE seedMonth()'s own getOrCreateTenant lookups
// this run, since those resolve existing rows via the (now-corrected) TENANT_DISPLAY_OVERRIDES
// unit values - if the stored row still had the old unit, that lookup would fail to find it and
// silently create a duplicate tenant instead. Keyed by which physical meter each existing tenant
// row is currently billing (via meter_assignments), not by the tenant's current unit value, so
// this is safe to run on every boot forever: once the label is already correct it's a no-op,
// and it never depends on guessing today's (possibly already-corrected) starting state.
function fixAgranaUnitLabels() {
  const bySerial = (serial) => get(`
    SELECT t.id FROM tenants t
    JOIN meter_assignments ma ON ma.tenant_id = t.id
    JOIN meters m ON m.id = ma.meter_id
    WHERE m.serial = ? AND t.name = 'Agrana Fruit South Africa (Pty) Ltd'
    ORDER BY ma.id DESC LIMIT 1
  `, [serial]);
  const solarConnected = bySerial('35775957'); // "DB-B1 Unit 2C Import" on the client's own sheet
  const sharedMains = bySerial('35775955');    // "DB-BB Unit 2B" on the client's own sheet
  if (solarConnected) run('UPDATE tenants SET unit=? WHERE id=?', ['Unit 2C', solarConnected.id]);
  if (sharedMains) run('UPDATE tenants SET unit=? WHERE id=?', ['Unit 2B', sharedMains.id]);
}

// Mid-history tenant handovers: same physical unit/meters, occupant changed on a specific date -
// from the client's "Tenant Occupancy Changes" mapping table (2026-08-24), applied 2026-08-31 once
// the first period on/after each handover's effective month was actually imported (no point
// redirecting bills to a tenant with zero workbook data behind it). Tenant identity in this schema
// is one continuous DB row matched by raw workbook name (getOrCreateTenant), so a mid-year occupant
// change can't be expressed as a TENANT_DISPLAY_OVERRIDES rename alone without incorrectly
// relabeling the outgoing tenant's own pre-handover history too. Instead, seedMonth() below checks
// this list before resolving a block's tenant: once the billing period's own label reaches
// `fromLabel`, that workbook row's bills/meter-assignments/readings get attached to a brand-new
// synthetic tenant identity (`newRawName`, display-renamed via TENANT_DISPLAY_OVERRIDES above)
// instead of the outgoing tenant - every period before `fromLabel` is completely unaffected, still
// resolving to the original tenant exactly as before. meter_assignments' own effective_from/
// effective_to versioning (see upsertAssignment) then naturally closes out the old tenant's
// assignment on each shared meter as of the handover period's start and opens a new one for the
// incoming tenant - the same mechanism that already handles a tariff or allocation change mid-year,
// just triggered by a tenant_id change instead this time.
//
// Unit 4's fromLabel corrected 2026-09-30 (client: "Americandy only vacated end of August" - the
// original '2026-08' guess assumed the handover took effect from the 1st of that month, which is
// wrong). The August 2026 workbook itself backs this up: both its Electrical Billing and Water
// Billing sheets still header Unit 4's section "Americandy Manufacturers (Pty)Ltd" for the whole
// of August (just a near-zero, "DB Switched Off"-flagged reading, consistent with vacating right
// at month-end) - Unit 5's workbook section, by contrast, is already headed "Twinpouch" for the
// whole of August, so that handover's '2026-08' fromLabel is correct as-is and left unchanged.
//
// All 3 handovers now added (Unit 9 wired in 2026-09-30 once the first September 2026 workbook
// arrived - see below). Note the September workbook's own tab headers changed the raw text a
// SECOND time on top of the original handover (e.g. Unit 5's section now literally says "Unit 5
// Twinpouch", not "Unit 5 AGRANA" anymore, and Unit 9's now says "Shop 3 Unit 9 Uber Nutrition
// (PTY) LTD", not "Shop 3 Unit 9 SANSKAR Trading") - so each handover needs its OWN entry keyed to
// whichever raw text that month's workbook actually uses; the original Aug-era rawName entries are
// left in place (harmless - they just never match again) rather than rewritten, so this list stays
// an honest record of exactly what each month's workbook called each unit.
const TENANT_HANDOVERS = [
  { rawName: 'Unit 4 Americandy Manufacturers (PTY)LTD', fromLabel: '2026-09', newRawName: '__HANDOVER_TWINPOUCH_UNIT4__' },
  { rawName: 'Unit 4 Twinpouch', fromLabel: '2026-09', newRawName: '__HANDOVER_TWINPOUCH_UNIT4__' },
  { rawName: 'Unit 5 AGRANA', fromLabel: '2026-08', newRawName: '__HANDOVER_TWINPOUCH_UNIT5__' },
  { rawName: 'Unit 5 Twinpouch', fromLabel: '2026-09', newRawName: '__HANDOVER_TWINPOUCH_UNIT5__' },
  { rawName: 'Shop 3 Unit 9 Uber Nutrition (PTY) LTD', fromLabel: '2026-09', newRawName: '__HANDOVER_UBER_UNIT9__' },
  // Shop 2 (Mini Park): Growers Connect -> Skillcraft Agencies, took over 3 Nov 2026 (client-confirmed 2026-12-15).
  // The Dec workbook already headers the block Skillcraft; Growers has no bill for the 2026-12 period.
  { rawName: 'Shop 2 Skillcraft Agencies - Mini Park', fromLabel: '2026-12', newRawName: '__HANDOVER_SKILLCRAFT_SHOP2__' },
];
function resolveTenantWorkbookName(rawName, periodLabel) {
  const handover = TENANT_HANDOVERS.find((h) => h.rawName === rawName && periodLabel >= h.fromLabel);
  return handover ? handover.newRawName : rawName;
}

// ---------- Tenants / Meters / Assignments ----------
function getOrCreateTenant(name, siteName) {
  name = canonicalTenantName(name);
  let site = get('SELECT * FROM sites WHERE name=?', [siteName]);
  if (!site) { run('INSERT INTO sites (name) VALUES (?)', [siteName]); site = get('SELECT * FROM sites WHERE name=?', [siteName]); }
  let tenant = get('SELECT * FROM tenants WHERE name=?', [name]);
  if (!tenant) {
    // Not found under the raw workbook name - either genuinely new, or a PRIOR run's own
    // applyTenantDisplayOverrides() (see below) already renamed this tenant's row from the raw name
    // to its display (name, unit) identity, so the raw-name lookup above no longer finds it (that
    // rename only happens once, at the very end of a full seed run - within THIS run every month
    // still resolves by raw name, same as always, until this function's caller finishes and
    // applyTenantDisplayOverrides() runs). Falling back to a (display name, unit) lookup before
    // inserting a new row is what makes re-seeding an already-seeded db idempotent - found the hard
    // way 2026-09-01: a one-tenant correction re-seed silently tripled up every one of the 18
    // renamed City Deep tenants without this fallback. Each raw key's own (display name, unit) pair
    // is unique by construction (two raw keys only ever share a display name when they're
    // deliberately different units on the same company - see TENANT_DISPLAY_OVERRIDES' own header
    // comment), so it's a safe lookup key.
    const override = TENANT_DISPLAY_OVERRIDES[name];
    if (override) tenant = get('SELECT * FROM tenants WHERE name=? AND unit=?', [override.name, override.unit]);
  }
  if (!tenant) {
    run('INSERT INTO tenants (site_id, name, unit, status) VALUES (?,?,?,?)', [site.id, name, null, 'active']);
    tenant = get('SELECT * FROM tenants WHERE name=?', [name]);
  }
  return tenant;
}

// unitScale is the meter's billing multiplier (CT ratio) - some electricity meters read a
// fraction of true consumption off the dial and need multiplying to get real kWh (confirmed
// against the 'Elect Readings' sheet's own 'Billing Mult' column: 14 meters in April 2026 alone
// have a multiplier other than 1, up to x260). The Electrical Billing sheet's own start/end/
// consumption columns already have this baked in for historical months (seed.js passes Excel's
// own consumption_kwh straight through, never recomputes end-start itself), so this only matters
// for the *new* manual reading-capture flow (billing.js), which does compute end-start itself and
// needs to know the multiplier to get real kWh from what a user types in off the meter dial.
function getOrCreateMeter(serial, utilityType, role, location, unitScale) {
  let m = get('SELECT * FROM meters WHERE serial=?', [serial]);
  if (!m) {
    run('INSERT INTO meters (serial, utility_type, role, location, unit_scale) VALUES (?,?,?,?,?)',
      [serial, utilityType, role, location, unitScale || 1]);
    m = get('SELECT * FROM meters WHERE serial=?', [serial]);
  } else if (unitScale && Math.abs((m.unit_scale ?? 1) - unitScale) > 1e-9) {
    run('UPDATE meters SET unit_scale=? WHERE id=?', [unitScale, m.id]);
    m = get('SELECT * FROM meters WHERE serial=?', [serial]);
  }
  return m;
}

// Fixed 2026-09-30: this used to look up "whichever row currently has effective_to IS NULL, most
// recently inserted" and treat THAT as "the segment covering periodStart" - correct only the very
// first time a meter's full history is built chronologically month-by-month into an empty table.
// server.js re-runs this ENTIRE historical seed (all 15+ months) on every boot against the SAME
// persistent db (see "City Deep seed gated-behind-empty-db bug" fix), so a re-seed always
// reprocesses month 1 again while the "open" row is actually whatever the LAST prior run left open
// (e.g. September's segment) - completely unrelated to month 1's own periodStart. That mismatch
// either produced a duplicate row every single re-seed (silently doubling meter_assignments on
// every redeploy) or, worse, closed a much-later segment using an early month's own periodStart as
// its effective_to (effective_to < effective_from), corrupting the history outright. Root-caused via
// a rebuild-twice-and-diff test: bill totals for the 4 solar-rebate tenants (Lesco/Hudaco/Agrana/
// Teraoka, whose rebate depends on solar.js's billedEnergy() reading meter_assignments) drifted
// between the 1st and 2nd seed of an identical dataset, then stayed stable from the 2nd run onward.
// Fixed by keying lookups on (meter_id, effective_from) - the actual natural identity of one
// historical episode - instead of "the currently open row", so reprocessing an already-recorded
// month is a true no-op regardless of what a LATER month's run already did to the meter's history.
function upsertAssignment({ meterId, tenantId, tariffCode, serviceFlag, sign, allocationPct, kvarhAllocationPct, kvaAllocationPct, capacityChargeOverride, networkLevyOverride, carriesLevy, isCommonArea, energyOnly, periodStart }) {
  const near = (a, b) => Math.abs((a == null ? 0 : a) - (b == null ? 0 : b)) < 1e-6;
  const matches = (row) => !!row && row.tenant_id === tenantId && row.tariff_code === tariffCode &&
    row.service_charge_flag === (serviceFlag ? 1 : 0) && row.sign === sign &&
    near(row.allocation_pct, allocationPct) && near(row.allocation_pct_kvarh, kvarhAllocationPct) &&
    near(row.allocation_pct_kva, kvaAllocationPct) && near(row.capacity_charge_override, capacityChargeOverride) &&
    near(row.network_levy_override, networkLevyOverride) &&
    row.carries_network_levy === (carriesLevy ? 1 : 0) && row.energy_only === (energyOnly ? 1 : 0);

  // This exact historical episode (same meter, same start date) may already exist from an earlier
  // boot's seed run - if its parameters already match, this call is a pure no-op (the common case on
  // every re-seed after the first). If a segment already starts here but with different parameters
  // (e.g. a corrected workbook re-import), update that same row in place instead of inserting a
  // second row for the same start date.
  const existingAtStart = get('SELECT * FROM meter_assignments WHERE meter_id=? AND effective_from=?', [meterId, periodStart]);
  if (matches(existingAtStart)) return existingAtStart;
  if (existingAtStart) {
    run(`UPDATE meter_assignments SET tenant_id=?, tariff_code=?, service_charge_flag=?, sign=?,
        allocation_pct=?, allocation_pct_kvarh=?, allocation_pct_kva=?, capacity_charge_override=?,
        network_levy_override=?, carries_network_levy=?, is_common_area=?, energy_only=? WHERE id=?`,
      [tenantId, tariffCode, serviceFlag ? 1 : 0, sign, allocationPct, kvarhAllocationPct ?? null, kvaAllocationPct ?? null,
       capacityChargeOverride ?? null, networkLevyOverride ?? null, carriesLevy ? 1 : 0, isCommonArea ? 1 : 0, energyOnly ? 1 : 0, existingAtStart.id]);
    return get('SELECT * FROM meter_assignments WHERE id=?', [existingAtStart.id]);
  }

  // No segment starts exactly at this date yet - find whichever segment currently covers it (by
  // date range, not by "most recently inserted") and close it as of this new period, same as
  // before, then insert the new segment. Only ever touches a segment that this periodStart actually
  // falls inside, so reprocessing an early month can never reach into and corrupt a later month's
  // already-established segment.
  const covering = get(
    'SELECT * FROM meter_assignments WHERE meter_id=? AND effective_from<? AND (effective_to IS NULL OR effective_to>?) ORDER BY effective_from DESC LIMIT 1',
    [meterId, periodStart, periodStart]
  );
  if (covering) run('UPDATE meter_assignments SET effective_to=? WHERE id=?', [periodStart, covering.id]);
  run(`INSERT INTO meter_assignments
      (meter_id, tenant_id, tariff_code, service_charge_flag, sign, allocation_pct, allocation_pct_kvarh, allocation_pct_kva, capacity_charge_override, network_levy_override, carries_network_levy, is_common_area, energy_only, effective_from)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [meterId, tenantId, tariffCode, serviceFlag ? 1 : 0, sign, allocationPct, kvarhAllocationPct ?? null, kvaAllocationPct ?? null,
     capacityChargeOverride ?? null, networkLevyOverride ?? null, carriesLevy ? 1 : 0, isCommonArea ? 1 : 0, energyOnly ? 1 : 0, periodStart]);
  return get('SELECT * FROM meter_assignments WHERE meter_id=? AND effective_from=?', [meterId, periodStart]);
}

// Detects rows where the source workbook hand-overrode the fixed-charge/surcharge formulas to 0
// (K/service flag says charges should apply, but the cached formula results are all zero anyway).
function detectEnergyOnly(row) {
  return !!row.service_flag && row.service_charge === 0 && row.capacity_charge === 0 &&
    row.network_surcharge === 0 && row.business_surcharge === 0;
}

// Detects a fixed capacity charge that doesn't match the standard tariff rate - confirmed as a
// genuine per-tenant negotiated rate (Unit 4 ATC SA Wireless Infrastructure: flat R661.90/month
// in all 12 imported months regardless of the standard rate changing), not a data error.
function detectCapacityChargeOverride(row, tariff2) {
  if (row.tariff_code !== 2 || !row.service_flag || tariff2.capacityCharge == null) return null;
  const standard = tariff2.capacityCharge * (row.sign || 1);
  const actual = row.capacity_charge || 0;
  if (Math.abs(actual - standard) < 0.5) return null;
  return row.sign ? actual / row.sign : actual;
}

// Detects a fixed Network Levy that doesn't match the standard tariff-wide rate (tariff2.networkLevy,
// read from the Tariff sheet's B25 cell - see buildTariffParams). Every month through Aug 2026 this
// was a single flat figure applied uniformly to every tenant that carries the levy, so the raw row's
// own network_levy value always equalled the tariff-wide one. Sep 2026 broke that assumption: the
// workbook carries the levy at two different rates that month (R2,332.96 for most tenants, R853.72
// for a subset - Network Dynamics, Twinpouch Unit 4/5, ATC, Sanskar Unit 3, Express Chef, one of
// Kimmo's meters), confirmed against the client's own screenshot 2026-09-30 (Twinpouch Unit 5's own
// bill should read R853.75, not the tariff-wide R2,332.96 the app was applying to every meter).
// Mirrors detectCapacityChargeOverride's pattern: per-meter override stored on the assignment,
// falling back to the standard tariff-wide rate whenever the raw figure agrees with it (i.e. every
// month before Sep 2026 produces no overrides at all, so nothing changes for prior periods).
function detectNetworkLevyOverride(row, tariff2) {
  if (!row.network_levy || tariff2.networkLevy == null) return null;
  if (Math.abs(row.network_levy - tariff2.networkLevy) < 0.5) return null;
  return row.network_levy;
}

function allocationFromRow(rawConsumption, billable, commonAreaPct) {
  if (rawConsumption && Math.abs(rawConsumption) > 1e-9) return billable / rawConsumption;
  if (commonAreaPct != null) return commonAreaPct;
  return 1;
}

function siteForTenantName(name) {
  if (/Mini Park|Shop \d/i.test(name)) return 'Mini Park';
  if (/Industrial Park/i.test(name)) return 'Industrial Park';
  if (/^Unit/i.test(name)) return 'Mini Park';
  return 'City Deep';
}

// ---------- Bill generation ----------
function generateBill(tenant, billingPeriod, elecMeterRows, waterMeterRows, tariffParams, precinctYEnabled, unitScaleBySerial) {
  const lineItems = [];
  let elecKwhTotal = 0, waterM3Total = 0;

  for (const row of elecMeterRows) {
    const unitScale = (unitScaleBySerial && unitScaleBySerial[row.serial]) || 1;
    const meter = getOrCreateMeter(row.serial, 'electricity', row.common_area_pct != null ? 'common_area' : 'tenant', row.location, unitScale);
    // meter_readings.start_reading/end_reading are NOT NULL columns, so a genuinely unusable
    // reading (source workbook cell wasn't a clean number - see august2026.json's own patch note:
    // one meter's Aug 2026 Start/End cells came through as literal text like
    // '(460128.576/769.44)' instead of a reading, a source data-quality issue sanitized to null at
    // extraction time rather than guessed at) simply skips this INSERT instead of storing a false
    // 0. The elecMeters/waterMeters queries (server.js) LEFT JOIN meter_readings, so a meter with
    // no row for this period naturally comes back with start_reading/end_reading = NULL anyway -
    // pdf.js's drawMeterReadingsTable and views.js's lineTable both already render that as '-'
    // rather than a bogus start-minus-end subtraction. The bill's own Consumption total is
    // unaffected either way since it comes from row.consumption_kwh directly, never from end-start.
    if (row.start != null && row.end != null) {
      run(`INSERT OR REPLACE INTO meter_readings
          (meter_id, billing_period_id, start_reading, end_reading, start_reading_kvarh, end_reading_kvarh, kva_reading, source)
          VALUES (?,?,?,?,?,?,?,?)`,
        [meter.id, billingPeriod.id, row.start, row.end, null, null, row.kva || 0, 'excel_import']);
    }

    const allocationPct = allocationFromRow(row.consumption_kwh, row.billable_consumption, row.common_area_pct);
    const kvarhAlloc = allocationFromRow(row.kvarh, row.billable_kvarh, row.common_area_pct);
    const kvaAlloc = allocationFromRow(row.kva, row.billable_kva, row.common_area_pct);

    // Replacement meters fitted mid-period (Mini Park, Nov 2026, serials 'CLD...'): energy + surcharges only,
    // fixed/demand/kVArh/levy stay on the old meter's line - see calc.js's newMeter note.
    const isNewMeter = /^CLD\d/.test(String(row.serial));
    const energyOnly = isNewMeter ? false : detectEnergyOnly(row);
    const capacityChargeOverride = isNewMeter ? null : detectCapacityChargeOverride(row, tariffParams.tariff2);
    const networkLevyOverride = isNewMeter ? null : detectNetworkLevyOverride(row, tariffParams.tariff2);
    const assignment = upsertAssignment({
      meterId: meter.id, tenantId: tenant.id, tariffCode: row.tariff_code, serviceFlag: isNewMeter ? 0 : row.service_flag,
      sign: row.sign, allocationPct, kvarhAllocationPct: kvarhAlloc, kvaAllocationPct: kvaAlloc, capacityChargeOverride,
      networkLevyOverride, carriesLevy: !!row.network_levy, isCommonArea: row.common_area_pct != null,
      energyOnly, periodStart: billingPeriod.start_date,
    });

    const result = calc.calcElectricityMeterLine({
      rawConsumptionKwh: row.consumption_kwh, rawKvarh: row.kvarh, rawKva: row.kva,
      allocationPct, kvarhAllocationPct: kvarhAlloc, kvaAllocationPct: kvaAlloc,
      tariffCode: row.tariff_code, serviceChargeFlag: isNewMeter ? false : !!row.service_flag, sign: row.sign,
      carriesNetworkLevy: isNewMeter ? false : !!row.network_levy, isCommonArea: row.common_area_pct != null, energyOnly, capacityChargeOverride,
      networkLevyOverride,
      tariff1: tariffParams.tariff1, tariff2: tariffParams.tariff2, yChargeEnabled: precinctYEnabled, newMeter: isNewMeter,
    });
    for (const li of result.lineItems) lineItems.push({ ...li, meter_id: meter.id, utility_type: 'electricity' });
    elecKwhTotal += (row.consumption_kwh || 0) * row.sign * allocationPct;
  }

  for (const row of waterMeterRows) {
    const meter = getOrCreateMeter(row.serial, 'water', row.common_area_pct != null ? 'common_area' : 'tenant', null);
    // Same skip-rather-than-fake-a-0 convention as the electricity meter insert above (meter_
    // readings.start_reading/end_reading are NOT NULL columns) - a non-numeric source cell reads
    // as "no reading available" via the LEFT JOIN in server.js's waterMeters query, not a false 0.
    if (row.start != null && row.end != null) {
      run(`INSERT OR REPLACE INTO meter_readings
          (meter_id, billing_period_id, start_reading, end_reading, source)
          VALUES (?,?,?,?,?)`,
        [meter.id, billingPeriod.id, row.start, row.end, 'excel_import']);
    }

    const allocationPct = allocationFromRow(row.consumption_m3, row.billable_consumption, row.common_area_pct);
    upsertAssignment({
      meterId: meter.id, tenantId: tenant.id, tariffCode: null, serviceFlag: true, sign: 1,
      allocationPct, carriesLevy: !!row.water_levy, isCommonArea: row.common_area_pct != null,
      periodStart: billingPeriod.start_date,
    });

    const result = calc.calcWaterMeterLine({
      rawConsumptionM3: row.consumption_m3, allocationPct, waterTariff: tariffParams.water,
      isCommonArea: row.common_area_pct != null,
    });
    for (const li of result.lineItems) lineItems.push({ ...li, meter_id: meter.id, utility_type: 'water' });
    if (row.water_levy) {
      lineItems.push({ category: 'water_levy', description: 'Water levy (common area)', quantity: null, rate: null, amount: calc.round2(row.water_levy), meter_id: meter.id, utility_type: 'water' });
    }
    waterM3Total += (row.consumption_m3 || 0) * allocationPct;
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
    [tenant.id, billingPeriod.id, 'finalised', subtotal, vatRate, vatAmount, total, calc.round2(elecKwhTotal), calc.round2(waterM3Total),
     `CD-${billingPeriod.label}-${tenant.id}`]);
  const bill = get('SELECT * FROM bills WHERE tenant_id=? AND billing_period_id=?', [tenant.id, billingPeriod.id]);
  for (const li of lineItems) {
    run('INSERT INTO bill_line_items (bill_id, meter_id, utility_type, category, description, quantity, rate, amount) VALUES (?,?,?,?,?,?,?,?)',
      [bill.id, li.meter_id, li.utility_type, li.category, li.description, li.quantity, li.rate, li.amount]);
  }
  return { bill, subtotal, elecKwhTotal, waterM3Total };
}

// These 4 mini-substation "bulk export" meters aren't billed to any single tenant, so they never
// go through generateBill()/calc.js and never get a meters/meter_readings row from the main import
// loop. The new "Solar Billing Slips" report (solar.js) needs their raw readings directly (they
// represent how much a whole mini-sub exported back to the grid), so import them here as
// role='bulk' meters purely for that report to read - they carry no tenant assignment and never
// appear on any bill.
const SOLAR_BULK_EXPORT_METERS = [
  { serial: '35726713E', label: 'Bulk Meter Mini Sub D (feeds JC Bakery)' },
  { serial: '35775954E', label: 'Mini Sub B Bulk Meter (feeds Lesco/Agrana)' },
  { serial: '35776118E', label: 'Bulk Mini Sub E (feeds SkillCraft)' },
  { serial: '36533986E', label: 'Bulk Meter Mini Sub F (feeds Teraoka SA)' },
];
function seedSolarBulkMeters(monthData, billingPeriod) {
  for (const cfg of SOLAR_BULK_EXPORT_METERS) {
    const row = (monthData.elect_readings || []).find((r) => r.serial === cfg.serial);
    if (!row) continue; // not present in this month's workbook - skip, don't break the rest of the import
    const meter = getOrCreateMeter(cfg.serial, 'electricity', 'bulk', row.location || cfg.label, row.billing_mult || 1);
    run(`INSERT OR REPLACE INTO meter_readings
        (meter_id, billing_period_id, start_reading, end_reading, source)
        VALUES (?,?,?,?,?)`,
      [meter.id, billingPeriod.id, row.start_kwh || 0, row.end_kwh || 0, 'excel_import']);
  }
}

function seedMonth(monthData) {
  const { billingPeriod, params } = seedTariffsAndPeriod(monthData);
  const elecTenantsByName = {};
  for (const t of monthData.electrical_billing) elecTenantsByName[canonicalTenantName(t.name)] = t;
  const waterTenantsByName = {};
  for (const t of monthData.water_billing) waterTenantsByName[canonicalTenantName(t.name)] = t;

  // Per-meter billing multiplier (CT ratio), read off the 'Elect Readings' sheet's own 'Billing
  // Mult' column for this month - see getOrCreateMeter for why this matters.
  const unitScaleBySerial = {};
  for (const r of monthData.elect_readings || []) {
    if (r.serial != null && typeof r.billing_mult === 'number') unitScaleBySerial[r.serial] = r.billing_mult;
  }

  const allNames = new Set([...Object.keys(elecTenantsByName), ...Object.keys(waterTenantsByName)]);
  let count = 0;
  for (const name of allNames) {
    // Redirects to a brand-new tenant identity once this period reaches a handover's effective
    // month - see TENANT_HANDOVERS' own header comment. siteForTenantName still runs on the
    // original raw `name` (not the synthetic handover name), since that's what its own regex
    // matching depends on.
    const tenant = getOrCreateTenant(resolveTenantWorkbookName(name, billingPeriod.label), siteForTenantName(name));
    const elecBlock = elecTenantsByName[name];
    const waterBlock = waterTenantsByName[name];
    // The kVArh demand charge (column Y) only has a working formula in the "Mini Park" precinct's
    // section of the Electrical Billing sheet, not "Industrial Park" (confirmed Phase 1 finding).
    // This used to be detected by a hardcoded row-number cutoff tuned to March/April's specific
    // row layout, which silently breaks on any month where tenants were added/removed (the
    // precinct boundary moves row-for-row with the roster). Site name is the actual business
    // rule and is stable across every month.
    const precinctYEnabled = siteForTenantName(name) === 'Mini Park';
    const { bill, subtotal } = generateBill(
      tenant, billingPeriod,
      elecBlock ? elecBlock.meters : [],
      waterBlock ? waterBlock.meters : [],
      params, precinctYEnabled, unitScaleBySerial
    );
    // One-off client correction (2026-09-22): for the 2026-08 billing month ONLY, Americandy (Unit
    // 4) and Twinpouch (Unit 5) had their meters read on genuinely different dates than the rest of
    // the property - Americandy's reading ran through month-end since they only vacated then (see
    // TENANT_HANDOVERS' own Unit 4 fromLabel note above), Twinpouch's only started once they moved
    // onto Unit 5 on 1 Aug. This overrides just the DISPLAYED "Reading Period" on these two tenants'
    // own Aug 2026 bill (bills.override_start_date/end_date - see db.js's migrate() and server.js's
    // /pdf/:billId route, which falls back to the shared billing_periods dates for every other
    // tenant/month). It does NOT touch the shared billing_periods row itself (2026-07-24 to
    // 2026-08-25), which stays correct for every other City Deep tenant, and does NOT change any
    // dollar amount (this property's calc.js has no day-count proration - the bill total already
    // reflects whatever the workbook's own meter readings were, unaffected either way). Matched on
    // BOTH the raw workbook/handover name AND the final display (name, unit) - city-deep/server.js
    // always re-runs this whole seed on every boot (see the "City Deep seed gated-behind-empty-db
    // bug" fix), and by the SECOND pass of any given boot applyTenantDisplayOverrides() has already
    // renamed these tenants, so getOrCreateTenant's own fallback lookup hands back the tenant with
    // its DISPLAY name already, not the raw one - matching only the raw name silently no-ops from
    // the second boot onward (bill.id changes every pass since generateBill() deletes/reinserts).
    // Deliberately scoped to this one month only, not a standing per-tenant rule - a future month
    // defaults back to the shared period like everyone else unless the client asks again.
    if (billingPeriod.label === '2026-08') {
      const isAmericandyUnit4 = tenant.name === 'Unit 4 Americandy Manufacturers (PTY)LTD' ||
        tenant.name === 'Americandy Manufacturers (Pty) Ltd';
      const isTwinpouchUnit5 = tenant.name === '__HANDOVER_TWINPOUCH_UNIT5__' ||
        (tenant.name === 'Twinpouch (Pty) Ltd' && tenant.unit === 'Unit 5');
      if (isAmericandyUnit4) {
        run('UPDATE bills SET override_start_date=?, override_end_date=? WHERE id=?', ['2026-07-24', '2026-08-31', bill.id]);
      } else if (isTwinpouchUnit5) {
        run('UPDATE bills SET override_start_date=?, override_end_date=? WHERE id=?', ['2026-08-01', '2026-08-25', bill.id]);
      }
    }
    // Dec 2026 (label '2026-12', shared period 30 Oct - 10 Dec): two tenants' own reading periods differ.
    //  - Skillcraft (Shop 2) took over on 3 Nov 2026, so its reading period is 3 Nov - 10 Dec.
    //  - Citrashine (Unit 8) was already billed separately for 30 Oct - 1 Dec 2026 (mid-period meter change on
    //    18 Nov); that issued bill is kept as-is rather than re-priced from the workbook.
    if (billingPeriod.label === '2026-12') {
      if (tenant.name === '__HANDOVER_SKILLCRAFT_SHOP2__' || (tenant.name === 'Skillcraft Agencies (Pty) Ltd' && tenant.unit === 'Shop 2')) {
        run('UPDATE bills SET override_start_date=?, override_end_date=? WHERE id=?', ['2026-11-03', '2026-12-10', bill.id]);
      } else if (tenant.name === 'Shop 4 Unit 8 Citrashine' || tenant.name === 'Citrashine (Pty) Ltd') {
        run('UPDATE bills SET override_start_date=?, override_end_date=? WHERE id=?', ['2026-10-30', '2026-12-01', bill.id]);
      }
    }
    // Excel reference totals for reconciliation
    if (elecBlock && elecBlock.totals) {
      run(`INSERT OR REPLACE INTO excel_reference (tenant_id, billing_period_id, utility_type, consumption, charge_total_excl_vat)
           VALUES (?,?,?,?,?)`,
        [tenant.id, billingPeriod.id, 'electricity',
         elecBlock.meters.reduce((s, m) => s + (m.consumption_kwh || 0) * (m.sign || 1), 0),
         elecBlock.totals.row_total]);
    }
    if (waterBlock && waterBlock.totals) {
      run(`INSERT OR REPLACE INTO excel_reference (tenant_id, billing_period_id, utility_type, consumption, charge_total_excl_vat)
           VALUES (?,?,?,?,?)`,
        [tenant.id, billingPeriod.id, 'water',
         waterBlock.meters.reduce((s, m) => s + (m.consumption_m3 || 0), 0),
         waterBlock.totals.row_total]);
    }
    count++;
  }
  seedSolarBulkMeters(monthData, billingPeriod);
  // Solar rebates are applied in a separate final pass in main(), not here - see that pass's own
  // comment for why (found 2026-09-30: applySolarRebates looks tenants up by their DISPLAY name,
  // e.g. 'Lesco Manufacturing (Pty) Ltd', but that rename only happens once, in
  // applyTenantDisplayOverrides() at the very end of a full run - so calling it here, per month,
  // silently finds zero matching tenants and skips every rebate on the very first-ever historical
  // seed of an empty db, only self-correcting from the SECOND full reseed onward).
  console.log(`Seeded ${count} tenants for period ${monthData.label} (${billingPeriod.start_date} - ${billingPeriod.end_date})`);
}

// All 17 imported months, July 2025 - December 2026. Order here doesn't matter for correctness -
// seedMonth() is re-sorted by each workbook's own period.start date below - because the file
// named "July 2025" turns out to carry an internal period of 30 May - 25 June 2025 (about a month
// behind its filename), which leaves a real, unexplained gap between it and the August 2025
// file's period (25 June - 25 July 2025 is not covered by any workbook supplied). That gap is
// reproduced here rather than guessed at - see README "Known data gaps".
const MONTH_FILES = [
  'july2025.json', 'august2025.json', 'september2025.json', 'october2025.json',
  'november2025.json', 'december2025.json', 'january2026.json', 'february2026.json',
  'march.json', 'april.json', 'may2026.json', 'june2026.json', 'july2026.json',
  'august2026.json', 'september2026.json', 'october2026.json', 'december2026.json',
];

// `dbFile` picks which property database this seeds (see properties.js) - defaults to City
// Deep's own file so `node seed.js` with no arguments still works exactly as before.
function main(dbFile = 'city-deep.db') {
  db = open(dbFile);
  migrate(db);
  const months = MONTH_FILES
    .map((f) => JSON.parse(fs.readFileSync(path.join(__dirname, 'imports', f), 'utf8')))
    .sort((a, b) => a.period.start.localeCompare(b.period.start));
  // Each seedUsers()/seedMonth() call is many small INSERT/UPDATE statements; run the whole
  // import as one transaction instead of auto-committing every statement individually - orders
  // of magnitude faster (this matters because seeding runs synchronously on server boot on hosts
  // with an ephemeral filesystem, e.g. Render's free tier, before the port opens).
  db.exec('BEGIN');
  try {
    seedUsers();
    fixAgranaUnitLabels();
    for (const monthData of months) seedMonth(monthData);
    applyTenantDisplayOverrides();
    // Solar rebates last, only after every tenant is under its final display name (see seedMonth's
    // own comment on why this can't run per-month inside the loop above) - one pass over every
    // period actually seeded this run, not just the ones in MONTH_FILES, so it stays correct even
    // if this file list and billing_periods ever diverge for some other reason.
    for (const p of all('SELECT id FROM billing_periods')) applySolarRebates(db, p.id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  console.log(`Seed complete (${months.length} months) into ${dbFile}.`);
  return db;
}

// Allow `require('./seed').run(dbFile)` from server.js for auto-seed-on-first-boot (handy on
// hosts with an ephemeral filesystem, e.g. a free-tier deploy with no persistent disk attached),
// as well as `node seed.js` for a manual/standalone run.
if (require.main === module) {
  main();
  db.close();
}
module.exports = { run: main };
