import { NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { fetchYearEndChart, type YearEndChartData } from "@/lib/billboard";
import { getCachedChart, saveCachedChart, searchSong } from "@/lib/db";
import { YEAR_END_CHARTS, yearEndPlaylistName } from "@/lib/config";
import { mapWithConcurrency } from "@/lib/concurrency";
import { getPlaylists } from "@/lib/spotify";

// Billboard's first year-end charts were for 1958.
const FIRST_YEAR = 1958;

export async function GET(request: Request) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const year = Number(new URL(request.url).searchParams.get("year"));
  const currentYear = new Date().getFullYear();
  if (!Number.isInteger(year) || year < FIRST_YEAR || year > currentYear) {
    return NextResponse.json(
      { error: `year must be a whole number from ${FIRST_YEAR} to ${currentYear}` },
      { status: 400 }
    );
  }

  try {
    // Year-end playlists that already exist, so the page can show them instead
    // of offering to create a duplicate.
    const playlists = await getPlaylists(session.accessToken);
    const ownedByName = new Map(
      playlists
        .filter((p) => p.owner?.id === session.user.id)
        .map((p) => [p.name.toLowerCase(), p])
    );

    const charts = await mapWithConcurrency(YEAR_END_CHARTS, 3, async (conf) => {
      const playlistName = yearEndPlaylistName(year, conf.playlistName);
      const existing = ownedByName.get(playlistName.toLowerCase());
      const existingPlaylist = existing
        ? { id: existing.id, trackCount: existing.tracks?.total ?? null }
        : null;

      const cacheKey = `year-end/${year}/${conf.id}`;
      let scraped = await fetchYearEndChart(conf.id, year);
      let stale: string | null = null;

      if (scraped?.published) {
        // A year-end chart never changes once posted, so the cached copy is as
        // good as a fresh one when a later scrape gets blocked.
        await saveCachedChart(cacheKey, scraped);
      } else if (!scraped) {
        const cached = await getCachedChart<YearEndChartData>(cacheKey);
        if (cached && cached.data.songs.length > 0) {
          scraped = cached.data;
          stale = cached.fetchedAt;
        }
      }

      const base = { id: conf.id, name: conf.playlistName, playlistName, existingPlaylist, stale };

      if (!scraped) {
        return { ...base, published: false, error: "Failed to scrape chart", songs: [] };
      }

      const songs = await Promise.all(
        scraped.songs.map(async (song) => {
          const dbSong = await searchSong(song.title, song.artist);
          return { ...song, spotifyId: dbSong ? dbSong.id : null, isMapped: !!dbSong };
        })
      );

      return { ...base, published: scraped.published, songs };
    });

    return NextResponse.json({ year, charts });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to load year-end charts";
    console.error("Error loading year-end charts:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
