import * as cheerio from "cheerio";

export interface ChartSong {
  rank: number;
  lw: string; // last week's rank
  title: string;
  artist: string;
}

export interface ChartData {
  id: string;
  name: string;
  date: string; // ISO date string (YYYY-MM-DD)
  songs: ChartSong[];
}

const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0",
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface BillboardPage {
  html: string;
  /** URL after redirects. Billboard redirects unknown chart slugs to other pages. */
  url: string;
}

const hasChartRows = (html: string) => html.includes("o-chart-results-list-row");

async function fetchChartHtml(chartId: string): Promise<string | null> {
  // A 200 from Cloudflare's bot challenge / "Access Denied" page won't
  // contain the chart markup — treat that as a failed attempt and retry.
  const page = await fetchBillboardPage(
    `https://www.billboard.com/charts/${chartId}/`,
    `chart ${chartId}`,
    hasChartRows,
  );
  return page?.html ?? null;
}

/**
 * Billboard is bot-protected (Cloudflare) and rate-limits/blocks bursts from
 * datacenter IPs, so a single request often fails intermittently. Retry a few
 * times with exponential backoff + jitter, rotating the User-Agent each attempt.
 *
 * `isRealPage` tells a genuine Billboard page apart from a bot challenge (which
 * also comes back as a 200); only genuine pages are returned.
 */
async function fetchBillboardPage(
  url: string,
  label: string,
  isRealPage: (html: string) => boolean,
  attempts = 3,
): Promise<BillboardPage | null> {
  const uaOffset = Math.floor(Math.random() * USER_AGENTS.length);

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      const backoff = 500 * 2 ** (attempt - 1) + Math.floor(Math.random() * 400);
      await sleep(backoff);
    }

    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": USER_AGENTS[(uaOffset + attempt) % USER_AGENTS.length],
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Cache-Control": "no-cache",
          "Pragma": "no-cache",
        },
      });

      if (response.ok) {
        const html = await response.text();
        if (isRealPage(html)) {
          return { html, url: response.url || url };
        }
        console.error(
          `Billboard ${label} returned 200 without chart markup (attempt ${attempt + 1}/${attempts}); likely a bot challenge`,
        );
      } else {
        console.error(
          `Failed to fetch Billboard ${label} (attempt ${attempt + 1}/${attempts}): ${response.status} ${response.statusText}`,
        );
      }
    } catch (error) {
      console.error(
        `Error fetching Billboard ${label} (attempt ${attempt + 1}/${attempts}):`,
        error,
      );
    }
  }

  return null;
}

