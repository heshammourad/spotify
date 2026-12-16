export interface SpotifyTrack {
  id: string;
  title: string;
  artists: string[];
  uri: string;
  added_at: string;
  position: number;
}

export interface SpotifyPlaylist {
  id: string;
  name: string;
  description: string;
  images: { url: string }[];
  tracks: { total: number };
  owner: { id: string; display_name: string };
  public: boolean;
  collaborative: boolean;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const MAX_ATTEMPTS = 4;
const MAX_RETRY_AFTER_MS = 30_000;

// Statuses worth retrying. 429 means the request was rejected outright, and
// 502/503/504 are gateway errors where Spotify did not process the request, so
// retrying is safe for writes too. A plain 500 could have been partially applied,
// so only GETs retry on it.
const RETRYABLE_STATUSES = [429, 502, 503, 504];

function isRetryable(status: number, method: string) {
  if (RETRYABLE_STATUSES.includes(status)) return true;
  return status === 500 && method === "GET";
}

function retryDelayMs(response: Response | null, attempt: number) {
  const retryAfter = response?.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (!Number.isNaN(seconds)) {
      return Math.min(seconds * 1000 + 250, MAX_RETRY_AFTER_MS);
    }
  }
  // Exponential backoff with jitter: ~1s, ~2s, ~4s
  return 1000 * 2 ** attempt + Math.floor(Math.random() * 500);
}

// Fetch helper with authorization header. Retries transient Spotify failures
// (rate limits, 5xx gateway errors, and network errors on reads) with backoff.
async function spotifyFetch(url: string, accessToken: string, options: RequestInit = {}) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    ...options.headers,
  };
  const method = (options.method || "GET").toUpperCase();

  for (let attempt = 0; ; attempt++) {
    const isLastAttempt = attempt === MAX_ATTEMPTS - 1;
    let response: Response;
    try {
      response = await fetch(url, {
        cache: "no-store",
        ...options,
        headers,
      });
    } catch (error) {
      // Network-level failure. Only retry reads: a write could have landed
      // before the connection dropped, and retrying it would duplicate it.
      if (method !== "GET" || isLastAttempt) throw error;
      const delay = retryDelayMs(null, attempt);
      console.warn(`Spotify ${method} ${url} network error; retrying in ${delay}ms`, error);
      await sleep(delay);
      continue;
    }

    if (!response.ok) {
      if (!isLastAttempt && isRetryable(response.status, method)) {
        const delay = retryDelayMs(response, attempt);
        console.warn(
          `Spotify ${method} ${url} returned ${response.status}; retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_ATTEMPTS})`
        );
        await response.body?.cancel().catch(() => {});
        await sleep(delay);
        continue;
      }
      const errorBody = await response.text().catch(() => "");
      throw new Error(`Spotify API error (${response.status}): ${response.statusText}. Details: ${errorBody}`);
    }

    if (response.status === 204) {
      return null;
    }

    return response.json();
  }
}

// Fetch all playlists for the current user (paginated)
export async function getPlaylists(accessToken: string): Promise<SpotifyPlaylist[]> {
  let playlists: SpotifyPlaylist[] = [];
  let url = "https://api.spotify.com/v1/me/playlists?limit=50";

  while (url) {
    const data = await spotifyFetch(url, accessToken);
    playlists = playlists.concat(data.items);
    url = data.next;
  }

  return playlists;
}

// Create a playlist owned by the signed-in user. Spotify removed
// POST /users/{user_id}/playlists in February 2026; /me/playlists replaces it.
export async function createPlaylist(
  accessToken: string,
  name: string,
  options: { description?: string; public?: boolean } = {}
): Promise<SpotifyPlaylist> {
  return spotifyFetch("https://api.spotify.com/v1/me/playlists", accessToken, {
    method: "POST",
    body: JSON.stringify({
      name,
      description: options.description ?? "",
      public: options.public ?? true,
    }),
  });
}

