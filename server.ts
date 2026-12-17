import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import type { Request, Response } from 'express';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const CACHE_TTL_MS = 10 * 60 * 1000; // 10m RAM cache: ~144 refreshes/day (~0.6% of free quota) while admin saves update cache instantly
const QUOTA_BACKOFF_MS = 60 * 1000; // 60s cooldown when Firestore returns 429 RESOURCE_EXHAUSTED
const SNAPSHOT_FILE = '/tmp/bostronir_storefront_snapshot.json';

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
  quotaExceeded?: boolean;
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
let quotaBackoffUntil = 0;

function loadSnapshotFromDisk(): StorefrontCache | null {
  try {
    if (fs.existsSync(SNAPSHOT_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf-8')) as StorefrontCache;
      if (parsed && (parsed.product || parsed.settings || (Array.isArray(parsed.faqs) && parsed.faqs.length > 0))) {
        return parsed;
      }
    }
  } catch {}
  return null;
}

function saveSnapshotToDisk(cache: StorefrontCache): void {
  try {
    if (cache.product || cache.settings || (Array.isArray(cache.faqs) && cache.faqs.length > 0)) {
      fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(cache), 'utf-8');
    }
  } catch {}
}

ramCache = loadSnapshotFromDisk();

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

  let hitQuota = false;

  let product: Record<string, unknown> | null = ramCache?.product ?? null;
  if (prodRes.status === 'fulfilled') {
    if (prodRes.value.ok) {
      const json = (await prodRes.value.json()) as { fields?: Record<string, Record<string, unknown>> };
      product = json.fields ? decodeFirestoreDoc(json) : null;
    } else if (prodRes.value.status === 404) {
      product = null;
    } else if (prodRes.value.status === 429) {
      hitQuota = true;
    }
  }

  let settings: Record<string, unknown> | null = ramCache?.settings ?? null;
  if (setRes.status === 'fulfilled') {
    if (setRes.value.ok) {
      const json = (await setRes.value.json()) as { fields?: Record<string, Record<string, unknown>> };
      settings = json.fields ? decodeFirestoreDoc(json) : null;
    } else if (setRes.value.status === 404) {
      settings = null;
    } else if (setRes.value.status === 429) {
      hitQuota = true;
    }
  }

  let faqs: Array<Record<string, unknown>> | null = ramCache?.faqs ?? null;
  if (faqRes.status === 'fulfilled') {
    if (faqRes.value.ok) {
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
    } else if (faqRes.value.status === 403) {
      // Fallback when deployed rules allow document get on faq1..faq6 but disallow collection list
      const fallbackGets = await Promise.allSettled(
        ['faq1', 'faq2', 'faq3', 'faq4', 'faq5', 'faq6'].map((fid) =>
          fetch(`${base}/faqs/${fid}?${keyParam}`, { cache: 'no-store' })
        )
      );
      const foundFaqs: Array<Record<string, unknown>> = [];
      let fallbackQuota = false;
      for (let i = 0; i < fallbackGets.length; i++) {
        const resItem = fallbackGets[i];
        if (resItem.status === 'fulfilled') {
          if (resItem.value.ok) {
            const docJson = (await resItem.value.json()) as { name?: string; fields?: Record<string, Record<string, unknown>> };
            if (docJson.fields) {
              foundFaqs.push({ id: `faq${i + 1}`, ...decodeFirestoreDoc(docJson) });
            }
          } else if (resItem.value.status === 429) {
            fallbackQuota = true;
          }
        }
      }
      if (fallbackQuota) {
        hitQuota = true;
      } else if (foundFaqs.length > 0) {
        faqs = foundFaqs.sort((a, b) => (Number(a.order) || 99) - (Number(b.order) || 99));
      }
    } else if (faqRes.value.status === 429) {
      hitQuota = true;
    }
  }

  if (hitQuota) {
    quotaBackoffUntil = now + QUOTA_BACKOFF_MS;
  }

  const nextCache: StorefrontCache = {
    product,
    settings,
    faqs,
    cachedAt: now,
    version: ramCache?.version ?? now,
    quotaExceeded: hitQuota
  };
  ramCache = nextCache;
  if (!hitQuota) {
    saveSnapshotToDisk(nextCache);
  }
  return nextCache;
}

async function getCachedStorefront(force = false): Promise<StorefrontCache> {
  const now = Date.now();
  if (now < quotaBackoffUntil && ramCache) {
    return ramCache;
  }
  if (!force && ramCache && now - ramCache.cachedAt < CACHE_TTL_MS) {
    return ramCache;
  }
  if (force) {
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

async function getFastInitialStorefront(maxWaitMs = 450): Promise<StorefrontCache | null> {
  const now = Date.now();
  if (ramCache) {
    if (now - ramCache.cachedAt >= CACHE_TTL_MS && !inflightRefresh) {
      getCachedStorefront(false).catch(() => {});
    }
    return ramCache;
  }
  try {
    return await Promise.race([
      getCachedStorefront(false),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), maxWaitMs))
    ]);
  } catch {
    return ramCache;
  }
}

