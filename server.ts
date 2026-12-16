import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import type { Request, Response } from 'express';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const CACHE_TTL_MS = 3 * 1000; // 3s RAM cache: absorbs traffic spikes while propagating Admin edits within 3s across instances

interface FirebaseClientConfig {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId: string;
}

interface StorefrontCache {
  product: Record<string, unknown> | null;
  settings: Record<string, unknown> | null;
  faqs: Array<Record<string, unknown>> | null;
  cachedAt: number;
  version: number;
}

let fbConfig: FirebaseClientConfig | null = null;
try {
  const cfgPath = path.resolve(__dirname, 'firebase-applet-config.json');
  if (fs.existsSync(cfgPath)) {
    fbConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as FirebaseClientConfig;
  }
} catch (err) {
  console.error('Failed to read firebase-applet-config.json:', err);
}

function decodeFirestoreValue(val: Record<string, unknown> | undefined): unknown {
  if (!val || typeof val !== 'object') return undefined;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return val.timestampValue;
  if ('mapValue' in val) {
    const mv = val.mapValue as { fields?: Record<string, Record<string, unknown>> } | undefined;
    const fields = mv?.fields || {};
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(fields)) {
      out[k] = decodeFirestoreValue(fields[k]);
    }
    return out;
  }
  if ('arrayValue' in val) {
    const av = val.arrayValue as { values?: Array<Record<string, unknown>> } | undefined;
    return (av?.values || []).map((item) => decodeFirestoreValue(item));
  }
  return undefined;
}

function decodeFirestoreDoc(docJson: { name?: string; fields?: Record<string, Record<string, unknown>> }): Record<string, unknown> {
  const fields = docJson.fields || {};
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(fields)) {
    out[k] = decodeFirestoreValue(fields[k]);
  }
  return out;
}

let ramCache: StorefrontCache | null = null;
let inflightRefresh: Promise<StorefrontCache> | null = null;

