/**
 * HentaiStream Edge Addon - Cloudflare Worker (Standalone)
 * 
 * COMPLETE Cloudflare-only solution - NO RENDER NEEDED!
 * 
 * This single worker handles:
 * - Manifest, catalog, meta (from GitHub data)
 * - Live stream scraping (inline scraper logic)
 * - Configure page (from GitHub)
 * 
 * Database updates done via GitHub Actions (scripts/build-database.js)
 */

// ============================================================================
// CONFIGURATION
// ============================================================================

const GITHUB_BASE = 'https://raw.githubusercontent.com/Zen0-99/hentaistream-addon/master';
const GITHUB_URLS = {
  manifest: `${GITHUB_BASE}/data/manifest.json`,
  catalog: `${GITHUB_BASE}/data/catalog.json`,
  filterOptions: `${GITHUB_BASE}/data/filter-options.json`,
  logo: `${GITHUB_BASE}/data/logo.png`,
  configure: `${GITHUB_BASE}/public/configure.html`
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0'
];

// Genre synonyms - map variations to canonical name for filtering
// This allows manifest to show "3D (1737)" while database has "3D Hentai", "3D Works", etc.
const GENRE_SYNONYMS = {
  // 3D variants -> '3d'
  '3d hentai': '3d',
  '3d works': '3d',
  '3dcg': '3d',
  '3d anime main shop': '3d',
  'affect3d': '3d',
  '3dmovie': '3d',
  'artcg3d': '3d',
  "kn's 3d room": '3d',
  'dodoro3d': '3d',
  'loiter manpuku3d': '3d',
  'stargate3d': '3d',
  'umemaro 3d': '3d',
  'tech3d': '3d',
  'tensun3d': '3d',
  'tech 3d': '3d',
  'tkhm3d': '3d',
  'doujin3aries': '3d',
  'guilty3d': '3d',
  'heralces 3dx': '3d',
  'mako-3d': '3d',
  // Other synonyms
  'blow job': 'blowjob',
  'boob job': 'paizuri',
  'tits fuck': 'paizuri',
  'cream pie': 'creampie',
  'foot job': 'footjob',
  'hand job': 'handjob',
  'rim job': 'rimjob',
  'school girl': 'schoolgirl',
  'school girls': 'schoolgirl',
  'female students': 'schoolgirl',
  'virgins': 'virgin',
  'nurses': 'nurse',
  'tentacle': 'tentacles',
  'tentac': 'tentacles',
  'oral': 'oral sex',
  'big tits': 'big boobs',
  'large breasts': 'big boobs',
  'big bust': 'big boobs',
  'oppai': 'big boobs',
  'group': 'group sex',
  'young': 'loli',
  'shoutacon': 'shota',
  'forced': 'rape'
};

// In-memory cache for this worker instance
let cache = {
  manifest: null,
  manifestTime: 0,
  catalog: null,
  catalogTime: 0,
  filterOptions: null,
  filterOptionsTime: 0
};
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// ============================================================================
// MAIN HANDLER
// ============================================================================

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }
    
    try {
      const { config, cleanPath } = parseConfigFromPath(path);
      
      // Route requests
      if (cleanPath === '/' || cleanPath === '') {
        return Response.redirect(`${url.origin}/configure`, 302);
      }
      
      if (cleanPath === '/manifest.json') {
        return await handleManifest(config, url.origin);
      }
      
      if (cleanPath === '/configure') {
        return await handleConfigure();
      }
      
      if (cleanPath === '/logo.png') {
        return await handleLogo();
      }
      
      if (cleanPath === '/api/options') {
        return await handleApiOptions();
      }
      
      // Proxy endpoint for incremental database updates (GitHub Actions)
      // Usage: /api/proxy?url=https://hentaimama.io/new-monthly-hentai/
      if (cleanPath === '/api/proxy') {
        const targetUrl = url.searchParams.get('url');
        if (!targetUrl) {
          return jsonResponse({ error: 'Missing url parameter' }, 400);
        }
        return await handleProxy(targetUrl);
      }
      
      // Debug endpoint to test genre matching
      if (cleanPath === '/api/debug/genre') {
        const genre = url.searchParams.get('genre') || '3D';
        const catalogData = await fetchGitHub('catalog', GITHUB_URLS.catalog);
        const series = Array.isArray(catalogData) ? catalogData : 
                      (catalogData.catalog || catalogData.series || []);
        
        const matches = series.filter(s => seriesMatchesGenre(s, genre));
        const sampleGenres = matches.slice(0, 5).flatMap(s => s.genres || []).slice(0, 20);
        
        return jsonResponse({
          totalInCatalog: series.length,
          genreFilter: genre,
          normalizedFilter: normalizeGenre(genre),
          matchingItems: matches.length,
          sampleGenres: sampleGenres
        });
      }
      
      // Debug endpoint to test full catalog filtering
      if (cleanPath === '/api/debug/catalog') {
        const genre = url.searchParams.get('genre') || '3D';
        const catalogId = url.searchParams.get('catalog') || 'hentai-top-rated';
        
        const catalogData = await fetchGitHub('catalog', GITHUB_URLS.catalog);
        let series = Array.isArray(catalogData) ? catalogData : 
                    (catalogData.catalog || catalogData.series || []);
        
        const extra = { genre: genre };
        const filtered = filterByCatalog(series, catalogId, extra);
        
        return jsonResponse({
          totalInCatalog: series.length,
          catalogId: catalogId,
          genreFilter: genre,
          filteredCount: filtered.length,
          firstFewNames: filtered.slice(0, 5).map(s => s.name),
          lastFewNames: filtered.slice(-5).map(s => s.name)
        });
      }
      
      if (cleanPath.startsWith('/catalog/')) {
        return await handleCatalog(cleanPath, config);
      }
      
      if (cleanPath.startsWith('/meta/')) {
        return await handleMeta(cleanPath);
      }
      
      if (cleanPath.startsWith('/stream/')) {
        return await handleStream(cleanPath, url.origin);
      }
      
      // Video proxy endpoint for HentaiSea (IP-restricted videos)
      // This fetches fresh auth and proxies the video so users can play it
      if (cleanPath === '/video-proxy') {
        const jwplayerUrl = url.searchParams.get('jwplayer');
        const episodeSlug = url.searchParams.get('episode');
        if (!jwplayerUrl && !episodeSlug) {
          return new Response('Missing jwplayer or episode parameter', { status: 400, headers: CORS_HEADERS });
        }
        return await handleVideoProxy(request, jwplayerUrl, episodeSlug);
      }
      
      return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
      
    } catch (error) {
      console.error('Worker error:', error);
      return jsonResponse({ error: error.message }, 500);
    }
  }
};

// ============================================================================
// ROUTE HANDLERS
// ============================================================================

function parseConfigFromPath(path) {
  const configMatch = path.match(/^\/([^/]+)\/(manifest\.json|configure|catalog\/|meta\/|stream\/)/);
  if (configMatch && configMatch[1] && !['manifest.json', 'configure', 'catalog', 'meta', 'stream', 'logo.png', 'api'].includes(configMatch[1])) {
    const configStr = decodeURIComponent(configMatch[1]);
    const config = {
      blacklistGenres: [],
      blacklistStudios: [],
      showCounts: true
    };
    
    configStr.split('&').forEach(part => {
      const [key, value] = part.split('=');
      if (key === 'bg' && value) config.blacklistGenres = value.split(',').map(s => s.trim().toLowerCase());
      if (key === 'bs' && value) config.blacklistStudios = value.split(',').map(s => s.trim().toLowerCase());
      if (key === 'showCounts') config.showCounts = value !== '0';
    });
    
    const cleanPath = path.replace(`/${configMatch[1]}`, '');
    return { config, cleanPath };
  }
  
  return { config: { blacklistGenres: [], blacklistStudios: [], showCounts: true }, cleanPath: path };
}

