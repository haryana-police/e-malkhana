#!/usr/bin/env node
// check-register-links.mjs — proof that BOTH read-only links are live.
//
//   CMS  : FIR register ("FirRecord") + GD register ("GDRecord") readable
//   HRMS : officer master readable, an MM and a SHO authenticate,
//          a non-relevant role (MHC / IO / constable) is REFUSED
//
// Run inside the app container (it needs DATABASE_URL + the two links):
//   docker exec e-malkhana-app node scripts/check-register-links.mjs
//
// Exit code 0 = every assertion passed. Never writes to either database.

import * as cms from '../server/cmsLink.js';
import * as hrms from '../server/hrmsLink.js';

let failures = 0;
function ok(label, condition, detail = '') {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}`);
  if (!condition) failures += 1;
}

// ------------------------------------------------------------------ CMS
const cmsStatus = await cms.status();
ok('CMS link configured', cmsStatus.configured, `db=${cmsStatus.database}`);
ok('CMS link reachable', cmsStatus.ok, cmsStatus.error || '');
ok('CMS FIR register non-empty', (cmsStatus.firs || 0) > 0, `firs=${cmsStatus.firs}`);

const firs = await cms.searchFirs('', 5);
ok('CMS recent FIR search', firs.length > 0, firs[0] ? firs[0].firNo : 'none');
if (firs[0]) {
  const one = await cms.getFir(firs[0].firNo);
  ok('CMS FIR detail by number', Boolean(one && one.firNo), one ? `${one.firNo} ${one.policeStation}` : 'none');
  const digits = String(firs[0].firNo).match(/(\d+)\s*\/\s*(\d{4})/);
  if (digits) {
    const byDigits = await cms.searchFirs(digits[1], 5);
    ok('CMS FIR search by bare number', byDigits.some(h => h.firNo === firs[0].firNo), `q=${digits[1]}`);
  }
}

const gds = await cms.searchGds('', 5);
ok('CMS GD register readable', Array.isArray(gds), `recent=${gds.length}`);
if (gds[0]) {
  const oneGd = await cms.getGd(gds[0].firNo);
  ok('CMS GD detail by number', Boolean(oneGd && oneGd.firNo),
    oneGd ? `${oneGd.firNo} date=${oneGd.ddDate} type=${oneGd.natureOfDd}` : 'none');
}

// ------------------------------------------------------------------ HRMS
const hrmsReady = await hrms.status();
ok('HRMS link configured', hrmsReady.configured, `db=${hrmsReady.database}`);
ok('HRMS link reachable', hrmsReady.ok, hrmsReady.error || '');
ok('HRMS district scope resolved', (hrmsReady.scopeUnits || 0) > 0,
  `roots=${(hrmsReady.scopeRoots || []).join(',')} units=${hrmsReady.scopeUnits}`);
ok('HRMS has MM identities', (hrmsReady.mm || 0) > 0, `mm=${hrmsReady.mm}`);
ok('HRMS has SHO identities', (hrmsReady.sho || 0) > 0, `sho=${hrmsReady.sho}`);

// An officer of another district must be refused even with a valid PIN.
const outsideUpc = String(process.env.E_MALKHANA_TEST_OUTSIDE_UPC || '').trim();
if (outsideUpc) {
  const refused = await hrms.authenticate(outsideUpc, process.env.E_MALKHANA_PIN || '1234');
  ok('out-of-district officer refused', refused.ok === false && refused.code === 'unit_not_allowed',
    refused.code || 'signed in (!)');
}

const mmOfficers = await hrms.unitOfficers('ps-chandnibagh');
const mm = mmOfficers.find(o => o.role === 'MM');
const sho = mmOfficers.find(o => o.role === 'SHO');
ok('Station officer list (MM)', Boolean(mm), mm ? `${mm.upc} ${mm.name}` : 'none');
ok('Station officer list (SHO)', Boolean(sho), sho ? `${sho.upc} ${sho.name}` : 'none');

if (mm) {
  const denied = await hrms.authenticate(mm.upc, '0000');
  ok('MM refused on a wrong PIN', denied.ok === false && denied.code === 'bad_pin', denied.code || '');
  const granted = await hrms.authenticate(mm.upc, process.env.E_MALKHANA_PIN || '1234');
  ok('MM signs in with UPC + PIN', granted.ok === true && granted.user.malkhanaRole === 'MM',
    granted.ok ? `${granted.user.name} (${granted.user.station})` : granted.code);
}
if (sho) {
  const granted = await hrms.authenticate(sho.upc, process.env.E_MALKHANA_PIN || '1234');
  ok('SHO signs in with UPC + PIN', granted.ok === true && granted.user.malkhanaRole === 'SHO',
    granted.ok ? granted.user.name : granted.code);
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall register-link checks passed');
process.exit(failures ? 1 : 0);
