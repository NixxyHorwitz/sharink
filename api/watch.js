// api/watch.js - Vercel Serverless Function for "Nonton YouTube Bareng"
const { handleWatch } = require('./_watch');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  try {
    const out = await handleWatch({ method: req.method, query: req.query || {}, body: req.body || {} });
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('api/watch error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};