async function fetchGitHub(key, url) {
  const now = Date.now();
  if (cache[key] && (now - cache[`${key}Time`]) < CACHE_TTL) {
    return cache[key];
  }
  
  const bustUrl = `${url}?_t=${Math.floor(now / 300000)}`;
  
  const response = await fetch(bustUrl, {
    headers: { 
      'User-Agent': 'HentaiStream-Edge-Worker',
      'Cache-Control': 'no-cache'
    }
  });
  
  if (!response.ok) {
    throw new Error(`Failed to fetch ${key}: ${response.status}`);
  }
  
  let text = await response.text();
  text = text.replace(/^\uFEFF/, '');
  
  const data = JSON.parse(text);
  cache[key] = data;
  cache[`${key}Time`] = now;
  return data;
}

async function handleManifest(config, origin) {
  const manifest = await fetchGitHub('manifest', GITHUB_URLS.manifest);
  
  const edgeManifest = JSON.parse(JSON.stringify(manifest));
  edgeManifest.logo = `${origin}/logo.png`;
  edgeManifest.background = `${origin}/logo.png`;
  
  if (!config.showCounts && edgeManifest.catalogs) {
    edgeManifest.catalogs = edgeManifest.catalogs.map(cat => {
      if (cat.extra) {
        cat.extra = cat.extra.map(extra => {
          if (extra.options) {
            extra.options = extra.options.map(opt => opt.replace(/\s*\(\d+\)$/, ''));
          }
          return extra;
        });
      }
      return cat;
    });
  }
  
  return jsonResponse(edgeManifest);
}

async function handleConfigure() {
  const response = await fetch(GITHUB_URLS.configure, {
    headers: { 'User-Agent': 'HentaiStream-Edge-Worker' },
    cf: { cacheTtl: 3600, cacheEverything: true }
  });
  
  if (!response.ok) {
    return new Response('Configure page not found', { status: 404, headers: CORS_HEADERS });
  }
  
  const html = await response.text();
  
  return new Response(html, {
    headers: { ...CORS_HEADERS, 'Content-Type': 'text/html; charset=utf-8' }
  });
}

async function handleLogo() {
  const response = await fetch(GITHUB_URLS.logo, {
    headers: { 'User-Agent': 'HentaiStream-Edge-Worker' },
    cf: { cacheTtl: 86400, cacheEverything: true }
  });
  
  if (!response.ok) {
    return new Response('Logo not found', { status: 404, headers: CORS_HEADERS });
  }
  
  return new Response(response.body, {
    headers: { ...CORS_HEADERS, 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }
  });
}

async function handleApiOptions() {
  const filterOptions = await fetchGitHub('filterOptions', GITHUB_URLS.filterOptions);
  
  return jsonResponse({
    genres: filterOptions?.genres?.withCounts || [],
    studios: filterOptions?.studios?.withCounts || []
  });
}

async function handleCatalog(path, config) {
  const match = path.match(/\/catalog\/([^/]+)\/([^/]+)(?:\/(.+))?\.json/);
  if (!match) {
    return jsonResponse({ metas: [] });
  }
  
  const [, type, catalogId, extraStr] = match;
  const extra = parseExtra(extraStr);
  
  const catalogData = await fetchGitHub('catalog', GITHUB_URLS.catalog);
  
  let series = Array.isArray(catalogData) ? catalogData : 
               (catalogData.catalog || catalogData.series || []);
  
  // Apply blacklist filters
  if (config.blacklistGenres.length > 0) {
    series = series.filter(s => {
      const genres = (s.genres || []).map(g => g.toLowerCase());
      return !config.blacklistGenres.some(bg => genres.includes(bg));
    });
  }
  
  if (config.blacklistStudios.length > 0) {
    series = series.filter(s => {
      const studio = (s.studio || '').toLowerCase();
      return !config.blacklistStudios.some(bs => studio.includes(bs));
    });
  }
  
  let filtered = filterByCatalog(series, catalogId, extra);
  
  const skip = parseInt(extra.skip) || 0;
  const limit = 100;
  const page = filtered.slice(skip, skip + limit);
  
  const metas = page.map(s => formatMeta(s));
  
  return jsonResponse({ metas });
}

/**
 * Normalize a genre name using synonym mapping
 * "3D Hentai" -> "3d", "Big Tits" -> "big boobs", etc.
 */
function normalizeGenre(genre) {
  const lower = genre.toLowerCase().trim();
  return GENRE_SYNONYMS[lower] || lower;
}

/**
 * Check if a series matches a genre filter (with synonym support)
 * e.g., filter "3D" should match series with "3D Hentai", "3D Works", etc.
 */
function seriesMatchesGenre(series, filterGenre) {
  const normalizedFilter = normalizeGenre(filterGenre);
  return (series.genres || []).some(g => normalizeGenre(g) === normalizedFilter);
}

function filterByCatalog(series, catalogId, extra) {
  let filtered = [...series];
  const genre = extra.genre;
  
  switch (catalogId) {
    case 'hentai-top-rated':
      if (genre) {
        const genreLower = genre.toLowerCase().replace(/\s*\(\d+\)$/, '');
        filtered = filtered.filter(s => seriesMatchesGenre(s, genreLower));
      }
      filtered.sort((a, b) => (b.rating || 0) - (a.rating || 0));
      break;
      
    case 'hentai-monthly':
      if (genre) {
        const periodKey = genre.toLowerCase().replace(/\s*\(\d+\)$/, '');
        
        if (periodKey !== 'none') {
          const now = Date.now();
          const periods = {
            'this week': 7 * 24 * 60 * 60 * 1000,
            'this month': 30 * 24 * 60 * 60 * 1000,
            '3 months': 90 * 24 * 60 * 60 * 1000,
            'this year': 365 * 24 * 60 * 60 * 1000
          };
          const periodMs = periods[periodKey] || periods['this month'];
          
          filtered = filtered.filter(s => {
            const dateStr = s.lastUpdated || s.releaseDate;
            if (!dateStr) return false;
            const itemDate = new Date(dateStr).getTime();
            if (isNaN(itemDate)) return false;
            return (now - itemDate) <= periodMs;
          });
        }
      }
      filtered.sort((a, b) => {
        const dateA = a.lastUpdated ? new Date(a.lastUpdated).getTime() : 0;
        const dateB = b.lastUpdated ? new Date(b.lastUpdated).getTime() : 0;
        return dateB - dateA;
      });
      break;
      
    case 'hentai-studios':
      if (genre) {
        const studioLower = genre.toLowerCase().replace(/\s*\(\d+\)$/, '');
        filtered = filtered.filter(s => 
          (s.studio || '').toLowerCase() === studioLower
        );
      }
      filtered.sort((a, b) => (b.rating || 0) - (a.rating || 0));
      break;
      
    case 'hentai-years':
      if (genre) {
        const year = genre.replace(/\s*\(\d+\)$/, '');
        filtered = filtered.filter(s => {
          const itemYear = s.year || s.releaseInfo || 
            (s.lastUpdated ? new Date(s.lastUpdated).getFullYear().toString() : '');
          return itemYear.toString() === year;
        });
      }
      filtered.sort((a, b) => {
        const dateA = a.lastUpdated ? new Date(a.lastUpdated).getTime() : 0;
        const dateB = b.lastUpdated ? new Date(b.lastUpdated).getTime() : 0;
        return dateB - dateA;
      });
      break;
      
    case 'hentai-all':
      if (genre) {
        const genreLower = genre.toLowerCase().replace(/\s*\(\d+\)$/, '');
        filtered = filtered.filter(s => seriesMatchesGenre(s, genreLower));
      }
      filtered.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
      break;
      
    case 'hentai-search':
      if (extra.search) {
        const query = extra.search.toLowerCase();
        filtered = filtered.filter(s => 
          (s.name || '').toLowerCase().includes(query) ||
          (s.description || '').toLowerCase().includes(query)
        );
      }
      break;
      
    default:
      filtered.sort((a, b) => (b.rating || 0) - (a.rating || 0));
  }
  
  return filtered;
}