function normalizeServerImgUrl(raw: unknown): string {
  const u = typeof raw === 'string' ? raw.trim() : '';
  if (!u || u.startsWith('data:') || u.length > 450) return '';
  const m = u.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:export=[^&]*&)?id=)([a-zA-Z0-9_-]+)/i);
  if (m) return `https://lh3.googleusercontent.com/d/${m[1]}`;
  return u;
}

function extractYouTubeVid(raw: unknown): string {
  const u = typeof raw === 'string' ? raw.trim() : '';
  if (!u || u.includes('dQw4w9WgXcQ')) return '';
  const m =
    u.match(/youtube\.com\/shorts\/([a-zA-Z0-9_-]{11})/) ||
    u.match(/[?&]v=([a-zA-Z0-9_-]{11})/) ||
    u.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/) ||
    u.match(/youtube\.com\/embed\/([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : '';
}

function escapeAttr(val: string): string {
  return val.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildInitialHeadInjection(data: StorefrontCache | null): string {
  if (!data || (!data.product && !data.settings && !data.faqs)) return '';
  const tags: string[] = [];
  const prod = data.product as { images?: Array<{ url?: string }>; youtubeUrl?: string } | null;
  const heroUrl = normalizeServerImgUrl(prod?.images?.[0]?.url);
  if (heroUrl) {
    tags.push(`<link rel="preload" as="image" href="${escapeAttr(heroUrl)}" fetchpriority="high" />`);
  }
  const ytId = extractYouTubeVid(prod?.youtubeUrl);
  if (ytId) {
    tags.push(`<link rel="preload" as="image" href="https://i.ytimg.com/vi/${escapeAttr(ytId)}/hqdefault.jpg" />`);
  }
  const safeJson = JSON.stringify({
    product: data.product,
    settings: data.settings,
    faqs: data.faqs,
    version: data.version
  })
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  tags.push(`<script>window.__INITIAL_STOREFRONT__=${safeJson};</script>`);
  return tags.join('\n  ');
}

async function startServer() {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // High-scale public catalog endpoint: served from server RAM cache with zero stale browser caching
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
    const body = (req.body && typeof req.body === 'object') ? req.body as {
      product?: Record<string, unknown> | null;
      settings?: Record<string, unknown> | null;
      faqs?: Array<Record<string, unknown>> | null;
    } : {};

    const now = Date.now();
    if (body.product || body.settings || Array.isArray(body.faqs)) {
      const nextCache: StorefrontCache = {
        product: body.product !== undefined ? body.product : (ramCache?.product ?? null),
        settings: body.settings !== undefined ? body.settings : (ramCache?.settings ?? null),
        faqs: Array.isArray(body.faqs) ? body.faqs : (ramCache?.faqs ?? null),
        cachedAt: now,
        version: now,
        quotaExceeded: false
      };
      ramCache = nextCache;
      saveSnapshotToDisk(nextCache);
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ ok: true, cachedAt: nextCache.cachedAt, version: nextCache.version });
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
    app.get(['/', '/index.html'], async (req: Request, res: Response, next) => {
      try {
        const rawHtml = fs.readFileSync(path.resolve(__dirname, 'index.html'), 'utf-8');
        const initial = await getFastInitialStorefront(450);
        const injection = buildInitialHeadInjection(initial);
        const injectedHtml = injection ? rawHtml.replace('</head>', `  ${injection}\n</head>`) : rawHtml;
        const transformed = await vite.transformIndexHtml(req.originalUrl, injectedHtml);
        res.status(200).set({
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache, max-age=0, must-revalidate'
        }).send(transformed);
      } catch (err) {
        next(err);
      }
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const distIndexPath = path.join(distDir, 'index.html');
    const distHtmlTemplate = fs.existsSync(distIndexPath) ? fs.readFileSync(distIndexPath, 'utf-8') : '';
    app.use(
      '/src/assets',
      express.static(path.join(distDir, 'src/assets'), {
        maxAge: '365d',
        immutable: true
      })
    );
    app.use(
      express.static(distDir, {
        index: false,
        maxAge: '1d',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('index.html') || filePath.endsWith('firebase-applet-config.json')) {
            res.setHeader('Cache-Control', 'no-cache, max-age=0, must-revalidate');
          }
        }
      })
    );
    app.get('*', async (_req: Request, res: Response) => {
      const initial = await getFastInitialStorefront(450);
      const injection = buildInitialHeadInjection(initial);
      const htmlOut = (injection && distHtmlTemplate)
        ? distHtmlTemplate.replace('</head>', `  ${injection}\n</head>`)
        : distHtmlTemplate;
      res.setHeader('Cache-Control', 'no-cache, max-age=0, must-revalidate');
      if (htmlOut) {
        res.status(200).type('html').send(htmlOut);
      } else {
        res.sendFile(distIndexPath);
      }
    });
  }

  // Warm cache silently on boot
  getCachedStorefront(true).catch(() => {});

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
