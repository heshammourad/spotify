"use client";

import { useState } from "react";
import { useFetchData } from "@/hooks/useFetchData";
import { AlertTriangle, ExternalLink, Wand2 } from "lucide-react";
import CircularProgress from "@mui/material/CircularProgress";
import { ToastNotification, ToastState } from "@/components/ToastNotification";
import { CustomConfirmationDialog } from "@/app/playlists/components/CustomConfirmationDialog";
import { ChartAccordionItem } from "@/app/update-charts/components/ChartAccordionItem";
import { AttentionSongRow } from "@/app/update-charts/components/AttentionSongRow";
import { useSongMapping } from "@/app/update-charts/useSongMapping";
import type { RequestSong } from "@/app/update-charts/types";
import type { YearEndCreateResult } from "@/app/api/year-end/create/route";
import { BASE_PATH } from "@/lib/config";

interface YearEndChart {
  id: string;
  /** Chart name as used in the playlist, e.g. "Hot Country Songs". */
  name: string;
  /** Full playlist name, e.g. "2026 Year-End Hot Country Songs". */
  playlistName: string;
  published: boolean;
  existingPlaylist: { id: string; trackCount: number | null } | null;
  stale: string | null;
  error?: string;
  songs: RequestSong[];
}

const CURRENT_YEAR = new Date().getFullYear();
// Year-end charts cover roughly November to October and post in December, so
// the newest year worth offering is the current one.
const YEARS = Array.from({ length: CURRENT_YEAR - 2000 + 1 }, (_, i) => CURRENT_YEAR - i);

const playlistUrl = (id: string) => `https://open.spotify.com/playlist/${id}`;

/** Track IDs in chart order, minus skipped songs. */
const trackIdsOf = (chart: YearEndChart) =>
  [...chart.songs].sort((a, b) => a.rank - b.rank).flatMap((s) => (s.spotifyId ? [s.spotifyId] : []));

/** What each saved chart's playlist was loaded or last written with, keyed by chart ID. */
const snapshotSaved = (charts: YearEndChart[]) =>
  Object.fromEntries(charts.filter((c) => c.existingPlaylist).map((c) => [c.id, trackIdsOf(c).join(",")]));

