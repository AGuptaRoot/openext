'use strict';

/**
 * GET /services   every service and its requirement form
 * PUT /services   check and save the services list (Services & Forms page)
 * PUT /services { action: 'add-return-fields' }   2.49.0: add "Return From" / "Return To" to the air / rail / bus
 *                                    forms where missing (a workspace that saved its forms before 2.49.0). The same
 *                                    route as the save (the extension is at the CRM's route limit).
 */

const { normalizeServices, readServices } = require('../services/catalog.js');
const { addReturnFields } = require('../services/return-route.js');
const placeList = require('../services/place-list.js');

exports.list = async (req, sdk) => {
  return { services: await readServices(sdk) };
};

exports.save = async (req, sdk) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (body.action === 'add-return-fields') return exports.addReturnFields(req, sdk);
  if (body.action === 'use-place-list') return exports.usePlaceList(req, sdk);
  if (!Array.isArray(body.services)) throw sdk.error(400, 'Send { services: [...] }', 'INVALID_SERVICES');
  const { services, errors } = normalizeServices(body.services);
  if (errors.length) throw sdk.error(400, errors.slice(0, 6).join(' · '), 'INVALID_SERVICES');
  await sdk.settings.set({ services });
  await sdk.audit('updated', `Saved ${services.length} travel services and their requirement forms`, {
    services: services.map((s) => s.key)
  });
  return { services };
};

exports.addReturnFields = async (req, sdk) => {
  const current = await readServices(sdk);
  const { services: next, added } = addReturnFields(current);
  if (!added.length) return { services: current, added: [] };
  const { services, errors } = normalizeServices(next);
  if (errors.length) throw sdk.error(400, errors.slice(0, 6).join(' · '), 'INVALID_SERVICES');
  await sdk.settings.set({ services });
  await sdk.audit('updated', `Added the return route fields to ${added.length} travel services`, { services: added });
  return { services, added };
};

/**
 * 2.51.0 PUT /services { action: 'use-place-list' }: the From / To / Return From / Return To fields of the air,
 * rail and bus forms (2.52.0: and every form's city / destination, pickup / drop) → one searchable list
 * (From + To Locations + Destinations). The places these fields already remembered
 * (type-ahead) are added to every list first, so nothing an agent typed is lost. Safe to run twice.
 */
exports.usePlaceList = async (req, sdk) => {
  const current = await readServices(sdk);
  const { services: next, changed, keys } = placeList.usePlaceList(current);
  if (!changed.length) return { services: current, changed: [], placesAdded: 0 };
  const { services, errors } = normalizeServices(next);
  if (errors.length) throw sdk.error(400, errors.slice(0, 6).join(' · '), 'INVALID_SERVICES');

  let remembered = [];
  if (sdk.models && sdk.models.FieldSuggestion && keys.length) {
    try {
      const rows = await sdk.models.FieldSuggestion.find({ field_key: { $in: keys } }, { limit: 500, sort: { uses: -1 } });
      remembered = rows.map((r) => r.value);
    } catch (error) {
      if (sdk.logger) sdk.logger.warn('place list: remembered places not read:', error && error.message);
    }
  }
  // 2.52.0: From Locations, To Locations and Destinations each get every place (each once). 2.52.1: a list
  // stops at 500 places (the Settings limit): the places it has stay, new ones fill the room left — the lists'
  // own places first, then the most used remembered ones.
  const now = await Promise.all(placeList.PLACE_LISTS.map((k) => sdk.settings.get(k)));
  const asList = (v) => (Array.isArray(v) ? v : []);
  const everything = [...now.flatMap(asList), ...remembered];
  const wanted = new Set(everything.map((v) => String(v).trim().toLowerCase()).filter(Boolean)).size;
  const lists = {};
  placeList.PLACE_LISTS.forEach((k, i) => {
    lists[k] = placeList.mergeNames(now[i], everything);
  });
  const before = now.reduce((n, v) => n + asList(v).length, 0);
  await sdk.settings.set(lists);
  await sdk.settings.set({ services });
  const placesAdded = Object.values(lists).reduce((n, v) => n + v.length, 0) - before;
  const listsFull = placeList.PLACE_LISTS.filter((k) => lists[k].length < wanted);
  await sdk.audit('updated', `From / To fields of ${changed.length} travel services now use one searchable place list`, {
    services: changed,
    placesAdded,
    ...(listsFull.length ? { listsFull } : {})
  });
  return { services, changed, placesAdded, listsFull, ...lists };
};
