import { NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { YEAR_END_CHARTS, yearEndPlaylistName } from "@/lib/config";
import { getPlaylists, reorderPlaylistTracks } from "@/lib/spotify";

const TRACK_ID = /^[a-zA-Z0-9]{22}$/;

/**
 * Rewrite an existing "<year> Year-End <chart>" playlist with the given tracks,
 * in order. Used after changing a song's match (e.g. swapping an unplayable
 * version) on a chart whose playlist was already created.
 */
export async function POST(request: Request) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let year: number;
  let chartId: string;
  let trackIds: unknown;
  try {
    const body = await request.json();
    year = Number(body.year);
    chartId = String(body.chartId ?? "");
    trackIds = body.trackIds;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!Number.isInteger(year) || year < 1958 || year > new Date().getFullYear()) {
    return NextResponse.json({ error: "Invalid year" }, { status: 400 });
  }
  const conf = YEAR_END_CHARTS.find((c) => c.id === chartId);
  if (!conf) {
    return NextResponse.json({ error: `Unknown chart: ${chartId}` }, { status: 400 });
  }
  if (!Array.isArray(trackIds) || trackIds.length === 0 || trackIds.some((t) => typeof t !== "string" || !TRACK_ID.test(t))) {
    return NextResponse.json({ error: "Invalid track IDs" }, { status: 400 });
  }

  try {
    // Only ever rewrite the user's own playlist with the expected name.
    const playlistName = yearEndPlaylistName(year, conf.playlistName);
    const playlists = await getPlaylists(session.accessToken);
    const playlist = playlists.find(
      (p) => p.owner?.id === session.user.id && p.name.toLowerCase() === playlistName.toLowerCase()
    );
    if (!playlist) {
      return NextResponse.json({ error: `No playlist named "${playlistName}" found` }, { status: 404 });
    }

    const uris = (trackIds as string[]).map((id) => `spotify:track:${id}`);
    const trackCount = await reorderPlaylistTracks(session.accessToken, playlist.id, uris);
    return NextResponse.json({ playlistId: playlist.id, playlistName, trackCount });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to update playlist";
    console.error("Error updating year-end playlist:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
