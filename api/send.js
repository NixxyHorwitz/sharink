// api/send.js - Vercel Serverless Function to Send Link
const { saveLink, makeLink } = require('./_storage');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });

  const body = req.body || {};
  if (!body.pairCode || !body.url) return res.status(400).json({ success: false, error: 'pairCode and url are required' });

  try {
    const link = makeLink(body, 'Device');
    await saveLink(body.pairCode, link);
    res.status(200).json({ success: true, link });
  } catch (err) {
    console.error('api/send error:', err);
    res.status(503).json({ success: false, error: 'Link belum tersimpan, coba kirim lagi' });
  }
};