async function handleMeta(path) {
  const match = path.match(/\/meta\/([^/]+)\/([^/]+)\.json/);
  if (!match) {
    return jsonResponse({ meta: null });
  }
  
  const [, type, id] = match;
  
  const catalogData = await fetchGitHub('catalog', GITHUB_URLS.catalog);
  const series = Array.isArray(catalogData) ? catalogData : 
                 (catalogData.catalog || catalogData.series || []);
  
  const item = series.find(s => s.id === id);
  if (!item) {
    return jsonResponse({ meta: null });
  }
  
  const meta = formatFullMeta(item);
  
  return jsonResponse({ meta });
}

// ============================================================================
// STREAM HANDLER - INLINE SCRAPERS (Multi-Provider Aggregation)
// ============================================================================

async function handleStream(path, workerOrigin = '') {
  const match = path.match(/\/stream\/([^/]+)\/([^/]+)\.json/);
  if (!match) {
    return jsonResponse({ streams: [] });
  }
  
  const [, type, id] = match;
  
  // Extract series ID and episode info from episode ID
  // Format: {provider}-{series-slug}-episode-{num}
  const episodeMatch = id.match(/^([a-z]+)-(.+)-episode-(\d+)$/);
  if (!episodeMatch) {
    return jsonResponse({ streams: [] });
  }
  
  const [, primaryProvider, seriesSlug, episodeNum] = episodeMatch;
  
  // Load catalog to find series metadata with ALL providers
  const catalogData = await fetchGitHub('catalog', GITHUB_URLS.catalog);
  const series = Array.isArray(catalogData) ? catalogData : 
                 (catalogData.catalog || catalogData.series || []);
  
  // Find the series by checking if any provider slug matches
  const seriesItem = series.find(s => {
    if (!s.providers || !s.providerSlugs) return false;
    return s.providers.some(p => {
      const slug = s.providerSlugs[p];
      return slug === seriesSlug || s.id === `${primaryProvider}-${seriesSlug}`;
    });
  });
  
  // If no series found or no providers, fall back to single provider + Sukebei
  if (!seriesItem || !seriesItem.providers || seriesItem.providers.length === 0) {
    console.log(`[Stream] No multi-provider data found, using primary: ${primaryProvider}`);
    let singleStreams = [];
    if (primaryProvider === 'hmm') {
      singleStreams = (await (await getHentaiMamaStreams(id)).json()).streams || [];
    } else if (primaryProvider === 'hse') {
      singleStreams = (await (await getHentaiSeaStreams(id, workerOrigin)).json()).streams || [];
    } else if (primaryProvider === 'htv') {
      singleStreams = (await (await getHentaiTVStreams(id)).json()).streams || [];
    } else if (primaryProvider === 'hni') {
      singleStreams = (await (await getHentainiStreams(id)).json()).streams || [];
    }

    try {
      const fallbackTitle = seriesSlug.replace(/-/g, ' ');
      const sukebeiStreams = await getSukebeiStreams(fallbackTitle, episodeNum);
      if (sukebeiStreams.length > 0) {
        singleStreams.push(...sukebeiStreams);
      }
    } catch (err) {
      console.log(`[Stream] sukebei fallback failed: ${err.message}`);
    }

    return jsonResponse({ streams: singleStreams });
  }
  
  // Fetch streams from ALL available providers
  console.log(`[Stream] Found ${seriesItem.providers.length} providers: ${seriesItem.providers.join(', ')}`);
  
  const allStreams = [];
  
  for (const provider of seriesItem.providers) {
    const providerSlug = seriesItem.providerSlugs[provider];
    if (!providerSlug) continue;

    const episodeId = `${provider}-${providerSlug}-episode-${episodeNum}`;

    try {
      let providerStreams = [];

      if (provider === 'hmm') {
        const response = await getHentaiMamaStreams(episodeId);
        const data = await response.json();
        providerStreams = data.streams || [];
      } else if (provider === 'hse') {
        const response = await getHentaiSeaStreams(episodeId, workerOrigin);
        const data = await response.json();
        providerStreams = data.streams || [];
      } else if (provider === 'htv') {
        const response = await getHentaiTVStreams(episodeId);
        const data = await response.json();
        providerStreams = data.streams || [];
      } else if (provider === 'hni') {
        const response = await getHentainiStreams(episodeId);
        const data = await response.json();
        providerStreams = data.streams || [];
      }

      console.log(`[Stream] ${provider}: Found ${providerStreams.length} streams`);
      allStreams.push(...providerStreams);
    } catch (err) {
      console.log(`[Stream] ${provider} failed: ${err.message}`);
    }
  }

  // Fallback: query Hentaini using seriesSlug + episodeNum even if catalog.json omits hni
  const hasHniStream = allStreams.some((s) => s.name && s.name.toLowerCase().includes('hentaini'));
  if (!hasHniStream) {
    try {
      const hniSlug = seriesItem?.providerSlugs?.hni || seriesSlug;
      const hniEpisodeId = `hni-${hniSlug}-episode-${episodeNum}`;
      const hniResponse = await getHentainiStreams(hniEpisodeId);
      const hniData = await hniResponse.json();
      if (Array.isArray(hniData.streams) && hniData.streams.length > 0) {
        allStreams.push(...hniData.streams);
      }
    } catch (err) {
      console.log(`[Stream] hni fallback failed: ${err.message}`);
    }
  }

  // Append Sukebei RSS torrent streams using catalog seriesItem.name or seriesSlug
  try {
    const searchTitle = seriesItem?.name || seriesSlug.replace(/-/g, ' ');
    const sukebeiStreams = await getSukebeiStreams(searchTitle, episodeNum);
    if (sukebeiStreams.length > 0) {
      allStreams.push(...sukebeiStreams);
    }
  } catch (err) {
    console.log(`[Stream] sukebei failed: ${err.message}`);
  }

  console.log(`[Stream] Total streams from all providers: ${allStreams.length}`);

  return jsonResponse({ streams: allStreams });
}

// ============================================================================
// HENTAIMAMA SCRAPER
// ============================================================================

