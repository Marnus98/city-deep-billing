// zelvio-global/municipal_import.js - imports HALF of the real Ekurhuleni municipal account
// statement for 55 Loper Street (account 1702343124, "METBOARD PROPERTIES") - this account bills
// BOTH 55 Loper Ave - Zelvio Global AND 55 Loper Ave - ADH Machine Tool South Africa (PTY) Ltd under
// one physical municipal account (see adh-machine-tool/municipal_import.js for the other half, and
// flat_site_tariff_shapes.js's EKURHULENI_MUNICIPAL_TOU_55_LOPER_STREET header comment for the full
// extraction/split explanation).
//
// SPLIT METHOD (confirmed with the client 2026-09-22): a flat 50/50 split of every line item's Rand
// cost - there's no meter-serial mapping, floor-area split, or any other existing convention in
// either site's own billing history to derive a more accurate split. Every reading below is the
// REAL, full-building meter reading straight off the statement (unhalved) - only the rate (and
// therefore the resulting cost) is halved, so this site's own Municipal Account page shows the true
// physical building consumption alongside its assumed half-share of the Rand bill. ADH Machine
// Tool's own municipal_import.js uses the exact same readings and rates - the two together always
// sum back to the statement's own real, unsplit figures.
//
// Source: 1 real "COPY TAX INVOICE" statement (account 1702343124, 55 LOPER STREET), invoiced
// 2026-08-29, reading period 26/07/01-26/08/01. The FULL (unsplit) set of current-period lines
// reconciles EXACTLY (to the cent) against the statement's own "TOTAL CURRENT LEVY 38841.09" -
// confirmed before the 50/50 split was applied - see the shape's own header comment.
//
// Safe to re-run on every boot: the statement is looked up by its unique label ('2026-07') and
// skipped if already present - see municipal_seed_helpers.js.
const { open, migrate } = require('../db');
const { EKURHULENI_MUNICIPAL_TOU_55_LOPER_STREET } = require('../flat_site_tariff_shapes');
const { seedMunicipalTariff, seedMunicipalStatement } = require('../municipal_seed_helpers');

const TARIFF_NAME = 'Ekurhuleni_Municipal_Account_55 Loper Street - Shared (50% - Zelvio Global)';

