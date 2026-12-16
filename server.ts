import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import type { Request, Response } from 'express';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes RAM cache (handles massive ad spikes with ~1 read / 5 min)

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
let lastInvalidateMs = 0;

async function fetchStorefrontFromFirestore(): Promise<StorefrontCache> {
  if (!fbConfig?.projectId || !fbConfig?.firestoreDatabaseId || !fbConfig?.apiKey) {
    return { product: null, settings: null, faqs: null, cachedAt: Date.now() };
  }

  const base = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(fbConfig.projectId)}/databases/${encodeURIComponent(fbConfig.firestoreDatabaseId)}/documents`;
  const keyParam = `key=${encodeURIComponent(fbConfig.apiKey)}`;

  const [prodRes, setRes, faqRes] = await Promise.allSettled([
    fetch(`${base}/products/main?${keyParam}`),
    fetch(`${base}/settings/site?${keyParam}`),
    fetch(`${base}/faqs?pageSize=30&${keyParam}`)
  ]);

  let product: Record<string, unknown> | null = ramCache?.product ?? null;
  if (prodRes.status === 'fulfilled' && prodRes.value.ok) {
    const json = (await prodRes.value.json()) as { fields?: Record<string, Record<string, unknown>> };
    if (json.fields) product = decodeFirestoreDoc(json);
  }

  let settings: Record<string, unknown> | null = ramCache?.settings ?? null;
  if (setRes.status === 'fulfilled' && setRes.value.ok) {
    const json = (await setRes.value.json()) as { fields?: Record<string, Record<string, unknown>> };
    if (json.fields) settings = decodeFirestoreDoc(json);
  }

  let faqs: Array<Record<string, unknown>> | null = ramCache?.faqs ?? null;
  if (faqRes.status === 'fulfilled' && faqRes.value.ok) {
    const json = (await faqRes.value.json()) as {
      documents?: Array<{ name?: string; fields?: Record<string, Record<string, unknown>> }>;
    };
    if (Array.isArray(json.documents) && json.documents.length > 0) {
      faqs = json.documents
        .map((d): Record<string, unknown> => {
          const id = (d.name || '').split('/').pop() || '';
          return { id, ...decodeFirestoreDoc(d) };
        })
        .sort((a, b) => (Number(a.order) || 99) - (Number(b.order) || 99));
    }
  }

  const nextCache: StorefrontCache = {
    product,
    settings,
    faqs,
    cachedAt: Date.now()
  };
  ramCache = nextCache;
  return nextCache;
}

async function getCachedStorefront(force = false): Promise<StorefrontCache> {
  const now = Date.now();
  if (!force && ramCache && now - ramCache.cachedAt < CACHE_TTL_MS) {
    return ramCache;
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
    if (!user?.localId) return false;
    if (user.email === 'sohel901190@gmail.com' && user.emailVerified) return true;

    const adminUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(fbConfig.projectId)}/databases/${encodeURIComponent(fbConfig.firestoreDatabaseId)}/documents/admins/${encodeURIComponent(user.localId)}?key=${encodeURIComponent(fbConfig.apiKey)}`;
    const adminResp = await fetch(adminUrl, {
      headers: { Authorization: `Bearer ${idToken}` }
    });
    return adminResp.ok;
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

  // High-scale public catalog endpoint: serves from RAM cache with CDN edge headers
  app.get('/api/storefront', async (_req: Request, res: Response) => {
    try {
      const data = await getCachedStorefront(false);
      res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=300, stale-while-revalidate=600');
      res.json(data);
    } catch {
      res.status(503).json({ error: 'Storefront cache unavailable' });
    }
  });

  // Admin-triggered instant cache refresh after saving Product/Settings/FAQs
  app.post('/api/storefront/invalidate', async (req: Request, res: Response) => {
    const now = Date.now();
    if (now - lastInvalidateMs < 2000) {
      return res.json({ ok: true, throttled: true, cachedAt: ramCache?.cachedAt || now });
    }
    const isAuthorized = await verifyFirebaseBearerToken(req.headers.authorization);
    if (!isAuthorized) {
      return res.status(403).json({ error: 'Unauthorized' });
    }
    lastInvalidateMs = now;
    const refreshed = await getCachedStorefront(true);
    return res.json({ ok: true, cachedAt: refreshed.cachedAt });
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
          if (filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
          }
        }
      })
    );
    app.get('*', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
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
