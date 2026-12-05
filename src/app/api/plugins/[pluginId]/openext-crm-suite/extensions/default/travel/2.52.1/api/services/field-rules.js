'use strict';

/**
 * Travel 2.50.0 — "Show only when" rule of a requirement form field (generic, no industry words).
 *
 *   field.showWhen = { field: '<key of a choice field of the same form>', values: ['Round Trip'] }
 *
 * The field is shown (and can be required) only when the other field has one of these values. Example:
 * Return From / Return To show only when Journey Type is Round Trip. A hidden field's saved value is kept
 * (switching back shows it again) but is never required, checked, printed or used.
 *
 * Safe defaults: no rule, an unknown / switched-off controlling field → the field is shown.
 * showWhen: null = an admin cleared the rule (never put back by an update action); missing = never set.
 *
 * ui/shared/fields.js has the same isShown() for the forms.
 */

function picked(value) {
  const list = Array.isArray(value) ? value : [value];
  return list.filter((x) => x !== undefined && x !== null && x !== '' && typeof x !== 'object').map((x) => String(x).trim().toLowerCase());
}

/** Is this field shown for these values? `fields` = the form's fields (as given to the caller). */
function isShown(field, values, fields) {
  const rule = field && field.showWhen;
  if (!rule || typeof rule !== 'object' || !rule.field || !Array.isArray(rule.values) || !rule.values.length) return true;
  const controller = (Array.isArray(fields) ? fields : []).find((f) => f && f.key === rule.field);
  if (!controller || controller === field || controller.enabled === false) return true;
  const want = rule.values.map((v) => String(v).trim().toLowerCase());
  return picked(values && typeof values === 'object' ? values[rule.field] : undefined).some((v) => want.includes(v));
}

/** The values without the hidden fields (for printing / using); the saved values are not changed. */
function visibleValues(service, values) {
  const source = values && typeof values === 'object' && !Array.isArray(values) ? values : {};
  const fields = (service && Array.isArray(service.fields) && service.fields) || [];
  const out = { ...source };
  for (const field of fields) if (!isShown(field, source, fields)) delete out[field.key];
  return out;
}

/** The fields shown for these values. */
function shownFields(fields, values) {
  const list = Array.isArray(fields) ? fields : [];
  return list.filter((f) => isShown(f, values, list));
}

module.exports = { isShown, visibleValues, shownFields };
