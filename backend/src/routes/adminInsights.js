import { Router } from 'express';

const router = Router();
const serviceUrl = () => (process.env.ML_SERVICE_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');

async function proxy(req, res, path, method = 'GET') {
  try {
    const url = new URL(`${serviceUrl()}${path}`);
    for (const [key, value] of Object.entries(req.query)) url.searchParams.set(key, String(value));
    const response = await fetch(url, {
      method,
      headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
      body: method === 'POST' ? JSON.stringify(req.body || {}) : undefined,
      signal: AbortSignal.timeout(10000)
    });
    const body = await response.json().catch(() => ({ message: 'Insights service returned an invalid response.' }));
    res.status(response.status).json(body);
  } catch {
    res.status(503).json({ message: 'AI insights service is unavailable. Start the Python service to view forecasts and analytics.' });
  }
}

router.get('/health', (req, res) => proxy(req, res, '/health'));
router.get('/combined', (req, res) => proxy(req, res, '/combined'));
router.get('/forecast', (req, res) => proxy(req, res, '/forecast'));
router.get('/production', (req, res) => proxy(req, res, '/production'));
router.get('/stockout-wastage', (req, res) => proxy(req, res, '/stockout-wastage'));
router.get('/packing', (req, res) => proxy(req, res, '/packing'));
router.get('/peak-hours', (req, res) => proxy(req, res, '/peak-hours'));
router.get('/model', (req, res) => proxy(req, res, '/model'));
router.post('/retrain', (req, res) => proxy(req, res, '/retrain', 'POST'));
router.post('/assistant', (req, res) => proxy(req, res, '/assistant', 'POST'));

export default router;
