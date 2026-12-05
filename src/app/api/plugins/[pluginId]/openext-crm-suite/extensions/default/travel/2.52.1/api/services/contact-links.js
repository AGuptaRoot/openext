'use strict';

/**
 * Travel 2.48.0 — the contact ↔ traveller connection (model ContactTraveller,
 * collection plugin_openext_crm_suite_x_travel_contacttraveller).
 *
 * One link per contact and person (traveller profile): "Ravi is Priya's Husband", "Ravi is Sunita's Colleague".
 * The traveller rows stay one per person per trip and keep their own contact_id and relation (what was captured on
 * that trip). The link remembers the relation once, so the next trip with the same contact gets it filled in.
 *
 * Rules (business-rules review 2.48.0):
 *  - only ids and the relation are stored (no names, no document numbers); last_lead_id is never sent to a client
 *  - links are never used to LIST people (the contact page stays row-based); they only give the relation
 *  - a relation is written to the link only when an agent sets it (create, or an update that sends relation);
 *    a copy or a backfill only creates a missing link, never overwrites one
 *  - a remembered relation is reused only on a lead with the same relation list (family / company) and when the
 *    lead's list offers it
 *  - release() counts ALL rows of the workspace (not only the ones this user sees) before removing a link
 *  - best effort: a link error is logged without personal data and never fails the traveller save
 */

const store = require('./traveller-store.js');

const { str, ID_RE } = store;

const model = (sdk) => (sdk && sdk.models && sdk.models.ContactTraveller) || null;
const keyOf = (contactId, profileId) => `${contactId}:${profileId}`;
const time = (row) => new Date((row && (row.updatedAt || row.createdAt)) || 0).getTime() || 0;
/** The relation list of a lead, as traveller-store.fieldOptions picks it. */
const kindOf = (lead) => (lead ? (lead.isPersonLead === true ? 'family' : 'company') : '');

function warn(sdk, what, error) {
  if (sdk && sdk.logger) sdk.logger.warn(`contact link ${what} failed:`, (error && (error.code || error.message)) || 'error');
}

async function findLink(sdk, contactId, profileId) {
  const M = model(sdk);
  if (!M) return null;
  return M.findOne({ link_key: keyOf(contactId, profileId) });
}

/**
 * After a traveller row is saved: create the link when missing; update it when it exists.
 *  setRelation      the agent set the relation in this request → it becomes the link's relation
 *  trustRowRelation a NEW link may take the row's relation (false when only the contact was changed: the row's
 *                   relation belongs to the old contact)
 */
async function record(sdk, row, lead, { setRelation = false, trustRowRelation = true } = {}) {
  const M = model(sdk);
  if (!M || !row) return;
  try {
    const contactId = str(row.contact_id);
    const profileId = store.profileOf(row);
    if (!ID_RE.test(contactId) || !ID_RE.test(profileId)) return;
    const relation = str(row.relation);
    const kind = kindOf(lead);
    const update = async (link) => {
      const patch = { last_lead_id: str(row.lead_id) };
      if (setRelation && relation) Object.assign(patch, { relation, relation_kind: kind });
      await M.updateById(link._id, patch);
    };
    const existing = await findLink(sdk, contactId, profileId);
    if (existing) return update(existing);
    const take = relation && (setRelation || trustRowRelation);
    try {
      await M.create({
        contact_id: contactId,
        profile_id: profileId,
        link_key: keyOf(contactId, profileId),
        relation: take ? relation : '',
        relation_kind: take ? kind : '',
        last_lead_id: str(row.lead_id)
      });
    } catch (error) {
      // Saved at the same moment by another request: update that link instead.
      if (!(error && (error.code === 'DUPLICATE' || error.status === 409))) throw error;
      const now = await findLink(sdk, contactId, profileId);
      if (now) await update(now);
    }
  } catch (error) {
    warn(sdk, 'save', error);
  }
}

/** A row left this contact (deleted, or its contact changed): drop the link when no row of the person keeps it. */
async function release(sdk, contactId, profileId) {
  const M = model(sdk);
  const contact = str(contactId);
  const profile = str(profileId);
  if (!M || !ID_RE.test(contact) || !ID_RE.test(profile)) return;
  try {
    // Every row of the workspace (tenant-scoped, not narrowed to the leads this user may see).
    const left = await sdk.models.Traveller.count({ contact_id: contact, $or: [{ profile_id: profile }, { _id: profile }] });
    if (left > 0) return;
    const link = await findLink(sdk, contact, profile);
    if (link) await M.deleteById(link._id);
  } catch (error) {
    warn(sdk, 'release', error);
  }
}

/**
 * The relation remembered for this contact and person, when this lead may use it: the same relation list
 * (family / company) and offered by the lead's list. '' otherwise.
 */
async function relationFor(sdk, lead, contactId, profileId) {
  try {
    if (!ID_RE.test(str(contactId)) || !ID_RE.test(str(profileId))) return '';
    const link = await findLink(sdk, str(contactId), str(profileId));
    const relation = str(link && link.relation);
    if (!relation) return '';
    if (str(link.relation_kind) && str(link.relation_kind) !== kindOf(lead)) return '';
    const { relationOptions } = await store.fieldOptions(sdk, lead);
    const offered = (relationOptions || []).find((o) => o.toLowerCase() === relation.toLowerCase());
    return offered || '';
  } catch (error) {
    warn(sdk, 'read', error);
    return '';
  }
}

/**
 * Contact page: people[] show the link's relation (rows keep their own). Missing links of this contact are
 * created from its rows (relation of the most recently changed row). Never overwrites a link.
 */
async function applyToPeople(sdk, contactId, people, presented) {
  const M = model(sdk);
  const contact = str(contactId);
  if (!M || !ID_RE.test(contact)) return presented;
  try {
    const links = await M.find({ contact_id: contact }, { limit: 500 });
    const byProfile = new Map(links.map((l) => [str(l.profile_id), l]));
    for (let i = 0; i < people.length; i += 1) {
      const p = people[i];
      const profileId = store.profileOf(p.row);
      const link = byProfile.get(profileId);
      if (link) {
        if (str(link.relation) && presented[i]) presented[i].relation = str(link.relation);
        continue;
      }
      const own = (p.rows || [])
        .filter((r) => str(r.contact_id) === contact)
        .sort((a, b) => time(b) - time(a));
      if (!own.length) continue;
      await record(sdk, own[0], null, { setRelation: false, trustRowRelation: true });
    }
  } catch (error) {
    warn(sdk, 'contact page', error);
  }
  return presented;
}

module.exports = { record, release, relationFor, applyToPeople, keyOf, kindOf };
