import { NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { updateChartDate } from "@/lib/db";
import { CHART_PLAYLIST_MAP, TEMP_PLAYLIST_ID } from "@/lib/config";
import {
  addTrackToPlaylist,
  removePlaylistTracks,
  addTracksInBatches,
  clearPlaylist,
  getPlaylistTracks,
  type SpotifyTrack,
} from "@/lib/spotify";

interface RequestSong {
  rank: number;
  lw: string;
  title: string;
  artist: string;
  spotifyId: string;
}

interface RequestChart {
  id: string;
  date: string;
  songs: RequestSong[];
}

// Extract track ID from a Spotify URL or return clean ID
function getTrackId(input: string): string {
  const match = input.match(/track\/([a-zA-Z0-9]{22})/);
  return match ? match[1] : input.trim();
}

export async function POST(request: Request) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { charts, spotifyNumberOne, keepTempTracks } = await request.json() as {
    charts: RequestChart[];
    spotifyNumberOne?: string;
    keepTempTracks?: boolean;
  };

  if (!charts || !Array.isArray(charts)) {
    return NextResponse.json({ error: "Invalid charts parameter" }, { status: 400 });
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      const log = (message: string) => send({ type: "log", message });
      let flushPendingTemp: (() => Promise<void>) | null = null;

      try {
        log("Starting playlist update execution...");

        // 1. Clear out Temp playlist, or keep its existing tracks and append to them
        const tempTrackIds = new Set<string>();
        if (keepTempTracks) {
          log(`Keeping existing tracks in Temp playlist (${TEMP_PLAYLIST_ID})...`);
          const existing = await getPlaylistTracks(session.accessToken, TEMP_PLAYLIST_ID);
          existing.forEach((t) => tempTrackIds.add(t.id));
          log(`Temp playlist has ${tempTrackIds.size} existing tracks; new songs will be appended.`);
        } else {
          log(`Clearing out Temp playlist (${TEMP_PLAYLIST_ID})...`);
          await clearPlaylist(session.accessToken, TEMP_PLAYLIST_ID);
          log("Temp playlist cleared.");
        }

        // Each target playlist is fetched once, then kept in sync locally as we
        // write to it, instead of re-downloading it for every song.
        const playlistSnapshots = new Map<string, SpotifyTrack[]>();
        const getSnapshot = async (playlistId: string) => {
          let tracks = playlistSnapshots.get(playlistId);
          if (!tracks) {
            tracks = await getPlaylistTracks(session.accessToken, playlistId);
            playlistSnapshots.set(playlistId, tracks);
          }
          return tracks;
        };

        // Queue tracks for Temp in groups; flushTemp() writes them in batches, in this
        // order: tracks trimmed from top_tens, then new #1s, then new top_tens entries.
        // Duplicates are dropped at flush time, so a song that is both a new #1 and new
        // in top_tens lands in the #1 group (the earliest group it appears in).
        const pendingTemp = {
          removed: [] as string[],
          numberOne: [] as string[],
          newTopTen: [] as string[],
        };
        const addToTemp = (group: keyof typeof pendingTemp, trackIds: string[]) => {
          pendingTemp[group].push(...trackIds);
        };
        const flushTemp = async () => {
          const queued = [
            ...pendingTemp.removed.splice(0),
            ...pendingTemp.numberOne.splice(0),
            ...pendingTemp.newTopTen.splice(0),
          ];
          // Skip tracks already in Temp, or queued earlier in this batch
          const batch = queued.filter((id) => {
            if (tempTrackIds.has(id)) return false;
            tempTrackIds.add(id);
            return true;
          });
          const skipped = queued.length - batch.length;
          if (skipped > 0) {
            log(`  ${skipped} track(s) already in Temp; skipped.`);
          }
          if (batch.length === 0) return;
          log(`  Adding ${batch.length} track(s) to Temp playlist...`);
          await addTracksInBatches(
            session.accessToken,
            TEMP_PLAYLIST_ID,
            batch.map((id) => `spotify:track:${id}`)
          );
        };
        flushPendingTemp = flushTemp;

        // 2. Process each chart
        for (const chart of charts) {
          const playlists = CHART_PLAYLIST_MAP[chart.id];
          if (!playlists) {
            log(`Warning: No playlist mapping configured for chart ${chart.id}. Skipping.`);
            continue;
          }

          log(`\nProcessing chart: ${chart.id} (${chart.date})`);

          for (const song of chart.songs) {
            if (!song.spotifyId) {
              log(`  Skipping "${song.title}" - no Spotify ID provided.`);
              continue;
            }

            // Add to Top Tens (or whatever main playlist it has)
            if (playlists.top_tens) {
              log(`  Checking "${song.title}" in top_tens playlist...`);
              // Note: position is 0-indexed, which corresponds to rank - 1
              const isNewInPlaylist = await addTrackToPlaylist(
                session.accessToken,
                song.spotifyId,
                playlists.top_tens,
                song.rank - 1,
                await getSnapshot(playlists.top_tens)
              );

              if (isNewInPlaylist) {
                log(`    -> New song in top_tens; adding to Temp playlist.`);
                addToTemp("newTopTen", [song.spotifyId]);
              }
            }

            // Add to Number Ones
            const isNewNumberOne = song.rank === 1 && song.lw !== "1";
            if (playlists.number_ones && isNewNumberOne) {
              log(`  New #1 song detected: "${song.title}" (Previous rank: ${song.lw})`);
              log(`    -> Adding to number_ones playlist...`);
              const isNewInNumberOnes = await addTrackToPlaylist(
                session.accessToken,
                song.spotifyId,
                playlists.number_ones,
                undefined,
                await getSnapshot(playlists.number_ones)
              );

              if (isNewInNumberOnes) {
                log(`    -> New in number_ones; adding to Temp playlist.`);
                addToTemp("numberOne", [song.spotifyId]);
              } else {
                log(`    -> Already in number_ones playlist; not adding to Temp.`);
              }
            }
          }

          // Update chart date in DB
          await updateChartDate(chart.id, chart.date);
          log(`  Updated chart ${chart.id} date in database to ${chart.date}.`);

          // Clean up chart (remove tracks starting from index 100)
          if (playlists.top_tens) {
            log(`  Cleaning up top_tens playlist (removing index 100+)...`);
            const removedTrackIds = await removePlaylistTracks(
              session.accessToken,
              playlists.top_tens,
              100,
              await getSnapshot(playlists.top_tens)
            );

            if (removedTrackIds.length > 0) {
              log(`    -> Removed ${removedTrackIds.length} tracks. Adding them to Temp playlist...`);
              addToTemp("removed", removedTrackIds);
            } else {
              log(`    -> No tracks to remove (playlist size <= 100).`);
            }
          }

          await flushTemp();
        }

        // 3. Process Spotify Weekly USA #1 if provided
        if (spotifyNumberOne && spotifyNumberOne.trim() !== "") {
          const spotifyNo1Id = getTrackId(spotifyNumberOne);
          if (spotifyNo1Id && spotifyNo1Id.length === 22) {
            log(`\nProcessing Spotify USA Weekly #1 song (ID: ${spotifyNo1Id})...`);
            const spotifyPlaylists = CHART_PLAYLIST_MAP["spotify"];
            if (spotifyPlaylists && spotifyPlaylists.number_ones) {
              const isNew = await addTrackToPlaylist(
                session.accessToken,
                spotifyNo1Id,
                spotifyPlaylists.number_ones,
                undefined,
                await getSnapshot(spotifyPlaylists.number_ones)
              );
              if (isNew) {
                log("  -> New number one for Spotify USA chart; adding to Temp.");
                addToTemp("numberOne", [spotifyNo1Id]);
                await flushTemp();
              } else {
                log("  -> Song already present in Spotify number ones playlist.");
              }
            }
          } else {
            log(`\nWarning: Invalid Spotify USA Weekly #1 URL or ID: "${spotifyNumberOne}". Skipping.`);
          }
        }

        log("\nPlaylist update execution completed successfully!");

        send({ type: "done", success: true, message: "Playlists updated successfully." });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to update playlists";
        console.error("Error updating playlists:", error);
        // Best effort: still record in Temp the changes that were already made
        if (flushPendingTemp) {
          await flushPendingTemp().catch((flushError) => {
            console.error("Failed to flush pending Temp tracks:", flushError);
            log("Warning: could not add the remaining queued tracks to Temp.");
          });
        }
        send({ type: "error", error: message });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