async function fetchStorefrontFromFirestore(): Promise<StorefrontCache> {
  const now = Date.now();
  if (!fbConfig?.projectId || !fbConfig?.firestoreDatabaseId || !fbConfig?.apiKey) {
    return { product: null, settings: null, faqs: null, cachedAt: now, version: now };
  }

  const base = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(fbConfig.projectId)}/databases/${encodeURIComponent(fbConfig.firestoreDatabaseId)}/documents`;
  const keyParam = `key=${encodeURIComponent(fbConfig.apiKey)}`;

  const [prodRes, setRes, faqRes] = await Promise.allSettled([
    fetch(`${base}/products/main?${keyParam}`, { cache: 'no-store' }),
    fetch(`${base}/settings/site?${keyParam}`, { cache: 'no-store' }),
    fetch(`${base}/faqs?pageSize=50&${keyParam}`, { cache: 'no-store' })
  ]);

  let product: Record<string, unknown> | null = ramCache?.product ?? null;
  if (prodRes.status === 'fulfilled') {
    if (prodRes.value.ok) {
      const json = (await prodRes.value.json()) as { fields?: Record<string, Record<string, unknown>> };
      product = json.fields ? decodeFirestoreDoc(json) : null;
    } else if (prodRes.value.status === 404) {
      product = null;
    }
  }

  let settings: Record<string, unknown> | null = ramCache?.settings ?? null;
  if (setRes.status === 'fulfilled') {
    if (setRes.value.ok) {
      const json = (await setRes.value.json()) as { fields?: Record<string, Record<string, unknown>> };
      settings = json.fields ? decodeFirestoreDoc(json) : null;
    } else if (setRes.value.status === 404) {
      settings = null;
    }
  }

  let faqs: Array<Record<string, unknown>> | null = ramCache?.faqs ?? null;
  if (faqRes.status === 'fulfilled' && faqRes.value.ok) {
    const json = (await faqRes.value.json()) as {
      documents?: Array<{ name?: string; fields?: Record<string, Record<string, unknown>> }>;
    };
    faqs = Array.isArray(json.documents)
      ? json.documents
          .map((d): Record<string, unknown> => {
            const id = (d.name || '').split('/').pop() || '';
            return { id, ...decodeFirestoreDoc(d) };
          })
          .sort((a, b) => (Number(a.order) || 99) - (Number(b.order) || 99))
      : [];
  } else {
    const faqIds = Array.from({ length: 12 }, (_, idx) => `faq${idx + 1}`);
    const faqDocsRes = await Promise.allSettled(
      faqIds.map((id) => fetch(`${base}/faqs/${id}?${keyParam}`, { cache: 'no-store' }))
    );
    const loadedFaqs: Array<Record<string, unknown>> = [];
    for (let i = 0; i < faqDocsRes.length; i++) {
      const r = faqDocsRes[i];
      if (r.status === 'fulfilled' && r.value.ok) {
        try {
          const docJson = (await r.value.json()) as { fields?: Record<string, Record<string, unknown>> };
          if (docJson.fields) {
            loadedFaqs.push({ id: faqIds[i], ...decodeFirestoreDoc(docJson) });
          }
        } catch {}
      }
    }
    if (loadedFaqs.length > 0) {
      faqs = loadedFaqs.sort((a, b) => (Number(a.order) || 99) - (Number(b.order) || 99));
    }
  }

  const nextCache: StorefrontCache = {
    product,
    settings,
    faqs,
    cachedAt: now,
    version: now
  };
  ramCache = nextCache;
  return nextCache;
}

async function getCachedStorefront(force = false): Promise<StorefrontCache> {
  const now = Date.now();
  if (!force && ramCache && now - ramCache.cachedAt < CACHE_TTL_MS) {
    return ramCache;
  }
  if (force) {
    // Wait for any stale inflight refresh, then force a brand-new fetch from Firestore
    if (inflightRefresh) {
      try { await inflightRefresh; } catch (_) {}
    }
    inflightRefresh = fetchStorefrontFromFirestore().finally(() => {
      inflightRefresh = null;
    });
    return inflightRefresh;
  }
  if (inflightRefresh) {
    return inflightRefresh;
  }
  inflightRefresh = fetchStorefrontFromFirestore().finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}

async function verifyFirebaseBearerToken(authHeader: string | undefined): Promise<boolean> {
  if (!authHeader || !authHeader.startsWith('Bearer ') || !fbConfig?.apiKey) return false;
  const idToken = authHeader.slice(7).trim();
  if (!idToken) return false;

  try {
    const resp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(fbConfig.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken })
      }
    );
    if (!resp.ok) return false;
    const data = (await resp.json()) as { users?: Array<{ localId?: string; email?: string; emailVerified?: boolean }> };
    const user = data.users?.[0];
    if (!user?.localId || !user.email) return false;
    return user.email.toLowerCase() === 'sohel901190@gmail.com' && Boolean(user.emailVerified);
  } catch {
    return false;
  }
}

async function startServer() {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // High-scale public catalog endpoint: served from 3s server RAM cache (or ?fresh=1 bypass) with zero stale CDN/browser caching
  app.get('/api/storefront', async (req: Request, res: Response) => {
    try {
      const force = req.query.fresh === '1';
      const data = await getCachedStorefront(force);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.json(data);
    } catch {
      res.status(503).json({ error: 'Storefront cache unavailable' });
    }
  });

  // Admin-triggered instant cache refresh after saving/deleting Product/Settings/FAQs
  app.post('/api/storefront/invalidate', async (req: Request, res: Response) => {
    const isAuthorized = await verifyFirebaseBearerToken(req.headers.authorization);
    if (!isAuthorized) {
      return res.status(403).json({ error: 'Unauthorized' });
    }
    ramCache = null;
    const refreshed = await getCachedStorefront(true);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ ok: true, cachedAt: refreshed.cachedAt, version: refreshed.version });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(
      '/src/assets',
      express.static(path.join(distDir, 'src/assets'), {
        maxAge: '365d',
        immutable: true
      })
    );
    app.use(
      express.static(distDir, {
        maxAge: '1d',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('index.html') || filePath.endsWith('firebase-applet-config.json')) {
            res.setHeader('Cache-Control', 'no-cache, max-age=0, must-revalidate');
          }
        }
      })
    );
    app.get('*', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-cache, max-age=0, must-revalidate');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Warm cache silently on boot
  getCachedStorefront(true).catch(() => {});

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
