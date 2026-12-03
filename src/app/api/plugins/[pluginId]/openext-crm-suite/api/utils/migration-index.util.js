'use strict';

/**
 * Safely creates a MongoDB index during migrations, ignoring conflicts when
 * an equivalent or same-named index already exists on the collection.
 */
async function ensureIndex(collection, keys, options) {
  try {
    await collection.createIndex(keys, options);
  } catch (err) {
    if (
      err &&
      (err.code === 85 ||
        err.code === 86 ||
        /already exists/i.test(String(err.message || '')))
    ) {
      return;
    }
    throw err;
  }
}

module.exports = {
  ensureIndex
};
