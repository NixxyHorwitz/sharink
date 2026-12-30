// api/poll.js - Vercel Serverless Function to Poll Links
const { pollLinks } = require('./_storage');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ success: false, error: 'Method not allowed' });
  if (!req.query.pairCode) return res.status(400).json({ success: false, error: 'pairCode parameter required' });

  try {
    res.status(200).json(await pollLinks(req.query.pairCode, req.query.since, (req.query.excludeSender || '').trim()));
  } catch (err) {
    console.error('api/poll error:', err);
    res.status(503).json({ success: false, error: 'Link belum bisa dibaca' });
  }
};
