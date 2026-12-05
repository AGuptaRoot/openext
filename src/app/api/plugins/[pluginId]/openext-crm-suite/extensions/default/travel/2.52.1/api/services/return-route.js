'use strict';

/**
 * Travel 2.49.0 — a return that is not the outward route reversed (open-jaw).
 * Going Delhi → Dubai, coming back Abu Dhabi → Mumbai: the requirement form keeps both sectors.
 *
 * The air / rail / bus forms get two optional fields after Return Date: return_from and return_to.
 * Empty → the return is the outward route reversed (as before). New workspaces get them in the default
 * forms (json/settings.json); a workspace that already saved its forms gets them with the admin action
 * POST /services/add-return-fields (adds only what is missing, to these services only).
 */

const RETURN_KEYS = ['return_from', 'return_to'];
const HINT = 'Leave empty if the return is the same route reversed.';

/** Labels per default service (the same wording as its outward fields). */
const RETURN_FIELDS = {
  domestic_air_ticket: ['Return From City / Airport', 'Return To City / Airport'],
  international_air_ticket: ['Return From City / Airport', 'Return To City / Airport'],
  railway_ticket: ['Return From Station', 'Return To Station'],
  bus_ticket: ['Return From', 'Return To']
};

// 2.51.0: on the shared searchable place list, like the outward From / To (api/services/place-list.js).
function fieldDef(key, label) {
  return { key, label, type: 'searchable_select', searchable: true, optionsFrom: 'settings.all_places', required: false, placeholder: '', helpText: HINT, options: [], enabled: true };
}

/** 2.50.0: the "Show only when Journey Type is Round Trip" rule, when the form has that choice. */
const RULE_VALUE = 'Round Trip';
function roundTripRule(fields) {
  const journey = fields.find((f) => f && f.key === 'journey_type' && ['radio', 'select', 'searchable_select'].includes(f.type) && !f.optionsFrom);
  const option = journey && (journey.options || []).map((o) => (o && typeof o === 'object' ? o.value : o)).find((v) => String(v).toLowerCase() === RULE_VALUE.toLowerCase());
  return option ? { field: 'journey_type', values: [String(option)] } : null;
}

/** Return fields without a rule (never set; null = cleared by an admin) get it. */
function needsRule(field, rule) {
  return Boolean(rule && field && RETURN_KEYS.includes(field.key) && field.showWhen === undefined);
}

/**
 * The services list with the return fields added where missing (air / rail / bus default services only).
 * A field already there (even switched off) keeps its label and settings; 2.50.0: it only gets the
 * "Show only when Journey Type is Round Trip" rule when it never had one. Pure: the input is not changed.
 * @returns {{ services: object[], added: string[] }} added = keys of the services that changed
 */
function addReturnFields(services) {
  const added = [];
  const out = (Array.isArray(services) ? services : []).map((service) => {
    const labels = service && RETURN_FIELDS[service.key];
    if (!labels) return service;
    const fields = Array.isArray(service.fields) ? service.fields.map((f) => ({ ...f })) : [];
    const has = new Set(fields.map((f) => f && f.key));
    const rule = roundTripRule(fields);
    const missing = RETURN_KEYS.map((key, i) => (has.has(key) ? null : fieldDef(key, labels[i]))).filter(Boolean);
    let ruled = 0;
    for (const f of fields) {
      if (!needsRule(f, rule)) continue;
      f.showWhen = { ...rule, values: [...rule.values] };
      ruled += 1;
    }
    for (const f of missing) if (rule) f.showWhen = { ...rule, values: [...rule.values] };
    if (!missing.length && !ruled) return service;
    if (!missing.length) {
      added.push(service.key);
      return { ...service, fields };
    }
    const at = fields.findIndex((f) => f && f.key === 'return_date');
    fields.splice(at >= 0 ? at + 1 : fields.length, 0, ...missing);
    fields.forEach((f, i) => {
      f.order = (i + 1) * 10;
    });
    added.push(service.key);
    return { ...service, fields };
  });
  return { services: out, added };
}

/** Does this services list still need the action (a missing return field, or one without its rule)? */
function needsUpdate(services) {
  return addReturnFields(services).added.length > 0;
}

module.exports = { RETURN_KEYS, RETURN_FIELDS, addReturnFields, needsUpdate, roundTripRule };
