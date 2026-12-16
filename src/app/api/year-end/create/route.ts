import { NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { YEAR_END_CHARTS, yearEndPlaylistName } from "@/lib/config";
import { addTracksInBatches, createPlaylist, getPlaylists } from "@/lib/spotify";

interface CreateRequestChart {
  id: string;
  /** Spotify track IDs in chart order; skipped songs are left out. */
  trackIds: string[];
}

export interface YearEndCreateResult {
  id: string;
  playlistName: string;
  status: "created" | "exists" | "failed";
  playlistId?: string;
  trackCount?: number;
  error?: string;
}

const TRACK_ID = /^[a-zA-Z0-9]{22}$/;

export async function POST(request: Request) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let year: number;
  let requested: CreateRequestChart[];
  try {
    const body = await request.json();
    year = Number(body.year);
    requested = Array.isArray(body.charts) ? body.charts : [];
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!Number.isInteger(year) || year < 1958 || year > new Date().getFullYear()) {
    return NextResponse.json({ error: "Invalid year" }, { status: 400 });
  }

  const byId = new Map(requested.map((c) => [c.id, c]));
  const unknown = requested.filter((c) => !YEAR_END_CHARTS.some((conf) => conf.id === c.id));
  if (unknown.length > 0) {
    return NextResponse.json({ error: `Unknown chart: ${unknown[0].id}` }, { status: 400 });
  }
  for (const chart of requested) {
    if (!Array.isArray(chart.trackIds) || chart.trackIds.some((t) => !TRACK_ID.test(t))) {
      return NextResponse.json({ error: `Invalid track IDs for ${chart.id}` }, { status: 400 });
    }
  }

  try {
    // Check again right before creating, so a double submit or a stale page
    // can't create a second playlist with the same name.
    const playlists = await getPlaylists(session.accessToken);
    const ownedByName = new Map(
      playlists
        .filter((p) => p.owner?.id === session.user.id)
        .map((p) => [p.name.toLowerCase(), p])
    );

    const results: YearEndCreateResult[] = [];

    // Create sequentially, in config order, so the playlists land in the
    // library in the same order every year.
    for (const conf of YEAR_END_CHARTS) {
      const chart = byId.get(conf.id);
      if (!chart) continue;

      const playlistName = yearEndPlaylistName(year, conf.playlistName);
      const existing = ownedByName.get(playlistName.toLowerCase());
      if (existing) {
        results.push({ id: conf.id, playlistName, status: "exists", playlistId: existing.id });
        continue;
      }

      let playlistId: string | undefined;
      try {
        const playlist = await createPlaylist(session.accessToken, playlistName, { public: true });
        playlistId = playlist.id;
        const uris = chart.trackIds.map((id) => `spotify:track:${id}`);
        const trackCount = await addTracksInBatches(session.accessToken, playlist.id, uris);
        results.push({ id: conf.id, playlistName, status: "created", playlistId, trackCount });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Failed to create year-end playlist "${playlistName}":`, error);
        // playlistId is set when the playlist was made but adding tracks failed.
        results.push({ id: conf.id, playlistName, status: "failed", playlistId, error: message });
      }
    }

    return NextResponse.json({ year, results });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to create playlists";
    console.error("Error creating year-end playlists:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
