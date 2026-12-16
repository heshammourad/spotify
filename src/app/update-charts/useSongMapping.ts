"use client";

import { useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { BASE_PATH } from "@/lib/config";
import type { ToastState } from "@/components/ToastNotification";
import { isConfidentMatch } from "@/lib/songMatch";
import { RequestSong, SpotifySearchResult } from "./types";

/** The part of a chart the song-matching flow needs. */
export interface MappableChart {
  id: string;
  name: string;
  songs: RequestSong[];
}

export interface AttentionSong {
  song: RequestSong;
  charts: { id: string; name: string }[];
  stateKey: string;
  representativeChartId: string;
}

type Notify = (type: ToastState["type"], message: string) => void;

const songKeyOf = (chartId: string, song: RequestSong) => `${chartId}-${song.rank}`;
const sameSong = (a: RequestSong, b: RequestSong) =>
  a.title.toLowerCase().trim() === b.title.toLowerCase().trim() &&
  a.artist.toLowerCase().trim() === b.artist.toLowerCase().trim();

/**
 * Song-to-Spotify matching shared by the weekly and year-end chart pages:
 * search, pick a result, paste a link, skip, or reset, with mappings saved to
 * the song cache and applied to every chart the song appears in.
 */
export function useSongMapping<C extends MappableChart>(
  charts: C[],
  setCharts: Dispatch<SetStateAction<C[]>>,
  notify: Notify
) {
  const [searchQueries, setSearchQueries] = useState<Record<string, string>>({});
  const [searchResults, setSearchResults] = useState<Record<string, SpotifySearchResult[]>>({});
  const [searching, setSearching] = useState<Record<string, boolean>>({});
  const [manualLinks, setManualLinks] = useState<Record<string, string>>({});

  /** Pre-fill each song's search box with "title artist". */
  const prefillSearchQueries = (loaded: MappableChart[]) => {
    setSearchQueries((prev) => {
      const next = { ...prev };
      loaded.forEach((c) =>
        c.songs.forEach((song) => {
          next[songKeyOf(c.id, song)] = `${song.title} ${song.artist}`;
        })
      );
      return next;
    });
  };

  const clearSearchResults = (songKey: string) =>
    setSearchResults((prev) => {
      const copy = { ...prev };
      delete copy[songKey];
      return copy;
    });

  const updateMatchingSongs = (song: RequestSong, patch: Partial<RequestSong>) =>
    setCharts((prev) =>
      prev.map((c) => ({
        ...c,
        songs: c.songs.map((s) => (sameSong(s, song) ? { ...s, ...patch } : s)),
      }))
    );

  const fetchSearchResults = async (query: string): Promise<SpotifySearchResult[]> => {
    const res = await fetch(`${BASE_PATH}/api/charts/search?q=${encodeURIComponent(query)}`);
    if (!res.ok) {
      throw new Error(`Search failed: ${res.statusText}`);
    }
    const data = await res.json();
    return data.results || [];
  };

  const handleSearchSong = async (chartId: string, song: RequestSong) => {
    const songKey = songKeyOf(chartId, song);
    const query = searchQueries[songKey] || `${song.title} ${song.artist}`;

    setSearching((prev) => ({ ...prev, [songKey]: true }));
    try {
      const results = await fetchSearchResults(query);
      setSearchResults((prev) => ({ ...prev, [songKey]: results }));
      if (results.length === 0) {
        notify("warning", "No matches found on Spotify. Try editing the search query.");
      }
    } catch (err) {
      console.error(err);
      notify("error", err instanceof Error ? err.message : "Search failed.");
    } finally {
      setSearching((prev) => ({ ...prev, [songKey]: false }));
    }
  };

  /** Save the mapping to the song cache and apply it to every chart. Returns success. */
  const saveMapping = async (song: RequestSong, spotifyId: string): Promise<boolean> => {
    const res = await fetch(`${BASE_PATH}/api/charts/map`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: spotifyId, title: song.title, artists: song.artist }),
    });
    if (!res.ok) {
      throw new Error(`Mapping failed: ${res.statusText}`);
    }
    updateMatchingSongs(song, { spotifyId, isMapped: true });
    return true;
  };

  const handleMapSong = async (chartId: string, song: RequestSong, spotifyId: string) => {
    try {
      await saveMapping(song, spotifyId);
      clearSearchResults(songKeyOf(chartId, song));
      notify("success", `Mapped "${song.title}" to Spotify ID ${spotifyId}`);
    } catch (err) {
      console.error(err);
      notify("error", err instanceof Error ? err.message : "Failed to map song.");
    }
  };

  const handleManualMap = async (chartId: string, song: RequestSong) => {
    const songKey = songKeyOf(chartId, song);
    const link = manualLinks[songKey];

    if (!link) {
      notify("warning", "Please paste a valid Spotify track link or ID first.");
      return;
    }

    // Extract ID (e.g. from URL https://open.spotify.com/track/4PTG3Z6ehGkBF3IGqjVvxR?si=...)
    const match = link.match(/track\/([a-zA-Z0-9]{22})/);
    const spotifyId = match ? match[1] : link.trim();

    if (spotifyId.length !== 22) {
      notify("error", "Invalid Spotify Track ID. Must be 22 characters or a valid share link.");
      return;
    }

    await handleMapSong(chartId, song, spotifyId);
    setManualLinks((prev) => ({ ...prev, [songKey]: "" }));
  };

  // Skipping isn't saved: an empty ID means "leave this song out" for this run only.
  const handleSkipSong = (_chartId: string, song: RequestSong) => {
    updateMatchingSongs(song, { spotifyId: "", isMapped: true });
    notify("info", `Skipped track "${song.title}". It will not be added to playlists.`);
  };

  const handleResetMapping = (_chartId: string, song: RequestSong) => {
    updateMatchingSongs(song, { spotifyId: null, isMapped: false });
  };

  const unresolvedSongsCount = useMemo(
    () => charts.reduce((count, c) => count + c.songs.filter((s) => !s.isMapped).length, 0),
    [charts]
  );

  // Unmapped songs, deduplicated across charts
  const attentionSongs = useMemo(() => {
    const songMap = new Map<string, AttentionSong>();

    charts.forEach((chart) => {
      chart.songs.forEach((song) => {
        if (song.isMapped) return;
        const key = `${song.title.toLowerCase().trim()}|${song.artist.toLowerCase().trim()}`;
        const current = songMap.get(key);
        if (!current) {
          songMap.set(key, {
            song,
            charts: [{ id: chart.id, name: chart.name }],
            stateKey: songKeyOf(chart.id, song),
            representativeChartId: chart.id,
          });
        } else if (!current.charts.some((c) => c.id === chart.id)) {
          current.charts.push({ id: chart.id, name: chart.name });
        }
      });
    });

    return Array.from(songMap.values());
  }, [charts]);

  const [autoMatchProgress, setAutoMatchProgress] = useState<{ done: number; total: number } | null>(null);

  /**
   * Search Spotify for every unmapped song. Confident matches (same title, lead
   * artist credited) are saved straight away; the rest keep their search
   * results on screen so a person can pick.
   */
  const autoMatchUnmapped = async () => {
    const pending = attentionSongs;
    if (pending.length === 0) return;

    let done = 0;
    let matched = 0;
    let failed = 0;
    setAutoMatchProgress({ done, total: pending.length });

    const queue = [...pending];
    // A few at a time: Spotify's search rate limit is per app, not per user.
    const worker = async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const { song, stateKey } = item;
        try {
          const results = await fetchSearchResults(`${song.title} ${song.artist}`);
          const best = results.find((r) => isConfidentMatch(song, r));
          if (best && (await saveMapping(song, best.id))) {
            matched++;
            clearSearchResults(stateKey);
          } else {
            setSearchResults((prev) => ({ ...prev, [stateKey]: results }));
          }
        } catch (err) {
          console.error(`Auto-match failed for "${song.title}":`, err);
          failed++;
        }
        done++;
        setAutoMatchProgress({ done, total: pending.length });
      }
    };
    await Promise.all(Array.from({ length: 3 }, worker));

    setAutoMatchProgress(null);
    const left = pending.length - matched - failed;
    notify(
      failed > 0 ? "warning" : "success",
      `Auto-matched ${matched} of ${pending.length} songs.` +
        (left > 0 ? ` ${left} need you to pick a result.` : "") +
        (failed > 0 ? ` ${failed} searches failed.` : "")
    );
  };

  return {
    searchQueries,
    setSearchQueries,
    searchResults,
    searching,
    manualLinks,
    setManualLinks,
    prefillSearchQueries,
    clearSearchResults,
    handleSearchSong,
    handleMapSong,
    handleManualMap,
    handleSkipSong,
    handleResetMapping,
    unresolvedSongsCount,
    attentionSongs,
    autoMatchUnmapped,
    autoMatchProgress,
  };
}
