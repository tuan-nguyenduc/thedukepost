// scripts/sync-feeds.mjs
// Pulls headlines from RSS feeds and writes them to src/data/wire.json
// Run manually with `npm run sync-feeds`, or wire it into a cron job / GitHub Action.

import Parser from 'rss-parser';
import { writeFile, mkdir } from 'node:fs/promises';

const parser = new Parser({ timeout: 10000 });

// Add or remove feeds here. Keep to publishers that publish full RSS feeds
// with title + link + summary — we only ever show a short excerpt and link out.
const FEEDS = [
  { name: 'TechCrunch', url: 'https://techcrunch.com/feed/' },
  { name: 'The Verge', url: 'https://www.theverge.com/rss/index.xml' },
  { name: 'Ars Technica', url: 'https://feeds.arstechnica.com/arstechnica/index' },
  { name: 'Hacker News', url: 'https://hnrss.org/frontpage' },
  { name: 'Wired', url: 'https://www.wired.com/feed/rss' },
  { name: 'Engadget', url: 'https://www.engadget.com/rss.xml' },
  { name: 'MIT Technology Review', url: 'https://www.technologyreview.com/feed/' },
  { name: 'VentureBeat', url: 'https://venturebeat.com/feed/' },
];

// Feeds the homepage's infinite scroll, so keep it deep enough to scroll.
const MAX_ITEMS_PER_FEED = 20;
const MAX_SUMMARY_LENGTH = 180;
const IMAGE_FETCH_CONCURRENCY = 12;
const IMAGE_FETCH_TIMEOUT_MS = 4000;
// Stories from different outlets only get grouped if they were published
// within this many hours of each other — keeps us from merging an old
// retrospective with today's breaking news just because the wording rhymes.
const CLUSTER_WINDOW_MS = 30 * 60 * 60 * 1000;
const CLUSTER_MIN_SHARED_TOKENS = 3;
const CLUSTER_MIN_OVERLAP_RATIO = 0.45;
// Hard ceiling on the whole image-fetching phase. Some hosts can leave a
// connection open without ever resolving or rejecting, which AbortSignal
// doesn't always cut off reliably in CI — this guarantees the script moves
// on regardless, with whatever images it managed to fetch in time.
const IMAGE_FETCH_PHASE_DEADLINE_MS = 45000;

function stripHtml(html = '') {
  return html.replace(/<[^>]*>/g, '').trim();
}

function truncate(text, max) {
  if (text.length <= max) return text;
  return text.slice(0, max).trimEnd() + '…';
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
}

// Image URLs come from third-party HTML: decode entities (e.g. The Verge's
// `&#038;`) and resolve relative paths (e.g. arXiv's `/static/...`) against
// the article, or the browser would request them from our own domain.
function absoluteImageUrl(src, pageUrl) {
  try {
    const url = new URL(decodeHtmlEntities(src), pageUrl);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'in', 'on', 'for', 'with', 'and', 'or', 'is',
  'are', 'was', 'were', 'be', 'been', 'being', 'by', 'at', 'from', 'as', 'it',
  'its', 'this', 'that', 'these', 'those', 'has', 'have', 'had', 'will',
  'would', 'can', 'could', 'should', 'may', 'might', 'about', 'into', 'over',
  'after', 'before', 'up', 'down', 'out', 'off', 'than', 'then', 'but', 'not',
  'no', 'do', 'does', 'did', 'you', 'your', 'we', 'our', 'they', 'their',
  'his', 'her', 'he', 'she', 'who', 'what', 'when', 'why', 'how', 'all',
  'more', 'most', 'some', 'just', 'here', 'says', 'said', 'report', 'reports',
  'reportedly', 'new', 'amid', 'now', 'latest', 'one', 'first', 'still',
]);

// Reduces a headline to the words that actually distinguish its story, so
// two outlets' takes on the same event end up with comparable token sets.
// Numbers (model names, version numbers) are kept even when short, since
// "iPhone 17" vs "iPhone 16" hinges on a one-character token.
function tokenize(title) {
  return new Set(
    title
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((word) => word && (word.length >= 3 || /\d/.test(word)) && !STOPWORDS.has(word))
  );
}

function tokenOverlap(a, b) {
  let shared = 0;
  for (const token of a) {
    if (b.has(token)) shared++;
  }
  return { shared, ratio: shared / Math.min(a.size, b.size) };
}