// Full statement figures (excl. VAT), before the 50/50 split - kept here as plain comments so the
// halving below is easy to audit against the source PDF (identical to ADH Machine Tool's own file):
//   property_rates 18232.50, fixed_charge 3345.78, peak (291.120 kWh) 3448.93,
//   standard (850.560 kWh) 2946.08, offpeak (340.380 kWh) 728.58, reactive (0 kWh) 0.00,
//   demand (10.693 kVA) 1233.97, network_access 2885.00, refuse_business 604.33,
//   refuse_litter 507.02, water (13 kL) 708.63, water_interim (16 kL) 872.16,
//   sewer (13 kL) 286.91, sewer_interim (16 kL) 353.12 -> full total 36153.01 excl VAT / 38841.09 incl.
const MONTHS = [
  { label: '2026-07', startDate: '2026-07-01', endDate: '2026-08-01', waterStartDate: '2026-07-02', waterEndDate: '2026-08-05',
    rates: {
      property_rates: 18232.50 / 2,
      fixed_charge: 3345.78 / 2,
      peak: (3448.93 / 2) / 291.120,
      standard: (2946.08 / 2) / 850.560,
      offpeak: (728.58 / 2) / 340.380,
      reactive: 0,
      demand: (1233.97 / 2) / 10.693,
      network_access: 2885.00 / 2,
      refuse_business: 604.33 / 2,
      refuse_litter: 507.02 / 2,
      water: (708.63 / 2) / 13,
      water_interim: (872.16 / 2) / 16,
      sewer: (286.91 / 2) / 13,
      sewer_interim: (353.12 / 2) / 16,
    },
    readings: {
      peak: 291.120, standard: 850.560, offpeak: 340.380, reactive: 0,
      demand: { reading: 10.693, comment: 'Demand=10.693 (full building reading - see file header note on the 50/50 split)' },
      water: 13,
      water_interim: { reading: 16, comment: 'INTERIM estimate (Meter 66659830), not an actual meter read this cycle' },
      sewer: 13,
      sewer_interim: { reading: 16, comment: 'INTERIM estimate (mirrors the water_interim meter), not an actual meter read this cycle' },
    } },
  // Aug 2026: shared account now 1712639793; 50/50 split of the Rand amounts, full readings kept.
  { label: '2026-08', startDate: '2026-08-01', endDate: '2026-09-01',
    rates: {
      property_rates: 18232.50 / 2,
      fixed_charge: 3345.78 / 2,
      peak: (3920.21 / 2) / 330.900,
      standard: (3018.41 / 2) / 871.440,
      offpeak: (960.14 / 2) / 448.560,
      reactive: (0.39 / 2) / 1.199,
      demand: (1259.24 / 2) / 10.912,
      network_access: 2885.00 / 2,
      refuse_business: 604.33 / 2,
      refuse_litter: 507.02 / 2,
      water: (1090.20 / 2) / 20,
      water_interim: 0,
      sewer: (441.40 / 2) / 20,
      sewer_interim: 0,
    },
    readings: {
      peak: 330.900, standard: 871.440, offpeak: 448.560, reactive: 1.199,
      demand: { reading: 10.912, comment: 'Demand=10.912 (full building reading - see file header note on the 50/50 split)' },
      water: { reading: 20, comment: '17 kL + 3 kL, blended' },
      water_interim: 0,
      sewer: { reading: 20, comment: '17 kL + 3 kL, blended' },
      sewer_interim: 0,
    } },
  // Sep 2026 (statement 2026/10/29, reading dates 26/09/01-26/10/01): current levy excl VAT 39499.62
  // (statement total 143161.41 also carries R103,661.78 arrears). 50/50 split, full readings kept.
  { label: '2026-09', startDate: '2026-09-01', endDate: '2026-10-01',
    rates: {
      property_rates: 26072.33 / 2,
      fixed_charge: 3345.78 / 2,
      peak: (1223.93 / 2) / 315.300,
      standard: (1866.08 / 2) / 730.740,
      offpeak: (610.08 / 2) / 313.020,
      reactive: 0,
      demand: (1006.63 / 2) / 8.723,
      network_access: 2885.00 / 2,
      refuse_business: 604.33 / 2,
      refuse_litter: 507.02 / 2,
      water: (981.18 / 2) / 18,
      water_interim: 0,
      sewer: (397.26 / 2) / 18,
      sewer_interim: 0,
    },
    readings: {
      peak: 315.300, standard: 730.740, offpeak: 313.020, reactive: 0,
      demand: { reading: 8.723, comment: 'Demand=8.723 (full building reading - see file header note on the 50/50 split)' },
      water: { reading: 18, comment: '12 kL + 6 kL (two meters), blended' },
      water_interim: 0,
      sewer: { reading: 18, comment: '12 kL + 6 kL, blended' },
      sewer_interim: 0,
    } },
  // October 2026 consumption - statement dated 2026-11-26 (electricity reading dates 2026-10-01 to 2026-11-01, water 2026-10-02 to 2026-11-05). NEW account number 1712639793
  // (Refinery Property Inv Three) for the same 55 Loper Street stand (ERF portion 244, 2,941 m2) that was previously billed under account 1702343124. 50/50 split, full readings kept.
  // Water: meter 66659830 11 kl (R599.61 / sewer R242.77) + meter 990229906 17 kl (R926.67 / sewer R375.19) = 28 kl. INTEREST ON ARREARS R509.93 left out (not a utility charge).
  // Full-building current charges excl VAT R40,331.81 reconcile to the cent: TOTAL CURRENT LEVY R42,980.67 incl VAT less the R509.93 interest.
  { label: '2026-10', startDate: '2026-10-01', endDate: '2026-11-01', waterStartDate: '2026-10-02', waterEndDate: '2026-11-05',
    rates: {
      property_rates: 26072.33 / 2,
      fixed_charge: 3345.78 / 2,
      peak: (1163.70 / 2) / 299.784,
      standard: (1735.93 / 2) / 679.772,
      offpeak: (672.86 / 2) / 345.236,
      reactive: 0,
      demand: (1200.62 / 2) / 10.404,
      network_access: 2885.00 / 2,
      refuse_business: 604.33 / 2,
      refuse_litter: 507.02 / 2,
      water: (1526.28 / 2) / 28,
      water_interim: 0,
      sewer: (617.96 / 2) / 28,
      sewer_interim: 0,
    },
    readings: {
      peak: 299.784, standard: 679.772, offpeak: 345.236, reactive: 0,
      demand: { reading: 10.404, comment: 'Demand=10.404 (full building reading - see file header note on the 50/50 split)' },
      water: { reading: 28, comment: '11 kL + 17 kL (two meters), blended' },
      water_interim: 0,
      sewer: { reading: 28, comment: '11 kL + 17 kL, blended' },
      sewer_interim: 0,
    } },
];

function main(dbFile = 'zelvio-global.db') {
  const db = open(dbFile);
  migrate(db);
  let created = 0;
  for (const m of MONTHS) {
    const tariffId = seedMunicipalTariff(db, {
      tariffName: TARIFF_NAME, effectiveFrom: m.startDate, shape: EKURHULENI_MUNICIPAL_TOU_55_LOPER_STREET, rates: m.rates,
    });
    const slipId = seedMunicipalStatement(db, tariffId, {
      label: m.label, startDate: m.startDate, endDate: m.endDate,
      waterStartDate: m.waterStartDate, waterEndDate: m.waterEndDate, readings: m.readings,
    });
    if (slipId) created++;
  }
  if (created) console.log(`Zelvio Global municipal account import: ${created} statement(s) added (Jul 2026, 50% share of the shared 55 Loper Street account).`);
  return db;
}

if (require.main === module) { main().close(); }
module.exports = { run: main };
