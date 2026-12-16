/** Matching a Billboard chart entry to a Spotify search result. */

// Spotify titles that are a different recording than the chart hit.
const ALT_VERSION = /\b(remix|mix|live|acoustic|sped up|slowed|version|edit|instrumental|karaoke|demo)\b/i;

// Loose comparison: case, accents, punctuation and "(feat. ...)" suffixes
// differ between Billboard and Spotify.
export const normalizeTitle = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s*[([](feat|ft|with)\.?\s[^)\]]*[)\]]/g, "")
    .replace(/\s+-\s+.*$/, "") // "Song - From the film"
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// Billboard joins credits with "&", "Featuring", "X", "," and "With".
const leadArtist = (artist: string) =>
  normalizeTitle(artist.split(/\s+(?:featuring|feat\.?|ft\.?|with|x|&)\s+|,\s*/i)[0] || artist);

/**
 * A search result is a confident match when the title is the same and the
 * chart's lead artist is one of the track's artists. Anything looser is left
 * for a person to pick.
 */
export function isConfidentMatch(
  chart: { title: string; artist: string },
  result: { title: string; artists: string[] }
) {
  // normalizeTitle() drops " - ..." and "(feat ...)" suffixes, so check this
  // first: "Song - Remix" must not pass for "Song" unless the chart names it.
  if (ALT_VERSION.test(result.title) && !ALT_VERSION.test(chart.title)) return false;
  if (normalizeTitle(result.title) !== normalizeTitle(chart.title)) return false;
  const lead = leadArtist(chart.artist);
  return result.artists.some((a) => normalizeTitle(a) === lead);
}
