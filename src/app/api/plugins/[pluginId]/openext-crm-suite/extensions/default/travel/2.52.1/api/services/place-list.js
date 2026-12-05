'use strict';

/**
 * Travel 2.51.0 — one searchable place list for the From / To fields of the requirement forms.
 *
 * A place can be the origin of one trip and the arrival of another, so From, To, Return From and Return To
 * of the air / rail / bus forms all offer the same list: Settings → Travel "From Locations" + "To Locations"
 * (2.52.0: + "Destinations", and every service form's city / destination and pickup / drop fields) together
 * (optionsFrom 'settings.all_places', a virtual source that is never stored; ui/shared/fields.js).
 * A place added from the form goes into every one of these lists.
 *
 * Workspaces that saved their forms before 2.51.0 switch with one admin action (PUT /services
 * { action: 'use-place-list' }): only these fields, only while they are still plain text without a source.
 * Places agents already typed (the fields' type-ahead lists) are copied into every list, so nobody loses them.
 */

const ALL_PLACES = 'settings.all_places';

/** The From / To style fields of each default service. */
const PLACE_FIELDS = {
  domestic_air_ticket: ['from_city_airport', 'to_city_airport', 'return_from', 'return_to'],
  international_air_ticket: ['from_city_airport', 'to_city_airport', 'return_from', 'return_to'],
  railway_ticket: ['from_station', 'to_station', 'return_from', 'return_to'],
  bus_ticket: ['from', 'to', 'return_from', 'return_to'],
  // 2.52.0: every service form — city / destination and pickup / drop (Bus boarding / dropping points stay
  // free text: they are exact stops, not places of the list).
  hotel: ['city_destination'],
  excursion: ['city_destination'],
  package: ['destination'],
  transport: ['pickup_location', 'drop_location'],
  rent_a_cab: ['pickup_location', 'drop_location']
};

/** 2.52.0: the stored lists behind the shared place list (Settings → Travel). */
const PLACE_LISTS = ['from_places', 'to_places', 'destinations'];

const str = (v) => (v === undefined || v === null ? '' : String(v)).trim();

/** A plain text field that was never given a list. */
const convertible = (f) => Boolean(f && f.type === 'text' && !f.optionsFrom);

function asPlaceField(field) {
  return { ...field, type: 'searchable_select', searchable: true, optionsFrom: ALL_PLACES, options: [] };
}

/**
 * The services with their From / To fields on the shared place list. Pure.
 * @returns {{ services: object[], changed: string[], keys: string[] }} keys = field keys converted
 */
function usePlaceList(services) {
  const changed = [];
  const keys = new Set();
  const out = (Array.isArray(services) ? services : []).map((service) => {
    const wanted = service && PLACE_FIELDS[service.key];
    if (!wanted) return service;
    let n = 0;
    const fields = (service.fields || []).map((f) => {
      if (!wanted.includes(f && f.key) || !convertible(f)) return f;
      n += 1;
      keys.add(f.key);
      return asPlaceField(f);
    });
    if (!n) return service;
    changed.push(service.key);
    return { ...service, fields };
  });
  return { services: out, changed, keys: [...keys] };
}

function needsPlaceList(services) {
  return usePlaceList(services).changed.length > 0;
}

/** A Settings → Travel list holds at most this many places (CRM extension settings limit). */
const MAX_PLACES = 500;

/**
 * `list` plus the `extra` names it does not have yet (case does not matter); order kept. Places already in
 * the list always stay; new ones are added only while the list has room (MAX_PLACES).
 */
function mergeNames(list, extra, max = MAX_PLACES) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const v = str(raw).slice(0, 120);
    if (!v || seen.has(v.toLowerCase())) continue;
    seen.add(v.toLowerCase());
    out.push(v);
  }
  for (const raw of extra || []) {
    if (out.length >= max) break;
    const v = str(raw).slice(0, 120);
    if (!v || seen.has(v.toLowerCase())) continue;
    seen.add(v.toLowerCase());
    out.push(v);
  }
  return out;
}

module.exports = { ALL_PLACES, MAX_PLACES, PLACE_FIELDS, PLACE_LISTS, usePlaceList, needsPlaceList, mergeNames, asPlaceField };