async function getHentaiMamaStreams(episodeId) {
  try {
    const cleanId = episodeId.replace('hmm-', '');
    const pageUrl = `https://hentaimama.io/episodes/${cleanId}`;
    
    console.log(`[HentaiMama] Fetching streams for: ${cleanId}`);
    
    const pageResponse = await fetch(pageUrl, {
      headers: {
        'User-Agent': getRandomUserAgent(),
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });
    
    if (!pageResponse.ok) {
      if (pageResponse.status === 404) {
        return jsonResponse({ streams: [] });
      }
      throw new Error(`Page fetch failed: ${pageResponse.status}`);
    }
    
    const html = await pageResponse.text();
    
    // Check RAW status
    const seriesSlug = cleanId.replace(/-episode-\d+$/, '');
    let isRaw = false;
    
    try {
      const seriesPageUrl = `https://hentaimama.io/tvshows/${seriesSlug}/`;
      const seriesResponse = await fetch(seriesPageUrl, {
        headers: { 'User-Agent': getRandomUserAgent() }
      });
      
      if (seriesResponse.ok) {
        const seriesHtml = await seriesResponse.text();
        const episodeRegex = new RegExp(`episodes/${cleanId}[^"]*"[^>]*>[\\s\\S]*?status-raw`, 'i');
        isRaw = episodeRegex.test(seriesHtml);
      }
    } catch (e) {
      console.log(`[HentaiMama] Could not check RAW status: ${e.message}`);
    }
    
    // Look for AJAX parameters
    const actionMatch = html.match(/action:\s*['"]([^'"]+)['"]/);
    const aMatch = html.match(/a:\s*['"]?(\d+)['"]?/);
    
    let streams = [];
    
    if (actionMatch && aMatch) {
      console.log(`[HentaiMama] Found AJAX: action=${actionMatch[1]}, a=${aMatch[1]}`);
      
      const formData = new URLSearchParams({
        action: actionMatch[1],
        a: aMatch[1]
      });
      
      const ajaxResponse = await fetch('https://hentaimama.io/wp-admin/admin-ajax.php', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': getRandomUserAgent(),
          'Referer': pageUrl
        },
        body: formData.toString()
      });
      
      if (ajaxResponse.ok) {
        let ajaxData;
        try {
          ajaxData = await ajaxResponse.json();
        } catch {
          ajaxData = null;
        }
        
        if (Array.isArray(ajaxData)) {
          console.log(`[HentaiMama] Got ${ajaxData.length} player iframes`);
          
          for (const iframeHtml of ajaxData) {
            const srcMatch = iframeHtml.match(/src=["']([^"']+)["']/);
            if (srcMatch) {
              try {
                console.log(`[HentaiMama] Fetching iframe: ${srcMatch[1]}`);
                const iframeResponse = await fetch(srcMatch[1], {
                  headers: {
                    'User-Agent': getRandomUserAgent(),
                    'Referer': pageUrl
                  }
                });
                
                if (iframeResponse.ok) {
                  const iframeContent = await iframeResponse.text();
                  const sources = extractVideoSources(iframeContent);
                  if (sources.length > 0) {
                    streams = sources;
                    break;
                  }
                }
              } catch (e) {
                console.log(`[HentaiMama] Iframe fetch error: ${e.message}`);
              }
            }
          }
        }
      }
    }
    
    if (streams.length === 0) {
      streams = extractVideoSources(html);
    }
    
    const formattedStreams = streams.map(s => ({
      name: `HentaiMama${isRaw ? ' - RAW' : ''}`,
      title: `${s.quality || 'HD'}${isRaw ? ' (No Subs)' : ''}`,
      url: s.file || s.url,
      behaviorHints: { notWebReady: false }
    }));
    
    console.log(`[HentaiMama] Found ${formattedStreams.length} streams${isRaw ? ' (RAW)' : ''}`);
    
    return jsonResponse({ streams: formattedStreams });
    
  } catch (error) {
    console.error(`[HentaiMama] Error: ${error.message}`);
    return jsonResponse({ streams: [], error: error.message });
  }
}

// ============================================================================
// HENTAISEA SCRAPER (PATCHED)
// ============================================================================

async function getHentaiSeaStreams(episodeId, workerOrigin = '') {
  try {
    const episodeSlug = episodeId.replace('hse-', '');
    const urlsToTry = [
      `https://hentaisea.com/video/${episodeSlug}`,
      `https://hentaisea.com/episodes/${episodeSlug}/`
    ];

    let html = null;
    let pageUrl = urlsToTry[0];

    console.log(`[HentaiSea] Fetching streams for: ${episodeSlug}`);

    for (const candidateUrl of urlsToTry) {
      const pageResponse = await fetch(candidateUrl, {
        headers: {
          'User-Agent': getRandomUserAgent(),
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          'Referer': 'https://hentaisea.com/online-stream/'
        },
        redirect: 'follow'
      });

      if (pageResponse.ok) {
        html = await pageResponse.text();
        pageUrl = candidateUrl;
        break;
      }

      if (pageResponse.status !== 404) {
        throw new Error(`Page fetch failed: ${pageResponse.status}`);
      }
    }

    if (!html) {
      return jsonResponse({ streams: [] });
    }

    const directMedia = [
      ...new Set(
        [...html.matchAll(/https?:\/\/[^"'\\\s<>]+?\.(?:mp4|m3u8)(?:[^"'\\\s<>]*)/gi)].map((m) =>
          m[0].replace(/\\\//g, '/')
        )
      )
    ].filter((u) => !u.includes('thumbnail') && !u.includes('poster'));

    const streams = directMedia.map((mediaUrl, idx) => ({
      name: 'HentaiSea',
      title: directMedia.length > 1 ? `HD Stream ${idx + 1}` : 'HD',
      url: mediaUrl,
      behaviorHints: {
        notWebReady: mediaUrl.includes('.m3u8') || false,
        proxyHeaders: {
          request: { Referer: pageUrl }
        }
      }
    }));

    console.log(`[HentaiSea] Found ${streams.length} streams`);

    return jsonResponse({ streams });
  } catch (error) {
    console.error(`[HentaiSea] Error: ${error.message}`);
    return jsonResponse({ streams: [], error: error.message });
  }
}

// ============================================================================
// HENTAITV SCRAPER (PATCHED)
// ============================================================================

const HTV_PLUS_PATTERNS = [
  { from: /^1ldk-jk-/i, to: '1ldk-+-jk-' }
];
const HTV_REMOVABLE_PREFIXES = ['ova-', 'ona-', 'special-'];

function decodeB64UrlSafe(str) {
  const clean = decodeURIComponent(str).replace(/-/g, '+').replace(/_/g, '/');
  const pad = clean.length % 4 === 0 ? '' : '='.repeat(4 - (clean.length % 4));
  return atob(clean + pad);
}

async function getHentaiTVStreams(episodeId) {
  try {
    let slug = episodeId.replace('htv-', '');
    const ua = getRandomUserAgent();
    console.log(`[HentaiTV] Fetching streams for: ${slug}`);

    const urlsToTry = [
      `https://hentai.tv/hentai/${slug}`,
      `https://hentai.tv/hentai/${slug}/?inter=1`
    ];

    let html = null;
    for (const candidateUrl of urlsToTry) {
      const response = await fetch(candidateUrl, {
        headers: {
          'User-Agent': ua,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          'Cookie': 'inter=1',
          'Referer': 'https://hentai.tv/'
        },
        redirect: 'follow'
      });

      if (response.ok) {
        html = await response.text();
        break;
      }
      if (response.status !== 404) {
        throw new Error(`Page fetch failed: ${response.status}`);
      }
    }

    if (!html) {
      return jsonResponse({ streams: [] });
    }

    const streams = [];

    // Scope to the main episode player first so we don't pick related/recommended videos
    const mainIframeMatch =
      html.match(/<iframe[^>]+src=["'](https?:\/\/nhplayer\.com\/v\/[^"']+)["']/i) ||
      html.match(/"embedUrl"\s*:\s*"(https?:\\\/\\\/nhplayer\.com\\\/v\\\/[^"]+)"/i) ||
      html.match(/https?:\/\/nhplayer\.com\/v\/[a-zA-Z0-9_-]+\/?/);

    if (mainIframeMatch) {
      const playerPageUrl = (mainIframeMatch[1] || mainIframeMatch[0]).replace(/\\\//g, '/');
      console.log(`[HentaiTV] Fetching player page: ${playerPageUrl}`);

      try {
        const nhResponse = await fetch(playerPageUrl, {
          headers: {
            'User-Agent': ua,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
            'Referer': 'https://hentai.tv/'
          },
          redirect: 'follow'
        });

        if (nhResponse.ok) {
          const nhHtml = await nhResponse.text();
          const dataIdMatch = nhHtml.match(/data-id=["']([^"']+)["']/i);

          if (dataIdMatch) {
            const dataId = dataIdMatch[1].replace(/&amp;/g, '&');
            const vidMatch = dataId.match(/[?&]vid=([^&]+)/i);

            if (vidMatch) {
              try {
                const decodedVid = decodeB64UrlSafe(vidMatch[1]);
                const candidateUrl = decodedVid.split('|')[0].trim();
                if (/^https?:\/\/.+/i.test(candidateUrl)) {
                  streams.push({
                    url: candidateUrl,
                    title: 'HentaiTV HD'
                  });
                }
              } catch (e) {
                console.log(`[HentaiTV] Failed decoding vid: ${e.message}`);
              }
            }

            // Fallback: follow player.php if vid wasn't present
            if (streams.length === 0) {
              const playerUrl = new URL(dataId, 'https://nhplayer.com').toString();
              const playerResp = await fetch(playerUrl, {
                headers: { 'User-Agent': ua, 'Referer': playerPageUrl }
              });
              if (playerResp.ok) {
                const playerHtml = await playerResp.text();
                const fileMatch = playerHtml.match(/file\s*:\s*["']([^"']+)["']/) ||
                                  playerHtml.match(/https?:\/\/[^"'\s\\]+?\.(?:mp4|m3u8)(?:[^"'\s\\]*)/i);
                if (fileMatch) {
                  streams.push({
                    url: (fileMatch[1] || fileMatch[0]).replace(/\\\//g, '/'),
                    title: 'HentaiTV HD'
                  });
                }
              }
            }
          }

          // Fallback: direct .mp4/.m3u8 in nhplayer HTML
          if (streams.length === 0) {
            const directMatch = nhHtml.match(/https?:\/\/[^"'\s\\]+?\.(?:mp4|m3u8)(?:[^"'\s\\]*)/i);
            if (directMatch) {
              streams.push({
                url: directMatch[0].replace(/\\\//g, '/'),
                title: 'HentaiTV HD'
              });
            }
          }
        } else {
          console.log(`[HentaiTV] nhplayer HTTP ${nhResponse.status}`);
        }
      } catch (e) {
        console.log(`[HentaiTV] nhplayer fetch failed: ${e.message}`);
      }
    }

    if (streams.length === 0) {
      const sources = extractVideoSources(html);
      streams.push(...sources.map(s => ({ url: s.file || s.url, title: s.quality || 'HentaiTV MP4' })));
    }

    // Fallback: try direct CDN URL with proper User-Agent
    if (streams.length === 0) {
      const videoSlugVariations = generateHtvVideoSlugVariations(slug);
      for (const videoSlug of videoSlugVariations) {
        const videoUrl = `https://r2.1hanime.com/${videoSlug}.mp4`;
        try {
          const headResponse = await fetch(videoUrl, {
            method: 'HEAD',
            headers: {
              'User-Agent': ua,
              'Referer': 'https://nhplayer.com/'
            }
          });

          if (headResponse.ok) {
            streams.push({ url: videoUrl, title: 'HentaiTV MP4' });
            console.log(`[HentaiTV] Direct URL works!`);
            break;
          }
        } catch {}
      }
    }

    const formattedStreams = streams
      .filter(s => s.url)
      .map(s => ({
        name: 'HentaiTV',
        title: s.title || 'HD',
        url: s.url,
        behaviorHints: {
          notWebReady: s.url?.includes('.m3u8') || false,
          proxyHeaders: {
            request: { 'Referer': 'https://nhplayer.com/' }
          }
        }
      }));

    console.log(`[HentaiTV] Found ${formattedStreams.length} streams`);

    return jsonResponse({ streams: formattedStreams });

  } catch (error) {
    console.error(`[HentaiTV] Error: ${error.message}`);
    return jsonResponse({ streams: [], error: error.message });
  }
}

function generateHtvVideoSlugVariations(episodeSlug) {
  const baseSlug = episodeSlug.replace(/-episode-(\d+)$/, '-$1');
  const variations = [baseSlug];
  
  for (const prefix of HTV_REMOVABLE_PREFIXES) {
    if (baseSlug.toLowerCase().startsWith(prefix)) {
      const withoutPrefix = baseSlug.substring(prefix.length);
      variations.unshift(withoutPrefix);
    }
  }
  
  for (const pattern of HTV_PLUS_PATTERNS) {
    if (pattern.from.test(baseSlug)) {
      const plusSlug = baseSlug.replace(pattern.from, pattern.to);
      variations.unshift(plusSlug);
    }
  }
  
  const altSlug = episodeSlug.replace(/-episode-/, '-');
  if (!variations.includes(altSlug)) {
    variations.push(altSlug);
  }
  
  return variations;
}

// ============================================================================
// HENTAINI SCRAPER (PATCHED)
// ============================================================================

async function getHentainiStreams(episodeId) {
  try {
    const cleanId = episodeId.replace('hni-', '');
    const epMatch = cleanId.match(/^(.+)-episode-(\d+)$/);
    const seriesSlug = epMatch ? epMatch[1] : cleanId;
    const episodeNum = epMatch ? epMatch[2] : null;
    const ua = getRandomUserAgent();

    console.log(`[Hentaini] Fetching streams for: ${cleanId}`);

    const urlsToTry = episodeNum
      ? [
          `https://hentaini.com/h/${seriesSlug}/${episodeNum}`,
          `https://hentaini.com/h/${cleanId}`
        ]
      : [`https://hentaini.com/h/${cleanId}`];

    let html = null;
    let pageUrl = urlsToTry[0];

    for (const candidateUrl of urlsToTry) {
      const response = await fetch(candidateUrl, {
        headers: {
          'User-Agent': ua,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          'Referer': 'https://hentaini.com/'
        },
        redirect: 'follow'
      });

      if (response.ok) {
        html = await response.text();
        pageUrl = response.url || candidateUrl;
        break;
      }

      if (response.status !== 404) {
        throw new Error(`Page fetch failed: ${response.status}`);
      }
    }

    if (!html) {
      return jsonResponse({ streams: [] });
    }

    const blockedHosts = ['mediafire.com', 'fireload.com'];
    const normalizedHtml = html.replace(/\\"/g, '"').replace(/\\\//g, '/');

    const rawCandidates = [
      ...new Set(
        [...normalizedHtml.matchAll(/https?:\/\/[^"'\\\s<>]+?\.(?:m3u8|mp4)(?:[^"'\\\s<>]*)/gi)].map(
          (m) => m[0]
        )
      )
    ].filter((u) => {
      if (!u || u === 'https://www.mp4' || u === 'http://www.mp4') return false;
      if (u.includes('thumbnail') || u.includes('poster')) return false;
      const lower = u.toLowerCase();
      if (lower.includes('.html') || lower.includes('/embed/')) return false;
      return !blockedHosts.some((host) => lower.includes(host));
    });

    rawCandidates.sort((a, b) => {
      const aHls = a.toLowerCase().includes('.m3u8') ? 1 : 0;
      const bHls = b.toLowerCase().includes('.m3u8') ? 1 : 0;
      return bHls - aHls;
    });

    const filteredCandidates = episodeNum
      ? rawCandidates.filter((u) => {
          const m3u8EpMatch = u.match(/\/\d+\/(\d+)-(\d+)\.m3u8/i);
          if (m3u8EpMatch) {
            return m3u8EpMatch[2] === episodeNum;
          }
          const mp4EpMatch = u.match(/%20(\d+)\.mp4|_(\d+)\.mp4|-(\d+)\.mp4/i);
          if (mp4EpMatch) {
            const num = mp4EpMatch[1] || mp4EpMatch[2] || mp4EpMatch[3];
            return num === episodeNum;
          }
          return true;
        })
      : rawCandidates;

    const finalUrls = filteredCandidates.length > 0 ? filteredCandidates : rawCandidates;

    const streams = finalUrls.map((mediaUrl, idx) => {
      const isHls = mediaUrl.toLowerCase().includes('.m3u8');
      return {
        name: 'Hentaini',
        title: isHls
          ? `HLS ${finalUrls.length > 1 ? idx + 1 : 'HD'}`
          : `MP4 ${finalUrls.length > 1 ? idx + 1 : 'HD'}`,
        url: mediaUrl,
        behaviorHints: {
          notWebReady: isHls,
          proxyHeaders: {
            request: { Referer: pageUrl }
          }
        }
      };
    });

    console.log(`[Hentaini] Found ${streams.length} streams`);
    return jsonResponse({ streams });
  } catch (error) {
    console.error(`[Hentaini] Error: ${error.message}`);
    return jsonResponse({ streams: [], error: error.message });
  }
}

// ============================================================================
// SUKEBEI (NYAA) SCRAPER + MULTI-FILE INDEX RESOLVER
// ============================================================================

const SUKEBEI_TRACKERS = [
  'tracker:http://nyaa.tracker.wf:7777/announce',
  'tracker:udp://open.stealth.si:80/announce',
  'tracker:udp://tracker.opentrackr.org:1337/announce',
  'tracker:udp://exodus.desync.com:6969/announce',
  'tracker:udp://tracker.torrent.eu.org:451/announce'
];

const torrentFileIdxCache = new Map();

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function isPackOrRangeTitle(title) {
  return (
    /\b(?:complete|batch|uncensored\s*pack)\b/i.test(title) ||
    /(?:^|[\s._-])\d{1,2}\s*[-~]\s*\d{1,2}(?:[\s._-]|$)/.test(title)
  );
}

function matchesEpisodeNumber(title, episodeNum) {
  if (!episodeNum) return true;
  const ep = parseInt(episodeNum, 10);
  const padded = String(ep).padStart(2, '0');
  const cleanTitle = title.replace(/\[[^\]]*\]/g, ' ').replace(/\([^)]*\)/g, ' ');

  const explicitEpRegex = new RegExp(
    `(?:^|[\\s._-])(?:ep(?:isode)?|ova|ona|vol)?\\s*0?${ep}(?:v\\d)?(?:[\\s._-]|$)`,
    'i'
  );
  if (explicitEpRegex.test(cleanTitle)) return true;

  const rangeMatch = cleanTitle.match(/(?:^|[\s._-])(\d{1,2})\s*[-~]\s*(\d{1,2})(?:[\s._-]|$)/);
  if (rangeMatch) {
    const start = parseInt(rangeMatch[1], 10);
    const end = parseInt(rangeMatch[2], 10);
    if (ep >= start && ep <= end) return true;
  }

  return /\b(?:complete|batch|uncensored\s*pack)\b/i.test(cleanTitle) || cleanTitle.includes(padded);
}

// Lightweight bencode decoder for extracting multi-file indexes from .torrent files
function parseBencodeFiles(bytes) {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let pos = 0;

  function readByteString() {
    let colon = bytes.indexOf(58, pos); // ':'
    if (colon === -1) throw new Error('Invalid bencode string');
    const len = parseInt(decoder.decode(bytes.subarray(pos, colon)), 10);
    if (isNaN(len) || len < 0) throw new Error('Invalid bencode length');
    const start = colon + 1;
    const end = start + len;
    if (end > bytes.length) throw new Error('Bencode string out of bounds');
    pos = end;
    return bytes.subarray(start, end);
  }

  function readInt() {
    pos += 1; // 'i'
    const end = bytes.indexOf(101, pos); // 'e'
    if (end === -1) throw new Error('Invalid bencode int');
    const val = parseInt(decoder.decode(bytes.subarray(pos, end)), 10);
    pos = end + 1;
    return val;
  }

  function readValue() {
    const b = bytes[pos];
    if (b === 100) return readDict(); // 'd'
    if (b === 108) return readList(); // 'l'
    if (b === 105) return readInt();  // 'i'
    if (b >= 48 && b <= 57) return readByteString(); // '0'-'9'
    throw new Error(`Unexpected bencode byte ${b} at ${pos}`);
  }

  function readList() {
    pos += 1; // 'l'
    const arr = [];
    while (pos < bytes.length && bytes[pos] !== 101) { // 'e'
      arr.push(readValue());
    }
    if (pos >= bytes.length || bytes[pos] !== 101) throw new Error('Unterminated list');
    pos += 1;
    return arr;
  }

  function readDict() {
    pos += 1; // 'd'
    const obj = {};
    while (pos < bytes.length && bytes[pos] !== 101) { // 'e'
      const keyBytes = readByteString();
      const key = decoder.decode(keyBytes);
      obj[key] = readValue();
    }
    if (pos >= bytes.length || bytes[pos] !== 101) throw new Error('Unterminated dict');
    pos += 1;
    return obj;
  }

  const root = readValue();
  const info = root && root.info;
  if (!info || !Array.isArray(info.files)) {
    return null;
  }

  return info.files.map((fileEntry, index) => {
    const parts = Array.isArray(fileEntry.path)
      ? fileEntry.path.map((p) => (p instanceof Uint8Array ? decoder.decode(p) : String(p)))
      : [];
    return {
      index,
      path: parts.join('/'),
      length: typeof fileEntry.length === 'number' ? fileEntry.length : 0
    };
  });
}

async function resolveTorrentFileIndex(infoHash, episodeNum) {
  if (!infoHash || !episodeNum) return undefined;
  const ep = parseInt(episodeNum, 10);
  if (isNaN(ep)) return undefined;

  const cacheKey = `${infoHash}:${ep}`;
  if (torrentFileIdxCache.has(cacheKey)) {
    return torrentFileIdxCache.get(cacheKey);
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);

    const torrentUrl = `https://sukebei.nyaa.si/download/${infoHash}.torrent`;
    const resp = await fetch(torrentUrl, {
      headers: { 'User-Agent': getRandomUserAgent() },
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!resp.ok) {
      torrentFileIdxCache.set(cacheKey, undefined);
      return undefined;
    }

    const buf = new Uint8Array(await resp.arrayBuffer());
    const files = parseBencodeFiles(buf);
    if (!files || files.length === 0) {
      torrentFileIdxCache.set(cacheKey, undefined);
      return undefined;
    }

    const videoExtRegex = /\.(mkv|mp4|avi|webm|m4v)$/i;
    const videoFiles = files.filter((f) => videoExtRegex.test(f.path));
    const pool = videoFiles.length > 0 ? videoFiles : files;

    const padded = String(ep).padStart(2, '0');
    const epRegex = new RegExp(
      `(?:^|[\\s._\\-/\\\\])(?:ep(?:isode)?|ova|ona)?\\s*(?:${padded}|0?${ep})(?:v\\d)?(?:[\\s._\\-]|\\.)`,
      'i'
    );

    const matched = pool.find((f) => epRegex.test(f.path));
    const resolvedIdx = matched ? matched.index : undefined;

    torrentFileIdxCache.set(cacheKey, resolvedIdx);
    return resolvedIdx;
  } catch {
    torrentFileIdxCache.set(cacheKey, undefined);
    return undefined;
  }
}

async function getSukebeiStreams(seriesName, episodeNum) {
  const cleanQuery = (seriesName || '')
    .replace(/[?!:;()[\]"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanQuery) return [];

  const rssUrl = `https://sukebei.nyaa.si/?page=rss&c=1_1&q=${encodeURIComponent(cleanQuery)}`;
  console.log(`[Sukebei] Searching RSS: ${rssUrl}`);

  const response = await fetch(rssUrl, {
    headers: {
      'User-Agent': getRandomUserAgent(),
      'Accept': 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8'
    }
  });

  if (!response.ok) {
    console.log(`[Sukebei] HTTP ${response.status}`);
    return [];
  }

  const xml = await response.text();
  const itemMatches = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)];
  const parsedItems = [];

  for (const match of itemMatches) {
    const block = match[1];
    const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
    const hashMatch = block.match(/<nyaa:infoHash>([a-fA-F0-9]{40})<\/nyaa:infoHash>/i);
    const seedersMatch = block.match(/<nyaa:seeders>(\d+)<\/nyaa:seeders>/i);
    const sizeMatch = block.match(/<nyaa:size>([\s\S]*?)<\/nyaa:size>/i);

    if (!titleMatch || !hashMatch) continue;

    const title = decodeXmlEntities(titleMatch[1].trim());
    const infoHash = hashMatch[1].toLowerCase();
    const seeders = seedersMatch ? parseInt(seedersMatch[1], 10) : 0;
    const size = sizeMatch ? sizeMatch[1].trim() : '';

    if (seeders <= 0) continue;

    parsedItems.push({
      title,
      infoHash,
      seeders,
      size,
      epMatch: matchesEpisodeNumber(title, episodeNum)
    });
  }

  const epFiltered = parsedItems.filter((item) => item.epMatch);
  const candidates = epFiltered.length > 0 ? epFiltered : parsedItems;

  candidates.sort((a, b) => b.seeders - a.seeders);

  const topCandidates = candidates.slice(0, 8);

  const enriched = await Promise.all(
    topCandidates.map(async (item) => {
      const fileIdx = isPackOrRangeTitle(item.title)
        ? await resolveTorrentFileIndex(item.infoHash, episodeNum)
        : undefined;

      const streamObj = {
        name: `Sukebei\n👤 ${item.seeders}`,
        title: `${item.title}${episodeNum ? ` • Ep ${episodeNum}` : ''}${item.size ? `\n💾 ${item.size}` : ''}`,
        infoHash: item.infoHash,
        sources: [...SUKEBEI_TRACKERS, `dht:${item.infoHash}`],
        behaviorHints: {
          bingeGroup: `sukebei-${cleanQuery.toLowerCase().replace(/\s+/g, '-')}`
        }
      };

      if (typeof fileIdx === 'number') {
        streamObj.fileIdx = fileIdx;
      }

      return streamObj;
    })
  );

  return enriched;
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

function extractVideoSources(html) {
  const sources = [];
  
  // Pattern 1: sources array
  const sourcesMatch = html.match(/sources:\s*(\[[\s\S]*?\])/);
  if (sourcesMatch) {
    try {
      const sourcesStr = sourcesMatch[1]
        .replace(/'/g, '"')
        .replace(/(\w+):/g, '"$1":')
        .replace(/,\s*}/g, '}')
        .replace(/,\s*\]/g, ']');
      const parsed = JSON.parse(sourcesStr);
      if (Array.isArray(parsed)) {
        sources.push(...parsed.filter(s => s.file));
      }
    } catch (e) {
      const fileMatches = html.match(/"file"\s*:\s*"([^"]+)"/g);
      if (fileMatches) {
        for (const m of fileMatches) {
          const urlMatch = m.match(/"file"\s*:\s*"([^"]+)"/);
          if (urlMatch) {
            sources.push({ file: urlMatch[1], quality: 'HD' });
          }
        }
      }
    }
  }
  
  // Pattern 2: file: "url"
  if (sources.length === 0) {
    const fileMatches = html.match(/file:\s*["']([^"']+\.mp4[^"']*)/gi);
    if (fileMatches) {
      for (const m of fileMatches) {
        const urlMatch = m.match(/file:\s*["']([^"']+)/i);
        if (urlMatch && !sources.some(s => s.file === urlMatch[1])) {
          sources.push({ file: urlMatch[1], quality: 'HD' });
        }
      }
    }
  }
  
  // Pattern 3: Direct URLs
  if (sources.length === 0) {
    const urlMatches = html.match(/https?:\/\/[^"'\s]+\.mp4[^"'\s]*/gi);
    if (urlMatches) {
      for (const url of urlMatches) {
        if (!url.includes('thumbnail') && !url.includes('poster') && !sources.some(s => s.file === url)) {
          sources.push({ file: url, quality: 'HD' });
        }
      }
    }
  }
  
  return sources;
}

function parseExtra(extraStr) {
  const extra = {};
  if (!extraStr) return extra;
  
  const parts = extraStr.split('/').flatMap(segment => segment.split('&'));
  
  parts.forEach(part => {
    const [key, ...valueParts] = part.split('=');
    const value = valueParts.join('=');
    if (key && value !== undefined) {
      extra[key] = decodeURIComponent(value);
    }
  });
  
  return extra;
}

function formatMeta(series) {
  let rating = series.rating;
  if (!rating && series.ratingBreakdown) {
    const breakdown = series.ratingBreakdown;
    rating = breakdown.hmm || breakdown.htv || breakdown.hse || null;
  }
  
  return {
    id: series.id,
    type: 'series',
    name: series.name,
    poster: series.poster,
    posterShape: 'poster',
    genres: series.genres || [],
    description: series.description,
    runtime: rating ? `★ ${Number(rating).toFixed(1)}` : '★ N/A'
  };
}

function formatFullMeta(series) {
  let rating = series.rating;
  if (!rating && series.ratingBreakdown) {
    const breakdown = series.ratingBreakdown;
    rating = breakdown.hmm || breakdown.htv || breakdown.hse || null;
  }
  
  const meta = {
    id: series.id,
    type: 'series',
    name: series.name,
    poster: series.poster,
    posterShape: 'poster',
    background: series.background || series.poster,
    genres: series.genres || [],
    description: series.description,
    runtime: rating ? `★ ${Number(rating).toFixed(1)}` : '★ N/A',
    releaseInfo: series.year || series.releaseInfo || undefined,
    director: series.studio ? [series.studio] : undefined
  };
  
  const links = [];
  if (series.genres && series.genres.length > 0) {
    for (const genre of series.genres) {
      links.push({
        name: genre,
        category: 'Genres',
        url: `stremio:///search?search=${encodeURIComponent(genre)}`
      });
    }
  }
  if (series.studio) {
    links.push({
      name: series.studio,
      category: 'Studio',
      url: `stremio:///search?search=${encodeURIComponent(series.studio)}`
    });
  }
  if (links.length > 0) {
    meta.links = links;
  }
  
  if (series.episodes && series.episodes.length > 0) {
    meta.videos = series.episodes.map((ep, idx) => ({
      id: ep.id || `${series.id}:${idx + 1}`,
      title: ep.title || `Episode ${idx + 1}`,
      season: 1,
      episode: ep.number || idx + 1,
      released: ep.released || ep.releaseDate || ep.lastUpdated || series.lastUpdated,
      thumbnail: ep.poster || ep.thumbnail || series.poster
    }));
  }
  
  return meta;
}

function getRandomUserAgent() {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

// ============================================================================
// VIDEO PROXY HANDLER - HentaiSea IP-restricted videos (PATCHED)
// ============================================================================

async function handleVideoProxy(request, jwplayerUrl, episodeSlug) {
  try {
    let videoUrl = null;
    
    // Method 1: Extract video URL from jwplayer/embed URL
    if (jwplayerUrl) {
      console.log(`[VideoProxy] Fetching fresh auth from jwplayer...`);
      
      try {
        const jwResponse = await fetch(jwplayerUrl, {
          headers: {
            'User-Agent': getRandomUserAgent(),
            'Referer': 'https://hentaisea.com/',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
          }
        });
        
        if (jwResponse.ok) {
          const jwHtml = await jwResponse.text();
          
          const fileMatch = jwHtml.match(/"file"\s*:\s*"([^"]+)"/);
          if (fileMatch) {
            videoUrl = fileMatch[1].replace(/\\\//g, '/');
            console.log(`[VideoProxy] Got video URL from file pattern`);
          }
          
          if (!videoUrl) {
            const sourceMatch = jwHtml.match(/source=([^&'"]+)/);
            if (sourceMatch) {
              videoUrl = decodeURIComponent(sourceMatch[1]);
              console.log(`[VideoProxy] Got video URL from source pattern`);
            }
          }
          
          if (!videoUrl) {
            const sources = extractVideoSources(jwHtml);
            if (sources.length > 0) {
              videoUrl = sources[0].file;
              console.log(`[VideoProxy] Got video URL from extractVideoSources`);
            }
          }
        }
      } catch (e) {
        console.log(`[VideoProxy] JWPlayer fetch failed: ${e.message}`);
      }
    }
    
    // Method 2: Fetch from episode page if no jwplayer URL or it failed
    if (!videoUrl && episodeSlug) {
      console.log(`[VideoProxy] Trying episode-based fetch for: ${episodeSlug}`);
      
      try {
        const urlsToTry = [
          `https://hentaisea.com/video/${episodeSlug}`,
          `https://hentaisea.com/episodes/${episodeSlug}/`
        ];

        let epHtml = null;
        for (const candidateUrl of urlsToTry) {
          const epResponse = await fetch(candidateUrl, {
            headers: {
              'User-Agent': getRandomUserAgent(),
              'Referer': 'https://hentaisea.com/',
              'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
            },
            redirect: 'follow'
          });

          if (epResponse.ok) {
            epHtml = await epResponse.text();
            break;
          }
        }

        if (epHtml) {
          const directMedia = [
            ...new Set(
              [...epHtml.matchAll(/https?:\/\/[^"'\\\s<>]+?\.(?:mp4|m3u8)(?:[^"'\\\s<>]*)/gi)].map((m) =>
                m[0].replace(/\\\//g, '/')
              )
            )
          ].filter((u) => !u.includes('thumbnail') && !u.includes('poster'));

          if (directMedia.length > 0) {
            videoUrl = directMedia[0];
          }
        }
      } catch (e) {
        console.log(`[VideoProxy] Episode fetch failed: ${e.message}`);
      }
    }
    
    if (!videoUrl) {
      return new Response('Could not find video URL', { 
        status: 404, 
        headers: CORS_HEADERS 
      });
    }
    
    console.log(`[VideoProxy] Streaming video...`);
    
    const rangeHeader = request.headers.get('Range');
    
    const videoResponse = await fetch(videoUrl, {
      headers: {
        'User-Agent': getRandomUserAgent(),
        'Referer': 'https://hentaisea.com/',
        'Accept': '*/*',
        ...(rangeHeader ? { 'Range': rangeHeader } : {})
      }
    });
    
    if (!videoResponse.ok && videoResponse.status !== 206) {
      return new Response(`Video fetch failed: ${videoResponse.status}`, {
        status: videoResponse.status,
        headers: CORS_HEADERS
      });
    }
    
    const responseHeaders = new Headers(CORS_HEADERS);
    responseHeaders.set('Content-Type', videoResponse.headers.get('Content-Type') || 'video/mp4');
    responseHeaders.set('Accept-Ranges', 'bytes');
    
    if (videoResponse.headers.get('Content-Length')) {
      responseHeaders.set('Content-Length', videoResponse.headers.get('Content-Length'));
    }
    if (videoResponse.headers.get('Content-Range')) {
      responseHeaders.set('Content-Range', videoResponse.headers.get('Content-Range'));
    }
    
    return new Response(videoResponse.body, {
      status: videoResponse.status,
      headers: responseHeaders
    });
    
  } catch (error) {
    console.error(`[VideoProxy] Error: ${error.message}`);
    return new Response(`Video proxy error: ${error.message}`, {
      status: 500,
      headers: CORS_HEADERS
    });
  }
}

/**
 * Proxy handler for incremental database updates
 * Fetches external URLs through Cloudflare to bypass blocks
 */
async function handleProxy(targetUrl) {
  try {
    const response = await fetch(targetUrl, {
      headers: {
        'User-Agent': getRandomUserAgent(),
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache'
      },
      cf: {
        cacheTtl: 60,
        cacheEverything: true
      }
    });
    
    if (!response.ok) {
      return new Response(JSON.stringify({ error: `HTTP ${response.status}` }), {
        status: response.status,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'X-Proxied-Status': response.status.toString() }
      });
    }
    
    const body = await response.text();
    
    return new Response(body, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': response.headers.get('Content-Type') || 'text/html',
        'X-Proxied-Status': '200'
      }
    });
  } catch (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
    });
  }
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
  });
}
