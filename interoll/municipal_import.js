// interoll/municipal_import.js - imports 63 Loper Ave - Interoll's actual Ekurhuleni municipal
// account statement (as opposed to import_history.js, which is what HolmStone bills the client -
// see db.js's municipal_tariffs/municipal_statement_slips for why these live in a separate set of
// tables). Source: 1 real "COPY TAX INVOICE" statement (account 1702329895, "METBOARD PROPERTIES
// LTD", 63 LOPER STREET), invoiced 2026-08-29, reading period 26/07/01-26/08/01.
//
// See flat_site_tariff_shapes.js's EKURHULENI_MUNICIPAL_SIMPLE_LOPER_AVE header comment for the
// shape shared with RCL Group and Colorobbia's own municipal statements, and the extraction method.
//
// Every current-period line below reconciles EXACTLY (to the cent) against the statement's own
// printed "TOTAL CURRENT LEVY 33118.39" - the "BALANCE BROUGHT FORWARD"/"SUB TOTAL" carry-forward
// lines are deliberately excluded, same convention as every other property's municipal import.
//
// Safe to re-run on every boot: the statement is looked up by its unique label ('2026-07') and
// skipped if already present - see municipal_seed_helpers.js.
const { open, migrate } = require('../db');
const { EKURHULENI_MUNICIPAL_SIMPLE_LOPER_AVE } = require('../flat_site_tariff_shapes');
const { seedMunicipalTariff, seedMunicipalStatement } = require('../municipal_seed_helpers');

const TARIFF_NAME = 'Ekurhuleni_Municipal_Account_63 Loper Ave - Interoll';

const MONTHS = [
  { label: '2026-07', startDate: '2026-07-01', endDate: '2026-08-01', waterStartDate: '2026-07-02', waterEndDate: '2026-08-05',
    rates: {
      property_rates: 11889.15,
      capacity_charge: 8391.00,
      fixed_charge: 36.95,
      energy_charge: 7928.95 / 2366.850,
      refuse_business: 604.33,
      refuse_litter: 426.86,
      water: 763.14 / 14,
      sewer: 308.98 / 14,
    },
    readings: { energy_charge: 2366.850, water: 14, sewer: 14 } },
  // Aug 2026: new account 1712639751. Water/sewer (11 kL) INFERRED from the statement total - PDF page 2 was missing; verify against the original.
  { label: '2026-08', startDate: '2026-08-01', endDate: '2026-09-01',
    rates: {
      property_rates: 11889.15,
      capacity_charge: 8391.00,
      fixed_charge: 36.95,
      energy_charge: 6910.85 / 2062.940,
      refuse_business: 604.33,
      refuse_litter: 426.86,
      water: 599.61 / 11,
      sewer: 242.77 / 11,
    },
    readings: { energy_charge: 2062.940, water: { reading: 11, comment: 'Inferred from statement total (page 2 of PDF missing)' }, sewer: { reading: 11, comment: 'Inferred from statement total (page 2 of PDF missing)' } } },
  // Sep 2026 (statement 2026/10/29, reading dates 26/09/01-26/10/01). Reconciles to the cent against
  // TOTAL CURRENT LEVY 42846.67 incl VAT (= 40121.59 excl). Water/sewer: 23 kL billed less INTERIM
  // REVERSAL 11 kL (the Aug interim estimate) -> net 12 kL, net R654.12 / R264.84 stored.
  { label: '2026-09', startDate: '2026-09-01', endDate: '2026-10-01', waterStartDate: '2026-08-06', waterEndDate: '2026-10-02',
    rates: {
      property_rates: 21954.37,
      capacity_charge: 8391.00,
      fixed_charge: 36.95,
      energy_charge: 7789.12 / 1841.400,
      refuse_business: 604.33,
      refuse_litter: 426.86,
      water: (1253.73 - 599.61) / 12,
      sewer: (507.61 - 242.77) / 12,
    },
    readings: { energy_charge: 1841.400,
      water: { reading: 12, comment: '23 kL billed less 11 kL interim reversal (net)' },
      sewer: { reading: 12, comment: '23 kL billed less interim reversal (net 12 kL)' } } },
  // October 2026 consumption - statement dated 2026-11-26 (electricity reading dates 2026-10-01 to 2026-11-01, water 2026-10-02 to 2026-11-05).
  // INTEREST ON ARREARS R229.01 left out. Current charges excl VAT R42,147.60 reconcile to the cent against TOTAL CURRENT LEVY R45,405.59 incl VAT less that interest.
  { label: '2026-10', startDate: '2026-10-01', endDate: '2026-11-01', waterStartDate: '2026-10-02', waterEndDate: '2026-11-05',
    rates: {
      property_rates: 21954.37,
      capacity_charge: 8391.00,
      fixed_charge: 36.95,
      energy_charge: 9508.81 / 2247.945,
      refuse_business: 604.33,
      refuse_litter: 426.86,
      water: 872.16 / 16,
      sewer: 353.12 / 16,
    },
    readings: { energy_charge: 2247.945, water: 16, sewer: 16 } },
];

function main(dbFile = 'interoll.db') {
  const db = open(dbFile);
  migrate(db);
  let created = 0;
  for (const m of MONTHS) {
    const tariffId = seedMunicipalTariff(db, {
      tariffName: TARIFF_NAME, effectiveFrom: m.startDate, shape: EKURHULENI_MUNICIPAL_SIMPLE_LOPER_AVE, rates: m.rates,
    });
    const slipId = seedMunicipalStatement(db, tariffId, {
      label: m.label, startDate: m.startDate, endDate: m.endDate,
      waterStartDate: m.waterStartDate, waterEndDate: m.waterEndDate, readings: m.readings,
    });
    if (slipId) created++;
  }
  if (created) console.log(`Interoll municipal account import: ${created} statement(s) added (Jul 2026).`);
  return db;
}

if (require.main === module) { main().close(); }
module.exports = { run: main };
