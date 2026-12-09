// colorobbia/municipal_import.js - imports Colorobbia's actual Ekurhuleni municipal account
// statement (as opposed to import_history.js, which is what HolmStone bills the client - see
// db.js's municipal_tariffs/municipal_statement_slips for why these live in a separate set of
// tables). Source: 1 real "COPY TAX INVOICE" statement (account 1702343564, "METBOARD PROP LTD.",
// 13 BRUSSELS AVENUE), invoiced 2026-08-29, reading period 26/07/01-26/08/01.
//
// NOTE: Colorobbia's registered site name in properties.js is "122 Loper - Colorobbia", but this
// municipal account is billed to "13 BRUSSELS AVENUE" - see flat_site_tariff_shapes.js's
// EKURHULENI_MUNICIPAL_SIMPLE_LOPER_AVE header comment. Also note this statement's own "REFUSE:
// BUSINESS 240L X1 PER WEEK x 0 units" line still carries the full R604.33 charge despite printing
// "x 0 units" - a flat charge on this statement, not actually driven by the unit count (same flat
// R604.33 appears unchanged on Interoll/RCL Group's own statements too, which print "x 1 units").
//
// See flat_site_tariff_shapes.js's EKURHULENI_MUNICIPAL_SIMPLE_LOPER_AVE header comment for the
// shape shared with Interoll and RCL Group's own municipal statements, and the extraction method.
//
// Every current-period line below reconciles EXACTLY (to the cent) against the statement's own
// printed "TOTAL CURRENT LEVY 42083.75" - the "BALANCE BROUGHT FORWARD"/"SUB TOTAL" carry-forward
// lines are deliberately excluded, same convention as every other property's municipal import.
//
// Safe to re-run on every boot: the statement is looked up by its unique label ('2026-07') and
// skipped if already present - see municipal_seed_helpers.js.
const { open, migrate } = require('../db');
const { EKURHULENI_MUNICIPAL_SIMPLE_LOPER_AVE } = require('../flat_site_tariff_shapes');
const { seedMunicipalTariff, seedMunicipalStatement } = require('../municipal_seed_helpers');

const TARIFF_NAME = 'Ekurhuleni_Municipal_Account_13 Brussels Avenue - Colorobbia';

const MONTHS = [
  { label: '2026-07', startDate: '2026-07-01', endDate: '2026-08-01', waterStartDate: '2026-07-02', waterEndDate: '2026-08-05',
    rates: {
      property_rates: 13923.00,
      capacity_charge: 12586.50,
      fixed_charge: 36.95,
      energy_charge: 8912.96 / 2660.585,
      refuse_business: 604.33,
      refuse_litter: 432.37,
      water: 1362.75 / 25,
      sewer: 551.75 / 25,
    },
    readings: { energy_charge: 2660.585, water: 25, sewer: 25 } },
  // Aug 2026: new account 1712639743.
  { label: '2026-08', startDate: '2026-08-01', endDate: '2026-09-01', waterStartDate: '2026-08-06', waterEndDate: '2026-09-01',
    rates: {
      property_rates: 13923.00,
      capacity_charge: 12586.50,
      fixed_charge: 36.95,
      energy_charge: 7255.60 / 2165.850,
      refuse_business: 604.33,
      refuse_litter: 432.37,
      water: 817.65 / 15,
      sewer: 331.05 / 15,
    },
    readings: { energy_charge: 2165.850, water: 15, sewer: 15 } },
  // Sep 2026 (statement 2026/10/29, reading dates 26/09/01-26/10/01). The R34,795.60 "SUPP 2 FILE 6"
  // journal (14 Oct, supplementary property-rates) is excluded; the remaining lines reconcile to the cent.
  { label: '2026-09', startDate: '2026-09-01', endDate: '2026-10-01', waterStartDate: '2026-09-01', waterEndDate: '2026-10-05',
    rates: {
      property_rates: 17397.80,
      capacity_charge: 12586.50,
      fixed_charge: 36.95,
      energy_charge: 9223.09 / 2180.400,
      refuse_business: 604.33,
      refuse_litter: 432.37,
      water: 1144.71 / 21,
      sewer: 463.47 / 21,
    },
    readings: { energy_charge: 2180.400, water: 21, sewer: 21 } },
  // October 2026 consumption - statement dated 2026-11-26 (electricity reading dates 2026-10-01 to 2026-11-01, water 2026-10-05 to 2026-11-05).
  // INTEREST ON ARREARS R42.88 left out. Current charges excl VAT R40,663.25 reconcile to the cent against TOTAL CURRENT LEVY R44,195.96 incl VAT less that interest.
  { label: '2026-10', startDate: '2026-10-01', endDate: '2026-11-01', waterStartDate: '2026-10-05', waterEndDate: '2026-11-05',
    rates: {
      property_rates: 17397.80,
      capacity_charge: 12586.50,
      fixed_charge: 36.95,
      energy_charge: 8226.86 / 1944.885,
      refuse_business: 604.33,
      refuse_litter: 432.37,
      water: 981.18 / 18,
      sewer: 397.26 / 18,
    },
    readings: { energy_charge: 1944.885, water: 18, sewer: 18 } },
];

function main(dbFile = 'colorobbia.db') {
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
  if (created) console.log(`Colorobbia municipal account import: ${created} statement(s) added (Jul 2026).`);
  return db;
}

if (require.main === module) { main().close(); }
module.exports = { run: main };