// Greedily groups headlines that are very likely covering the same story:
// published close together in time, from different outlets, with enough
// distinctive shared vocabulary. This is a cheap heuristic (no embeddings/
// LLM calls), so it favors precision over recall — missing a match just
// means two cards instead of one, but a false match would misleadingly
// attribute one outlet's story to another.
function clusterStories(items) {
  const byTime = [...items].sort((a, b) => new Date(a.publishedAt) - new Date(b.publishedAt));
  const clusters = [];

  for (const item of byTime) {
    const tokens = tokenize(item.title);
    const publishedTime = new Date(item.publishedAt).getTime();
    let bestCluster = null;
    let bestRatio = 0;

    for (const cluster of clusters) {
      if (publishedTime - cluster.lastTime > CLUSTER_WINDOW_MS) continue;
      if (cluster.sources.has(item.source)) continue;
      for (const member of cluster.members) {
        const { shared, ratio } = tokenOverlap(tokens, member.tokens);
        if (shared >= CLUSTER_MIN_SHARED_TOKENS && ratio >= CLUSTER_MIN_OVERLAP_RATIO && ratio > bestRatio) {
          bestRatio = ratio;
          bestCluster = cluster;
        }
      }
    }

    if (bestCluster) {
      bestCluster.members.push({ ...item, tokens });
      bestCluster.sources.add(item.source);
      bestCluster.lastTime = Math.max(bestCluster.lastTime, publishedTime);
    } else {
      clusters.push({
        members: [{ ...item, tokens }],
        sources: new Set([item.source]),
        lastTime: publishedTime,
      });
    }
  }

  return clusters.map((cluster) => {
    // Members are in ascending publish order, so the first one is whichever
    // outlet broke the story — that's what the card links to and credits.
    const [primary, ...rest] = cluster.members;
    const related = rest
      .map(({ source, title, link, publishedAt }) => ({ source, title, link, publishedAt }))
      .sort((a, b) => new Date(a.publishedAt) - new Date(b.publishedAt));
    const latestActivity = cluster.members.reduce(
      (max, m) => Math.max(max, new Date(m.publishedAt).getTime()),
      0
    );

    return {
      source: primary.source,
      title: primary.title,
      link: primary.link,
      summary: primary.summary,
      publishedAt: primary.publishedAt,
      image: primary.image ?? cluster.members.find((m) => m.image)?.image ?? null,
      sourceCount: cluster.sources.size,
      related,
      latestActivity: new Date(latestActivity).toISOString(),
    };
  });
}

// Many feeds already embed an image (an <enclosure>, or an <img> in the
// content HTML) — pulling that is free, so we only hit the network for
// items that don't have one.
function imageFromFeedItem(item) {
  if (item.enclosure?.url && /^image\//.test(item.enclosure.type ?? '')) {
    return absoluteImageUrl(item.enclosure.url, item.link);
  }
  const html = item['content:encoded'] ?? item.content ?? '';
  const match = html.match(/<img[^>]+src=["']([^"']+)["']/i);
  return match ? absoluteImageUrl(match[1], item.link) : null;
}

// Races a promise against a plain timer so a hung connection can never
// block us, even if the promise's own abort/cancellation never fires.
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(fallback); }
    );
  });
}

// Fetch the original article page and pull its og:image (or twitter:image
// fallback) so each Wire item can show a real preview image, not a stock icon.
async function fetchPreviewImage(link) {
  return withTimeout(fetchPreviewImageUncapped(link), IMAGE_FETCH_TIMEOUT_MS, null);
}

async function fetchPreviewImageUncapped(link) {
  try {
    const res = await fetch(link, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TheDukePostBot/1.0)' },
      signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const match =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i) ||
      html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i);
    return match ? absoluteImageUrl(match[1], res.url || link) : null;
  } catch {
    return null;
  }
}

async function mapWithConcurrency(items, limit, fn, phaseDeadlineMs) {
  const results = new Array(items.length).fill(null);
  let next = 0;
  let timedOut = false;

  async function worker() {
    while (next < items.length && !timedOut) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  }

  const allDone = Promise.all(Array.from({ length: limit }, worker));
  const deadline = new Promise((resolve) => {
    setTimeout(() => { timedOut = true; resolve(); }, phaseDeadlineMs);
  });

  await Promise.race([allDone, deadline]);
  return results;
}

async function syncFeeds() {
  const feedResults = await Promise.all(
    FEEDS.map(async (feed) => {
      try {
        const parsed = await parser.parseURL(feed.url);
        const items = (parsed.items ?? []).slice(0, MAX_ITEMS_PER_FEED).map((item) => ({
          source: feed.name,
          title: item.title ?? 'Untitled',
          link: item.link ?? '#',
          summary: truncate(stripHtml(item.contentSnippet ?? item.summary ?? ''), MAX_SUMMARY_LENGTH),
          publishedAt: item.isoDate ?? item.pubDate ?? new Date().toISOString(),
          image: imageFromFeedItem(item),
        }));
        console.log(`✓ ${feed.name}: ${items.length} items`);
        return items;
      } catch (err) {
        console.error(`✗ ${feed.name}: failed to fetch — ${err.message}`);
        return [];
      }
    })
  );
  const allItems = feedResults.flat();

  allItems.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));

  const needsFetch = allItems.filter((item) => !item.image);
  console.log(`\n${allItems.length - needsFetch.length}/${allItems.length} items already had an image from their feed.`);
  console.log(`Fetching preview images for the other ${needsFetch.length}…`);
  const fetched = await mapWithConcurrency(
    needsFetch,
    IMAGE_FETCH_CONCURRENCY,
    (item) => fetchPreviewImage(item.link),
    IMAGE_FETCH_PHASE_DEADLINE_MS
  );
  needsFetch.forEach((item, i) => { item.image = fetched[i]; });
  console.log(`✓ Found images for ${allItems.filter((item) => item.image).length}/${allItems.length} items total`);

  const stories = clusterStories(allItems);
  stories.sort((a, b) => new Date(b.latestActivity) - new Date(a.latestActivity));
  const mergedCount = allItems.length - stories.length;
  console.log(`✓ Grouped ${allItems.length} headlines into ${stories.length} stories (${mergedCount} cross-outlet duplicates merged)`);

  await mkdir('src/data', { recursive: true });
  await writeFile(
    'src/data/wire.json',
    JSON.stringify({ syncedAt: new Date().toISOString(), items: stories }, null, 2)
  );

  console.log(`\nWrote ${stories.length} stories to src/data/wire.json`);
}

// Abandoned fetches from hung connections (the ones withTimeout/AbortSignal
// raced past) can leave open sockets behind, which would otherwise keep the
// process alive long after our own work is done. Exit explicitly instead of
// waiting for Node to drain an event loop that may never empty on its own.
syncFeeds()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
