const express = require('express');
const store = require('../store');
const deviceProfiles = require('../deviceProfiles');

const router = express.Router();

// User-chosen display names, keyed by the toy's stable Lovense ID so a
// name follows the physical device — never the profile or catalog entry.
const NAMES_COLLECTION = 'toyNames';
const MAX_NAME_LENGTH = 40;

router.get('/toys', (req, res) => {
  const cache = store.readJson('toysCache', { toys: [] });
  const names = store.readJson(NAMES_COLLECTION, {});
  const toys = (cache.toys || []).map((toy) => ({
    ...toy,
    userName: names[toy.id] || null,
    profile: deviceProfiles.resolveProfile(toy),
  }));
  res.json({
    toys,
    receivedAt: cache.receivedAt || null,
    // Connection info from the last /callback, needed by the client-side
    // Tier 1 LAN harvest attempt (see public/js/harvest.js).
    lan: {
      domain: cache.domain || null,
      httpPort: cache.httpPort || null,
      httpsPort: cache.httpsPort || null,
    },
  });
});

// Set (or clear, with an empty string) the display name for one toy.
router.post('/toys/:id/name', (req, res) => {
  const toyId = String(req.params.id || '');
  if (!toyId) return res.status(400).json({ error: 'missing toy id' });
  const name = String(req.body?.name ?? '').trim().slice(0, MAX_NAME_LENGTH);
  const names = store.readJson(NAMES_COLLECTION, {});
  names[toyId] = name || null;
  store.writeJson(NAMES_COLLECTION, names);
  res.json({ ok: true, toyId, userName: name || null });
});

module.exports = router;