// Fetch playlist details
export async function getPlaylist(accessToken: string, playlistId: string): Promise<SpotifyPlaylist> {
  return spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}`, accessToken);
}

// Fetch all tracks in a playlist (paginated using data.next)
export async function getPlaylistTracks(accessToken: string, playlistId: string): Promise<SpotifyTrack[]> {
  const tracks: SpotifyTrack[] = [];
  let url: string | null = `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=100`;

  // Let fetch errors propagate: callers use this list to decide what to write,
  // and treating a failed fetch as an empty playlist causes duplicate adds.
  let position = 0;
  while (url) {
    const data = await spotifyFetch(url, accessToken);
    if (!data || !data.items || data.items.length === 0) {
      break;
    }

    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      const track = item?.track;
      if (track && track.uri) {
        tracks.push({
          id: track.id || `track-${position}`,
          title: track.name || "Untitled",
          artists: Array.isArray(track.artists)
            ? track.artists.map((artist: { name: string }) => artist.name)
            : [],
          uri: track.uri,
          added_at: item.added_at || "",
          position: position++,
        });
      }
    }

    url = data.next;
  }

  return tracks;
}

// Helper to find duplicate tracks
export function findDuplicateTracks(tracks: SpotifyTrack[]) {
  const seenFingerprints = new Map<string, SpotifyTrack>();
  const tracksToRemove: { uri: string; positions: number[] }[] = [];
  const duplicatesInfo: SpotifyTrack[] = [];

  for (const track of tracks) {
    const normalizedTitle = track.title.toLowerCase().trim();
    const normalizedArtists = track.artists
      .map((a) => a.toLowerCase().trim())
      .sort()
      .join("|");

    const fingerprint = `${normalizedTitle}::${normalizedArtists}`;

    if (seenFingerprints.has(fingerprint)) {
      // It's a duplicate. Group by URI to prepare for removal
      const existingRemoval = tracksToRemove.find((item) => item.uri === track.uri);
      if (existingRemoval) {
        existingRemoval.positions.push(track.position);
      } else {
        tracksToRemove.push({
          uri: track.uri,
          positions: [track.position],
        });
      }
      duplicatesInfo.push(track);
    } else {
      seenFingerprints.set(fingerprint, track);
    }
  }

  return {
    tracksToRemove,
    duplicatesInfo,
  };
}

// Remove duplicates from a playlist
export async function removeDuplicatesFromPlaylist(
  accessToken: string,
  playlistId: string,
  tracksToRemove: { uri: string; positions: number[] }[],
  originalTracks: SpotifyTrack[]
): Promise<number> {
  if (tracksToRemove.length === 0) return 0;

  // 1. Collect all unique URIs that we are deleting
  const removedUris = new Set(tracksToRemove.map((item) => item.uri));

  // 2. Call Spotify DELETE API to remove these URIs in batches of up to 100
  const removedUrisArray = Array.from(removedUris);
  const batchSize = 100;
  for (let i = 0; i < removedUrisArray.length; i += batchSize) {
    const batch = removedUrisArray.slice(i, i + batchSize).map((uri) => ({ uri }));
    
    await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, accessToken, {
      method: "DELETE",
      body: JSON.stringify({
        tracks: batch,
      }),
    });
  }

  // 3. Construct the desired final tracks array in memory (filtering duplicates)
  const seenFingerprints = new Set<string>();
  const finalTracks: SpotifyTrack[] = [];
  for (const track of originalTracks) {
    const normalizedTitle = track.title.toLowerCase().trim();
    const normalizedArtists = track.artists
      .map((a) => a.toLowerCase().trim())
      .sort()
      .join("|");
    const fingerprint = `${normalizedTitle}::${normalizedArtists}`;

    if (!seenFingerprints.has(fingerprint)) {
      seenFingerprints.add(fingerprint);
      finalTracks.push(track);
    }
  }

  // 4. Iterate through the desired final tracks list and insert any tracks whose URIs were deleted
  // at their target index. Keep our local representation in sync so we always insert at the correct index.
  const currentPlaylist = originalTracks.filter((t) => !removedUris.has(t.uri));

  for (let i = 0; i < finalTracks.length; i++) {
    const track = finalTracks[i];
    if (removedUris.has(track.uri)) {
      // The track was deleted from the playlist, so we must add it back at index `i`
      await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, accessToken, {
        method: "POST",
        body: JSON.stringify({
          uris: [track.uri],
          position: i,
        }),
      });
      // Update our local representation to keep subsequent indices in sync
      currentPlaylist.splice(i, 0, track);
    }
  }

  const totalRemoved = tracksToRemove.reduce((sum, item) => sum + item.positions.length, 0);
  return totalRemoved;
}

// Add tracks in batches of 100 (Spotify API limit)
export async function addTracksInBatches(
  accessToken: string,
  playlistId: string,
  trackUris: string[],
  onBatch?: (addedSoFar: number, total: number) => void
): Promise<number> {
  if (trackUris.length === 0) return 0;

  let addedCount = 0;
  const batchSize = 100;

  for (let i = 0; i < trackUris.length; i += batchSize) {
    if (i > 0) {
      await sleep(300);
    }
    const batch = trackUris.slice(i, i + batchSize);
    await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, accessToken, {
      method: "POST",
      body: JSON.stringify({
        uris: batch,
      }),
    });
    addedCount += batch.length;
    onBatch?.(addedCount, trackUris.length);
  }

  return addedCount;
}

// Replace all tracks in playlist with a new ordered list of URIs
export async function reorderPlaylistTracks(
  accessToken: string,
  playlistId: string,
  trackUris: string[]
): Promise<number> {
  if (trackUris.length === 0) {
    await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, accessToken, {
      method: "PUT",
      body: JSON.stringify({ uris: [] }),
    });
    return 0;
  }

  // Spotify PUT endpoint replaces items (up to 100)
  const firstBatch = trackUris.slice(0, 100);
  await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, accessToken, {
    method: "PUT",
    body: JSON.stringify({
      uris: firstBatch,
    }),
  });

  // If there are more than 100 tracks, wait briefly for Spotify's async backend state to register,
  // then append the remaining tracks in batches of 100
  if (trackUris.length > 100) {
    await sleep(500);
    const remainingUris = trackUris.slice(100);
    await addTracksInBatches(accessToken, playlistId, remainingUris);
  }

  return trackUris.length;
}


// Add/Position a track in a playlist (exact implementation of add_track_to_playlist from client.py)
//
// `currentTracks` is an optional caller-owned snapshot of the playlist. When given,
// it is used instead of re-fetching the playlist, and is updated in place to mirror
// the write so it can be reused for the next call against the same playlist.
export async function addTrackToPlaylist(
  accessToken: string,
  trackId: string,
  playlistId: string,
  position?: number,
  currentTracks?: SpotifyTrack[]
): Promise<boolean> {
  const trackUri = `spotify:track:${trackId}`;

  // 1. Fetch current tracks in target playlist (unless the caller supplied them)
  const tracks = currentTracks ?? (await getPlaylistTracks(accessToken, playlistId));
  const trackIndex = tracks.findIndex((t) => t.id === trackId);
  const newEntry: SpotifyTrack = {
    id: trackId,
    title: "",
    artists: [],
    uri: trackUri,
    added_at: new Date().toISOString(),
    position: -1,
  };

  if (position !== undefined) {
    // Track is already present in the playlist at the requested position
    if (position === trackIndex) {
      console.log(`Track already present at position ${position}`);
      return false;
    }

    // Track is not present in the playlist
    if (trackIndex === -1) {
      console.log(`Track not present; adding to playlist at position ${position}`);
      await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, accessToken, {
        method: "POST",
        body: JSON.stringify({
          uris: [trackUri],
          position: position,
        }),
      });
      // Spotify clamps an out-of-range position to the end of the playlist
      tracks.splice(Math.min(position, tracks.length), 0, newEntry);
      return true;
    }

    // Track is present but at a different position
    console.log(`Track present, but not at position ${position}; moving to correct position`);
    // reorder items in playlist
    // range_start is the index of the first item to be reordered
    // insert_before is the position where the items should be inserted
    await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, accessToken, {
      method: "PUT",
      body: JSON.stringify({
        range_start: trackIndex,
        insert_before: position,
        range_length: 1,
      }),
    });
    // Mirror Spotify's semantics: insert_before indexes the pre-move list,
    // so moving an item down lands it one slot above insert_before.
    const [moved] = tracks.splice(trackIndex, 1);
    const destination = position > trackIndex ? position - 1 : position;
    tracks.splice(Math.min(destination, tracks.length), 0, moved);
    return false;
  }

  // Position is not provided, add to the end of playlist
  if (trackIndex > -1) {
    console.log("Track already present");
    return false;
  }

  console.log("Track not present; adding to end of playlist.");
  await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, accessToken, {
    method: "POST",
    body: JSON.stringify({
      uris: [trackUri],
    }),
  });
  tracks.push(newEntry);
  return true;
}

// Remove tracks starting from a certain index (implementation of remove_playlist_tracks from client.py)
//
// `currentTracks` works as in addTrackToPlaylist: when given it is used instead of
// re-fetching, and is updated in place to reflect the removal.
export async function removePlaylistTracks(
  accessToken: string,
  playlistId: string,
  startIndex: number = 0,
  currentTracks?: SpotifyTrack[]
): Promise<string[]> {
  const tracks = currentTracks ?? (await getPlaylistTracks(accessToken, playlistId));
  const tracksToProcess = tracks.slice(startIndex);
  
  if (tracksToProcess.length === 0) {
    console.log("No tracks to delete");
    return [];
  }

  const trackIds = tracksToProcess.map((t) => t.id);
  const trackUris = tracksToProcess.map((t) => t.uri);

  // Spotify delete accepts format: { tracks: [{ uri: string }] }
  // Since we want to remove all occurrences of these items, we can batch it 100 at a time.
  const batchSize = 100;
  for (let i = 0; i < trackUris.length; i += batchSize) {
    const batchUris = trackUris.slice(i, i + batchSize);
    const bodyTracks = batchUris.map((uri) => ({ uri }));
    
    await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, accessToken, {
      method: "DELETE",
      body: JSON.stringify({
        tracks: bodyTracks,
      }),
    });
  }

  // DELETE by URI removes every occurrence, including any earlier in the playlist
  const removedUris = new Set(trackUris);
  const remaining = tracks.filter((t) => !removedUris.has(t.uri));
  tracks.splice(0, tracks.length, ...remaining);

  return trackIds;
}

// Remove every track from a playlist with a single request
export async function clearPlaylist(accessToken: string, playlistId: string): Promise<void> {
  await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, accessToken, {
    method: "PUT",
    body: JSON.stringify({ uris: [] }),
  });
}

// Copy tracks to target playlist (implementation of copy_tracks_to_playlist from client.py)
// Note: This method now resolves the issue of Spotify-authored/curated playlists!
// Because we use the token's read permissions to fetch tracks and write permissions to add tracks,
// we can fetch from ANY public playlist and copy to any user-owned playlist.
export interface CopyProgressEvent {
  type: "log" | "progress";
  message?: string;
  /** Tracks added to the target so far (cumulative across all sources). */
  added?: number;
  /** Total tracks planned to add so far (grows as each source is scanned). */
  total?: number;
}

export async function copyTracksToPlaylist(
  accessToken: string,
  sourcePlaylistIds: string[],
  targetPlaylistId: string,
  allowDuplicates: boolean = false,
  onProgress?: (event: CopyProgressEvent) => void
): Promise<{ totalCopied: number; details: string[] }> {
  const logDetails: string[] = [];
  const log = (message: string) => {
    logDetails.push(message);
    onProgress?.({ type: "log", message });
  };
  log(`Starting copy operation to target playlist: ${targetPlaylistId}`);

  let existingTargetTrackUris = new Set<string>();
  if (!allowDuplicates) {
    // 1. Fetch tracks from the target playlist ONCE
    log("Fetching existing tracks from the target playlist...");
    const targetTracks = await getPlaylistTracks(accessToken, targetPlaylistId);
    existingTargetTrackUris = new Set(targetTracks.map((t) => t.uri));
  } else {
    log("Allowing duplicates (copying all tracks without filtering)...");
  }

  let totalAddedCount = 0;
  let totalPlannedCount = 0;

  // 2. Iterate through each source playlist
  for (const sourceId of sourcePlaylistIds) {
    let sourcePlaylistName = `ID: ${sourceId}`;
    let sourceTracks: SpotifyTrack[] = [];

    try {
      // Attempt to get the playlist name. If it is Spotify-curated, this will succeed
      // as long as it's public. If it fails, we catch the error but still try to fetch the tracks.
      const sourceInfo = await getPlaylist(accessToken, sourceId).catch(() => null);
      if (sourceInfo) {
        sourcePlaylistName = sourceInfo.name;
      }
      log(`Processing source playlist: '${sourcePlaylistName}' (${sourceId})`);
    } catch {
      log(`Warning: Could not fetch info for source playlist ID: ${sourceId}. Trying to fetch tracks directly.`);
    }

    try {
      sourceTracks = await getPlaylistTracks(accessToken, sourceId);
    } catch {
      log(`Error fetching tracks for source playlist ID ${sourceId}. Skipping.`);
      continue;
    }

    if (sourceTracks.length === 0) {
      log(`  Source playlist '${sourcePlaylistName}' is empty or could not fetch tracks.`);
      continue;
    }

    // Extract URIs
    const currentSourceUris = sourceTracks.map((t) => t.uri);
    
    let tracksToAddUris: string[];
    if (allowDuplicates) {
      tracksToAddUris = currentSourceUris;
    } else {
      // Filter out duplicates (already in target)
      const nonDuplicateUris = currentSourceUris.filter((uri) => !existingTargetTrackUris.has(uri));
      // Remove duplicates within the source playlist itself to avoid inserting the same track twice
      tracksToAddUris = Array.from(new Set(nonDuplicateUris));
    }

    if (tracksToAddUris.length === 0) {
      log(`  All tracks from '${sourcePlaylistName}' already exist in the target. No new tracks to copy.`);
      continue;
    }

    log(`  Identified ${tracksToAddUris.length} track(s) from '${sourcePlaylistName}' to add.`);

    // Batch add to target playlist, reporting progress after each batch of 100
    totalPlannedCount += tracksToAddUris.length;
    onProgress?.({ type: "progress", added: totalAddedCount, total: totalPlannedCount });
    const addedCount = await addTracksInBatches(
      accessToken,
      targetPlaylistId,
      tracksToAddUris,
      (addedSoFar) =>
        onProgress?.({
          type: "progress",
          added: totalAddedCount + addedSoFar,
          total: totalPlannedCount,
        })
    );
    totalAddedCount += addedCount;
    log(`  Successfully copied ${addedCount} track(s) from '${sourcePlaylistName}'.`);

    // Update existing target URIs to avoid duplicates in subsequent sources
    if (!allowDuplicates) {
      tracksToAddUris.forEach((uri) => existingTargetTrackUris.add(uri));
    }
  }

  log(`Copy operation completed. Total ${totalAddedCount} tracks added.`);

  return {
    totalCopied: totalAddedCount,
    details: logDetails,
  };
}

// Search Spotify for a track
export async function searchSpotifyTrack(
  accessToken: string,
  query: string,
  limit = 5
): Promise<{ id: string; title: string; artists: string[]; image?: string; uri: string }[]> {
  const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track&limit=${limit}`;
  const data = await spotifyFetch(url, accessToken);

  if (!data || !data.tracks || !data.tracks.items) {
    return [];
  }

  return data.tracks.items.map((item: {
    id: string;
    name: string;
    artists: { name: string }[];
    album: { images?: { url: string }[] };
    uri: string;
  }) => ({
    id: item.id,
    title: item.name,
    artists: item.artists.map((a) => a.name),
    image: item.album.images?.[0]?.url || item.album.images?.[1]?.url || item.album.images?.[2]?.url,
    uri: item.uri,
  }));
}