export async function fetchChart(chartId: string, maxSongs?: number): Promise<ChartData | null> {
  try {
    const html = await fetchChartHtml(chartId);
    if (html === null) {
      return null;
    }
    const $ = cheerio.load(html);

    // 1. Get chart name cleanly
    let chartName = "";
    const h1Heading = $("h1#section-heading, h1.c-heading").first();
    if (h1Heading.length) {
      chartName = h1Heading.text().trim();
    } else {
      chartName = $("h1").first().text().trim() || chartId;
    }

    // 2. Find date element containing "Week of"
    let dateStr = "";
    $("span, h2, p").each((_, el) => {
      const text = $(el).text().trim();
      if (text.startsWith("Week of ") && text.length < 50) {
        dateStr = text;
        return false; // break loop
      }
    });

    // Parse date
    let dateIso = new Date().toISOString().split("T")[0]; // default fallback
    if (dateStr) {
      const cleanDateStr = dateStr.replace("Week of ", "").trim();
      const parsedDate = new Date(cleanDateStr);
      if (!isNaN(parsedDate.getTime())) {
        dateIso = parsedDate.toISOString().split("T")[0];
      }
    }

    const songs: ChartSong[] = [];
    const rows = $(".o-chart-results-list-row");
    
    // Determine limit
    const limit = maxSongs && maxSongs > 0 ? Math.min(rows.length, maxSongs) : rows.length;

    for (let i = 0; i < limit; i++) {
      const row = rows.eq(i);
      const container = row.find(".a-chart-result-item-container");
      if (!container.length) continue;

      const songInfo = container.find("li").first();
      if (!songInfo.length) continue;

      const titleNode = songInfo.find("h3");
      // The artist name is typically in the first span inside the songInfo element
      const artistNode = songInfo.find("span").first();

      const title = titleNode.text().trim();
      const artist = artistNode.text().trim();

      if (!title || !artist) continue;

      // Extract last week's rank. The stat columns (LW, PEAK, WKS) follow the
      // title/artist <li> in document order; LW is the first one whose text is
      // a rank or "-". Don't depend on the exact wrapper elements between them —
      // Billboard reshuffles those, which previously left every LW as "-".
      let lw = "-";
      const rowItems = row.find("li").toArray();
      const statItems = rowItems
        .slice(rowItems.indexOf(songInfo.get(0)!) + 1)
        .filter((el) => $(el).closest(songInfo).length === 0);
      $(statItems).each((_, el) => {
        const text = $(el).text().trim();
        if (/^(\d+|-)$/.test(text)) {
          lw = text;
          return false; // break loop
        }
      });
      if (i === 0 && statItems.length === 0) {
        console.error(`Billboard chart ${chartId}: no stat columns found next to title; LW will be "-"`);
      }

      songs.push({
        rank: i + 1,
        lw,
        title,
        artist,
      });
    }

    if (songs.length === 0) {
      // Markup was present but no rows parsed — a Billboard structure change or
      // a partial page. Treat as a failure so the cached copy is used instead.
      console.error(`Scraped Billboard chart ${chartId} but parsed 0 songs`);
      return null;
    }

    return {
      id: chartId,
      name: chartName || chartId,
      date: dateIso,
      songs,
    };
  } catch (error) {
    console.error(`Error scraping Billboard chart ${chartId}:`, error);
    return null;
  }
}

export interface YearEndChartData {
  id: string;
  year: number;
  /** False when Billboard has not posted this chart for this year yet. */
  published: boolean;
  songs: ChartSong[];
}

// A real year-end page (published or not) declares itself in its canonical link.
// Bot challenges don't, and unknown slugs redirect away from /charts/year-end/.
const isYearEndPage = (html: string) =>
  hasChartRows(html) || html.includes('rel="canonical" href="https://www.billboard.com/charts/year-end/');

/**
 * Scrape one of Billboard's year-end song charts. Returns null when the page
 * couldn't be fetched (block / network) or the slug isn't a year-end chart.
 *
 * Year-end slugs differ from the weekly ones and aren't always intuitive
 * (Mainstream Rock Airplay Songs is `mainstream-rock-songs-artists`), and
 * Billboard silently redirects a wrong slug to the weekly chart, so the final
 * URL is checked rather than trusting a 200.
 */
export async function fetchYearEndChart(chartId: string, year: number): Promise<YearEndChartData | null> {
  try {
    const page = await fetchBillboardPage(
      `https://www.billboard.com/charts/year-end/${year}/${chartId}/`,
      `year-end chart ${year}/${chartId}`,
      isYearEndPage,
    );
    if (!page) return null;

    if (!new URL(page.url).pathname.startsWith(`/charts/year-end/${year}/${chartId}`)) {
      console.error(`Billboard year-end chart ${year}/${chartId} redirected to ${page.url}; wrong slug?`);
      return null;
    }

    const $ = cheerio.load(page.html);
    const songs: ChartSong[] = [];

    // Year-end rows have no LW/PEAK/WKS columns or result-item container: just
    // rank, art, and a title <h3> followed by the artist <span>.
    $(".o-chart-results-list-row").each((i, row) => {
      const titleNode = $(row).find("h3#title-of-a-story").first();
      const title = titleNode.text().trim();
      const artist = titleNode.nextAll("span").first().text().trim();
      if (!title || !artist) return;
      const rank = parseInt($(row).find("li span.c-label").first().text().trim(), 10);
      songs.push({ rank: Number.isNaN(rank) ? i + 1 : rank, lw: "-", title, artist });
    });

    return { id: chartId, year, published: songs.length > 0, songs };
  } catch (error) {
    console.error(`Error scraping Billboard year-end chart ${year}/${chartId}:`, error);
    return null;
  }
}