export default function YearEndChartsPage() {
  const [year, setYear] = useState(CURRENT_YEAR);
  const [charts, setCharts] = useState<YearEndChart[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedCharts, setExpandedCharts] = useState<Record<string, boolean>>({});

  const [creating, setCreating] = useState(false);
  const [results, setResults] = useState<YearEndCreateResult[] | null>(null);
  const [savedTracks, setSavedTracks] = useState<Record<string, string>>({});
  const [updatingChart, setUpdatingChart] = useState<string | null>(null);

  const [dialog, setDialog] = useState<{
    isOpen: boolean;
    type: "confirm" | "success" | "info" | "error";
    title: string;
    message: string;
    onConfirm?: () => void;
  }>({ isOpen: false, type: "info", title: "", message: "" });

  const [toast, setToast] = useState<ToastState>({ type: "info", message: "", visible: false });
  const showNotification = (type: ToastState["type"], message: string) => {
    setToast({ type, message, visible: true });
    setTimeout(() => setToast((prev) => ({ ...prev, visible: false })), 4500);
  };

  const mapping = useSongMapping(charts, setCharts, showNotification);

  const fetchYear = async (targetYear: number) => {
    try {
      setLoading(true);
      setError(null);
      setResults(null);

      const res = await fetch(`${BASE_PATH}/api/year-end?year=${targetYear}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Failed to load year-end charts: ${res.statusText}`);
      }

      const loaded: YearEndChart[] = data.charts || [];
      setCharts(loaded);
      setSavedTracks(snapshotSaved(loaded));
      setExpandedCharts({});
      mapping.prefillSearchQueries(loaded);
    } catch (err) {
      console.error(err);
      setError(err instanceof Error ? err.message : "Failed to load year-end charts.");
    } finally {
      setLoading(false);
    }
  };

  useFetchData(() => fetchYear(year), []);

  const handleYearChange = (newYear: number) => {
    setYear(newYear);
    fetchYear(newYear);
  };

  // Charts that still need a playlist this year. Matching only matters for these.
  const toCreate = charts.filter((c) => c.published && !c.existingPlaylist && c.songs.length > 0);
  const unresolvedToCreate = toCreate.reduce((n, c) => n + c.songs.filter((s) => !s.isMapped).length, 0);
  // Saved charts whose songs were re-matched since loading (e.g. to swap an
  // unplayable version): their playlists can be rewritten in place.
  const changedSaved = charts.filter(
    (c) =>
      c.existingPlaylist &&
      savedTracks[c.id] !== undefined &&
      (c.songs.some((s) => !s.isMapped) || trackIdsOf(c).join(",") !== savedTracks[c.id])
  );
  const attentionSongs = mapping.attentionSongs.filter((a) =>
    a.charts.some((c) => toCreate.some((t) => t.id === c.id) || changedSaved.some((t) => t.id === c.id))
  );
  const unpublished = charts.filter((c) => !c.published && !c.error);

  const handleCreate = () => {
    if (unresolvedToCreate > 0) {
      showNotification("error", `Match or skip the ${unresolvedToCreate} unmapped songs first.`);
      return;
    }
    const names = toCreate.map((c) => `• ${c.playlistName} (${c.songs.filter((s) => s.spotifyId).length} songs)`);
    setDialog({
      isOpen: true,
      type: "confirm",
      title: `Create ${toCreate.length} playlist${toCreate.length === 1 ? "" : "s"}`,
      message: `These public playlists will be created in your Spotify library:\n\n${names.join("\n")}`,
      onConfirm: executeCreate,
    });
  };

  const executeCreate = async () => {
    setCreating(true);
    setResults(null);
    try {
      const res = await fetch(`${BASE_PATH}/api/year-end/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          year,
          charts: toCreate.map((c) => ({
            id: c.id,
            trackIds: trackIdsOf(c),
          })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Failed to create playlists: ${res.statusText}`);
      }

      const created: YearEndCreateResult[] = data.results || [];
      setResults(created);

      // Reflect the new playlists so the page doesn't offer to create them again.
      const next = charts.map((c) => {
        const r = created.find((x) => x.id === c.id && x.playlistId && x.status !== "failed");
        return r ? { ...c, existingPlaylist: { id: r.playlistId!, trackCount: r.trackCount ?? null } } : c;
      });
      setCharts(next);
      setSavedTracks((prev) => ({ ...snapshotSaved(next), ...prev }));

      const failed = created.filter((r) => r.status === "failed");
      if (failed.length > 0) {
        showNotification("error", `${failed.length} playlist${failed.length === 1 ? "" : "s"} failed. See the results below.`);
      } else {
        showNotification("success", `Created ${created.filter((r) => r.status === "created").length} playlists.`);
      }
    } catch (err) {
      console.error(err);
      showNotification("error", err instanceof Error ? err.message : "Failed to create playlists.");
    } finally {
      setCreating(false);
    }
  };

  const handleUpdate = async (chart: YearEndChart) => {
    const trackIds = trackIdsOf(chart);
    setUpdatingChart(chart.id);
    try {
      const res = await fetch(`${BASE_PATH}/api/year-end/update`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ year, chartId: chart.id, trackIds }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Failed to update playlist: ${res.statusText}`);
      }
      setSavedTracks((prev) => ({ ...prev, [chart.id]: trackIds.join(",") }));
      setCharts((prev) =>
        prev.map((c) =>
          c.id === chart.id ? { ...c, existingPlaylist: { id: data.playlistId, trackCount: data.trackCount ?? null } } : c
        )
      );
      showNotification("success", `Updated ${chart.playlistName} (${data.trackCount} songs).`);
    } catch (err) {
      console.error(err);
      showNotification("error", err instanceof Error ? err.message : "Failed to update playlist.");
    } finally {
      setUpdatingChart(null);
    }
  };

  const chartStatusBadge = (chart: YearEndChart) => {
    if (chart.error) return <span className="badge badge-danger">Unavailable</span>;
    if (!chart.published) return <span className="badge badge-secondary">Not published yet</span>;
    if (chart.existingPlaylist) return <span className="badge badge-success">Saved</span>;
    return (
      <span className="badge" style={{ background: "rgba(240, 173, 78, 0.15)", color: "#f0ad4e" }}>
        Not saved
      </span>
    );
  };

  const chartSubtitle = (chart: YearEndChart) => {
    if (chart.existingPlaylist) {
      return (
        <a
          href={playlistUrl(chart.existingPlaylist.id)}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          style={{ color: "var(--spotify-green)", display: "inline-flex", alignItems: "center", gap: "4px" }}
        >
          {chart.playlistName}
          {chart.existingPlaylist.trackCount != null && ` · ${chart.existingPlaylist.trackCount} songs`}
          <ExternalLink size={12} />
        </a>
      );
    }
    if (!chart.published) return <>Billboard hasn&apos;t posted this chart for {year} yet.</>;
    return (
      <>
        {chart.songs.length} songs → <span style={{ color: "#fff" }}>{chart.playlistName}</span>
      </>
    );
  };

  const busy = loading || creating || !!updatingChart || !!mapping.autoMatchProgress;

  return (
    <div className="animated-fade-in" style={{ display: "flex", flexDirection: "column", gap: "24px" }} id="year-end-page">
      <ToastNotification toast={toast} />

      {/* Header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "16px" }}>
        <div>
          <h1 style={{ fontSize: "2.25rem", fontWeight: 800 }}>Year-End Charts</h1>
          <p style={{ color: "var(--text-secondary)", marginTop: "4px" }}>
            Save Billboard&apos;s year-end genre charts as &quot;{year} Year-End …&quot; playlists, in chart order.
          </p>
        </div>
        <div style={{ display: "flex", gap: "12px", alignItems: "center" }}>
          <label htmlFor="year-select" className="form-label" style={{ margin: 0 }}>
            Year
          </label>
          <select
            id="year-select"
            className="form-input"
            style={{ width: "auto" }}
            value={year}
            disabled={busy}
            onChange={(e) => handleYearChange(Number(e.target.value))}
          >
            {YEARS.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
          <button className="btn btn-secondary" onClick={() => fetchYear(year)} disabled={busy} id="refetch-year-end-btn">
            {loading ? <CircularProgress size={16} color="inherit" /> : "Refetch"}
          </button>
        </div>
      </div>

      {loading && (
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", padding: "100px 0", gap: "16px" }}>
          <CircularProgress size={48} style={{ color: "var(--spotify-green)" }} />
          <p style={{ color: "var(--text-secondary)", fontSize: "0.95rem" }}>
            Scraping Billboard&apos;s {year} year-end charts &amp; loading saved matches...
          </p>
        </div>
      )}

      {error && !loading && (
        <div className="glass-panel" style={{ padding: "32px", textAlign: "center", border: "1px solid var(--danger)" }}>
          <AlertTriangle size={48} style={{ color: "var(--danger)", margin: "0 auto 16px auto" }} />
          <h3 style={{ fontSize: "1.25rem", marginBottom: "8px" }}>Failed to load year-end charts</h3>
          <p style={{ color: "var(--text-secondary)", marginBottom: "20px" }}>{error}</p>
          <button className="btn btn-primary" onClick={() => fetchYear(year)}>
            Try Again
          </button>
        </div>
      )}

      {!loading && !error && unpublished.length === charts.length && charts.length > 0 && (
        <div className="glass-panel" style={{ padding: "24px", textAlign: "center" }}>
          <p style={{ color: "var(--text-secondary)" }}>
            Billboard hasn&apos;t posted the {year} year-end charts yet. They usually appear in December.
          </p>
        </div>
      )}

      {/* Unmapped songs across the charts still to be saved */}
      {!loading && !error && attentionSongs.length > 0 && (
        <div
          className="glass-panel"
          style={{ display: "flex", flexDirection: "column", gap: "16px", border: "1px solid rgba(233, 20, 41, 0.2)" }}
          id="attention-panel"
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <span className="badge badge-danger" style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                <AlertTriangle size={12} /> Attention Required
              </span>
              <h2 style={{ fontSize: "1.25rem", fontWeight: 700 }}>Unmapped Songs ({attentionSongs.length})</h2>
            </div>
            <button
              className="btn btn-primary"
              onClick={mapping.autoMatchUnmapped}
              disabled={busy}
              id="auto-match-btn"
              title="Search Spotify for each song and save exact title + artist matches"
            >
              {mapping.autoMatchProgress ? (
                <>
                  <CircularProgress size={14} color="inherit" /> {mapping.autoMatchProgress.done}/
                  {mapping.autoMatchProgress.total}
                </>
              ) : (
                <>
                  <Wand2 size={16} /> Auto-match
                </>
              )}
            </button>
          </div>
          <p style={{ color: "var(--text-secondary)", fontSize: "0.9rem" }}>
            These songs aren&apos;t in your song cache yet. Auto-match saves exact title and artist matches from Spotify
            search and leaves the rest with search results for you to pick. Matches are saved for the weekly sync too.
          </p>
          <div className="table-container" style={{ maxHeight: "500px", overflowY: "auto" }}>
            <table className="custom-table">
              <thead>
                <tr>
                  <th>Song</th>
                  <th>Appears In</th>
                  <th style={{ width: "280px" }}>Spotify Mapping</th>
                  <th style={{ width: "125px" }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {attentionSongs.map(({ song, charts: songCharts, stateKey, representativeChartId }) => (
                  <AttentionSongRow
                    key={stateKey}
                    song={song}
                    appearsInCharts={songCharts}
                    stateKey={stateKey}
                    representativeChartId={representativeChartId}
                    searchQuery={mapping.searchQueries[stateKey] || ""}
                    searchResults={mapping.searchResults[stateKey] || []}
                    isSearching={mapping.searching[stateKey] || false}
                    manualLink={mapping.manualLinks[stateKey] || ""}
                    onSearchQueryChange={(key, q) => mapping.setSearchQueries((prev) => ({ ...prev, [key]: q }))}
                    onManualLinkChange={(key, link) => mapping.setManualLinks((prev) => ({ ...prev, [key]: link }))}
                    onSearchSong={mapping.handleSearchSong}
                    onMapSong={mapping.handleMapSong}
                    onManualMap={mapping.handleManualMap}
                    onSkipSong={mapping.handleSkipSong}
                    onClearSearchResults={mapping.clearSearchResults}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Charts */}
      {!loading && !error && (
        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }} id="year-end-charts-list">
          {charts.map((chart) => (
            <ChartAccordionItem
              key={chart.id}
              chart={{ ...chart, isUpToDate: !!chart.existingPlaylist }}
              title={chart.name}
              subtitle={chartSubtitle(chart)}
              statusBadge={chartStatusBadge(chart)}
              showPrevRank={false}
              isExpanded={!!expandedCharts[chart.id]}
              onToggleExpanded={() => setExpandedCharts((prev) => ({ ...prev, [chart.id]: !prev[chart.id] }))}
              searchQueries={mapping.searchQueries}
              searchResults={mapping.searchResults}
              searching={mapping.searching}
              manualLinks={mapping.manualLinks}
              onSearchQueryChange={(key, q) => mapping.setSearchQueries((prev) => ({ ...prev, [key]: q }))}
              onManualLinkChange={(key, link) => mapping.setManualLinks((prev) => ({ ...prev, [key]: link }))}
              onSearchSong={mapping.handleSearchSong}
              onMapSong={mapping.handleMapSong}
              onManualMap={mapping.handleManualMap}
              onSkipSong={mapping.handleSkipSong}
              onResetMapping={mapping.handleResetMapping}
              onClearSearchResults={mapping.clearSearchResults}
            />
          ))}
        </div>
      )}

      {/* Create */}
      {/* Saved playlists with changed matches */}
      {!loading && !error && changedSaved.length > 0 && (
        <div className="glass-panel" style={{ display: "flex", flexDirection: "column", gap: "16px" }} id="year-end-update-panel">
          <div>
            <h2 style={{ fontSize: "1.25rem", fontWeight: 700 }}>Update Saved Playlists</h2>
            <p style={{ color: "var(--text-secondary)", fontSize: "0.9rem", marginTop: "4px" }}>
              You changed matches on charts that are already saved. Updating rewrites the playlist with the current
              matches, in chart order.
            </p>
          </div>
          <ul style={{ display: "flex", flexDirection: "column", gap: "10px", listStyle: "none", padding: 0 }}>
            {changedSaved.map((c) => {
              const unmapped = c.songs.filter((s) => !s.isMapped).length;
              return (
                <li key={c.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                  <span>
                    {c.playlistName}
                    {unmapped > 0 && (
                      <span style={{ color: "var(--text-secondary)", fontSize: "0.85rem" }}>
                        {" "}
                        · match or skip {unmapped} song{unmapped === 1 ? "" : "s"} first
                      </span>
                    )}
                  </span>
                  <button
                    className="btn btn-primary"
                    onClick={() => handleUpdate(c)}
                    disabled={busy || unmapped > 0}
                    id={`update-year-end-${c.id}`}
                  >
                    {updatingChart === c.id ? <CircularProgress size={16} color="inherit" /> : "Update Playlist"}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {!loading && !error && (toCreate.length > 0 || results) && (
        <div className="glass-panel" style={{ display: "flex", flexDirection: "column", gap: "16px" }} id="year-end-create-panel">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "16px", flexWrap: "wrap" }}>
            <div>
              <h2 style={{ fontSize: "1.25rem", fontWeight: 700 }}>Save to Spotify</h2>
              <p style={{ color: "var(--text-secondary)", fontSize: "0.9rem", marginTop: "4px" }}>
                {toCreate.length === 0
                  ? `All available ${year} year-end charts are saved.`
                  : unresolvedToCreate > 0
                    ? `${unresolvedToCreate} songs still need a match (or skip) before creating ${toCreate.length} playlists.`
                    : `Ready to create ${toCreate.length} public playlist${toCreate.length === 1 ? "" : "s"}.`}
              </p>
            </div>
            {toCreate.length > 0 && (
              <button
                className="btn btn-primary"
                onClick={handleCreate}
                disabled={busy || unresolvedToCreate > 0}
                id="create-year-end-btn"
              >
                {creating ? <CircularProgress size={16} color="inherit" /> : `Create ${toCreate.length} Playlists`}
              </button>
            )}
          </div>

          {results && (
            <ul style={{ display: "flex", flexDirection: "column", gap: "8px", listStyle: "none", padding: 0 }}>
              {results.map((r) => (
                <li key={r.id} style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                  {r.status === "created" && <span className="badge badge-success">Created</span>}
                  {r.status === "exists" && <span className="badge badge-secondary">Already existed</span>}
                  {r.status === "failed" && <span className="badge badge-danger">Failed</span>}
                  {r.playlistId ? (
                    <a href={playlistUrl(r.playlistId)} target="_blank" rel="noopener noreferrer" style={{ color: "var(--spotify-green)" }}>
                      {r.playlistName}
                    </a>
                  ) : (
                    <span>{r.playlistName}</span>
                  )}
                  {r.trackCount != null && <span style={{ color: "var(--text-secondary)" }}>· {r.trackCount} songs</span>}
                  {r.error && (
                    <span style={{ color: "var(--danger)", fontSize: "0.85rem" }}>
                      {r.playlistId ? "Playlist was created but adding songs failed: " : ""}
                      {r.error}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <CustomConfirmationDialog dialog={dialog} onClose={() => setDialog((prev) => ({ ...prev, isOpen: false }))} />
    </div>
  );
}
