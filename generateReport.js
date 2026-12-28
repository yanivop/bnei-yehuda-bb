#!/usr/bin/env node
/**
 * Bnei Yehuda Basketball – HTML Report Generator
 * Fetches all remaining season matches and writes a self-contained report.html
 */

import { writeFileSync } from "fs";

const CONFIG = {
  // Routed through a Cloudflare Worker proxy (see local-automation/cf-worker-proxy.js) —
  // ibasketball.co.il's WAF blocks GitHub Actions' IP ranges directly.
  baseUrl: "https://ibba-proxy.yanivop.workers.dev/wp-json/sportspress/v2",
  seasonId: "119888",
  clubId: "715472",
  perPage: 100,
};

// ─── Config: leagues to exclude from the report ──────────────────────────────
const EXCLUDED_LEAGUES = new Set([
  "ארצית נשים מרכז",
  "א נשים מרכז",
  "א דן",
  "ב תל אביב",
]);

// Leagues excluded only from conflict detection (still shown in main schedule)
const CONFLICTS_EXCLUDED_PREFIXES = ["קט סל", "נוער מחוזית דן"];

// Leagues excluded from the main schedule, but tracked separately for the
// "optional venues" tab (their home venue frees up when they play away).
const OPTIONAL_VENUE_LEAGUES = new Set([
  "א נשים מרכז",
  "א דן",
  "ב תל אביב",
]);

// ─── Config: games available in the transportation request form dropdown ───────
// Update this list whenever the Google Form is updated.
// Format: "[league] | [home team] - [away team]"  (exactly as it appears in the form)
const TRANSPORT_FORM_OPTIONS = new Set([
  "קט סל א בנות תל אביב | הפועל תל אביב דרום - בני יהודה ת\"א",
  "נערים א מחוזית ת\"א | הפועל גבעתיים - בני יהודה תל אביב",
  "נערים ב תל אביב | מכבי רמת גן אברהם - בני יהודה תל אביב",
  "ילדות א תל אביב | הפועל תל אביב - בני יהודה תל אביב",
  "ליגת על נשים | הפועל לב ירושלים - בני יהודה ציונטרוניק",
  "נוער מחוזית דן | מכבי פ\"ת עוזי - בני יהודה ת״א",
  "נערות ב על | הפועל קרית טבעון - בני יהודה תל אביב",
  "ילדות ב תל אביב | עירוני קרית אונו - בני יהודה ת\"א",
  "ילדים א תל אביב | מכבי רמת גן יצחק - בני יהודה תל אביב",
]);

// ─── API ──────────────────────────────────────────────────────────────────────

const RETRY_DELAYS_MS = [1000, 3000, 9000];

async function apiFetch(endpoint, params = {}) {
  const url = new URL(`${CONFIG.baseUrl}/${endpoint}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  let lastError;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    const res = await fetch(url.toString());
    if (res.ok) return { data: await res.json(), headers: res.headers };
    lastError = new Error(`API ${res.status}: ${url}`);
    if (attempt < RETRY_DELAYS_MS.length) {
      const delay = RETRY_DELAYS_MS[attempt];
      console.log(`  ⚠ ${lastError.message} — retrying in ${delay / 1000}s…`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw lastError;
}

function decodeHtml(str) {
  if (!str) return str;
  return str
    .replace(/&quot;/g, '"').replace(/&#34;/g, '"')
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&#039;/g, "'")
    .replace(/&apos;/g, "'").replace(/\u05f4/g, '"').replace(/\u05f3/g, "'");
}

const venueCache = new Map();
async function getVenueName(id) {
  if (!id) return null;
  if (venueCache.has(id)) return venueCache.get(id);
  try {
    const { data } = await apiFetch(`venues/${id}`);
    venueCache.set(id, data.name || null);
    return data.name || null;
  } catch { venueCache.set(id, null); return null; }
}

async function fetchAllMatches() {
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  const allEvents = [];
  let page = 1;
  let totalPages = 1;

  while (page <= totalPages) {
    console.log(`  Fetching page ${page}/${totalPages}…`);
    const { data, headers } = await apiFetch("events", {
      order: "asc", seasons: CONFIG.seasonId, clubs: CONFIG.clubId,
      per_page: CONFIG.perPage, after: from.toISOString(), page,
    });
    totalPages = parseInt(headers.get("x-wp-totalpages") || "1", 10);
    allEvents.push(...data);
    page++;
  }

  // Resolve all venue names in parallel
  const venueIds = [...new Set(allEvents.flatMap(e => e.venues || []))];
  await Promise.all(venueIds.map(getVenueName));

  const normalized = allEvents.map(normalizeEvent);
  const matches = normalized.filter(m => !EXCLUDED_LEAGUES.has(m.league));
  const optionalVenues = buildOptionalVenues(normalized);

  return { matches, optionalVenues };
}

// Most frequent value in an array (used to derive each team's usual home
// venue/time from its actual game history, instead of hardcoding it).
function mode(values) {
  const counts = new Map();
  let best = null, bestCount = 0;
  for (const v of values) {
    const c = (counts.get(v) || 0) + 1;
    counts.set(v, c);
    if (c > bestCount) { bestCount = c; best = v; }
  }
  return best;
}

function addMinutes(timeLabel, delta) {
  const [h, m] = timeLabel.split(":").map(Number);
  const total = ((h * 60 + m + delta) % 1440 + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

// For each of OPTIONAL_VENUE_LEAGUES, find that team's usual home venue/time
// (derived from its home games), then list every away game as a slot where
// that venue frees up: 30 min before the usual home slot, for 2 hours.
function buildOptionalVenues(allMatches) {
  const result = [];

  for (const league of OPTIONAL_VENUE_LEAGUES) {
    const leagueMatches = allMatches.filter(m => m.league === league);
    const homeGames = leagueMatches.filter(m => m.home.includes("בני יהודה"));
    if (homeGames.length === 0) continue;

    const ourTeam = mode(homeGames.map(m => m.home));
    const venue = mode(homeGames.map(m => m.venue).filter(Boolean));
    const slotTime = mode(homeGames.map(m => m.timeLabel));
    if (!venue || !slotTime) continue;

    const availFrom = addMinutes(slotTime, -30);
    const availTo = addMinutes(availFrom, 120);

    const awayGames = leagueMatches.filter(m => m.away.includes("בני יהודה"));
    for (const g of awayGames) {
      result.push({
        date: g.date,
        dateLabel: g.dateLabel,
        timeLabel: g.timeLabel,
        team: ourTeam,
        league,
        opponent: g.home,
        venue,
        availFrom,
        availTo,
        matchUrl: g.matchUrl,
      });
    }
  }

  return result.sort((a, b) => a.date.localeCompare(b.date));
}

function normalizeEvent(raw) {
  const hp = raw.home?.points;
  const ap = raw.away?.points;
  const hasScore = hp !== null && ap !== null && hp !== undefined && ap !== undefined;
  const home = decodeHtml(raw.home?.team) || "—";
  const away = decodeHtml(raw.away?.team) || "—";
  const league = (decodeHtml(raw.league?.name) || "—").replace(/["'״׳]/g, "");
  return {
    id: raw.id,
    date: raw.date,
    dateLabel: formatDateHebrew(raw.date),
    timeLabel: raw.date.slice(11, 16),
    status: raw.status,
    home,
    away,
    homeLink: raw.home?.link || null,
    awayLink: raw.away?.link || null,
    score: hasScore ? `${hp}–${ap}` : null,
    homePoints: hasScore ? hp : null,
    awayPoints: hasScore ? ap : null,
    winner: raw.winner || null,
    league,
    gender: raw.league?.gender || null,
    venue: (raw.venues || []).map(id => venueCache.get(id)).filter(Boolean)[0] || null,
    matchUrl: raw.link || null,
    hasTransport: TRANSPORT_FORM_OPTIONS.has(`${league} | ${home} - ${away}`),
  };
}

function formatDateHebrew(iso) {
  const d = new Date(iso);
  const days = ["ראשון","שני","שלישי","רביעי","חמישי","שישי","שבת"];
  const months = ["ינואר","פברואר","מרץ","אפריל","מאי","יוני","יולי","אוגוסט","ספטמבר","אוקטובר","נובמבר","דצמבר"];
  return `יום ${days[d.getDay()]}, ${d.getDate()} ב${months[d.getMonth()]} ${d.getFullYear()}`;
}

// ─── HTML Template ────────────────────────────────────────────────────────────

function buildHtml(matches, optionalVenues) {
  // Unique team+league combinations, sorted by team name then league
  const teamLeagueSeen = new Map();
  for (const m of matches) {
    const ourTeam = m.home.includes("בני יהודה") ? m.home : m.away.includes("בני יהודה") ? m.away : null;
    if (!ourTeam) continue;
    const key = `${ourTeam}||${m.league}`;
    if (!teamLeagueSeen.has(key)) teamLeagueSeen.set(key, { team: ourTeam, league: m.league });
  }
  const ourTeams = [...teamLeagueSeen.values()]
    .sort((a, b) => a.team.localeCompare(b.team, "he") || a.league.localeCompare(b.league, "he"));

  const jsonData = JSON.stringify(matches);
  const jsonTeams = JSON.stringify(ourTeams);
  const jsonOptionalVenues = JSON.stringify(optionalVenues);
  const _now = new Date();
  const genDate = _now.toLocaleDateString("he-IL", { day:"numeric", month:"long", year:"numeric", timeZone:"Asia/Jerusalem" });
  const genTime = _now.toLocaleTimeString("he-IL", { hour:"2-digit", minute:"2-digit", hour12:false, timeZone:"Asia/Jerusalem" });

  return `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>לוח משחקים – בני יהודה כדורסל</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Heebo:wght@300;400;500;700;800;900&family=Bebas+Neue&display=swap" rel="stylesheet">
<style>
  :root {
    --ink:    #0d0d0d;
    --paper:  #f5f0e8;
    --cream:  #ede8dc;
    --orange: #e85d04;
    --amber:  #f48c06;
    --gold:   #ffd166;
    --cool:   #023e8a;
    --text:   #1a1a1a;
    --muted:  #6b6560;
    --line:   rgba(0,0,0,0.12);
    --radius: 4px;
  }

  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  body {
    font-family: 'Heebo', sans-serif;
    background: var(--paper);
    color: var(--text);
    min-height: 100vh;
    line-height: 1.5;
  }

  /* ── MASTHEAD ── */
  .masthead {
    background: var(--ink);
    color: var(--paper);
    padding: 0;
    position: relative;
    overflow: hidden;
  }
  .masthead::before {
    content: '';
    position: absolute;
    inset: 0;
    background:
      repeating-linear-gradient(0deg, transparent, transparent 59px, rgba(255,255,255,0.04) 59px, rgba(255,255,255,0.04) 60px),
      repeating-linear-gradient(90deg, transparent, transparent 59px, rgba(255,255,255,0.04) 59px, rgba(255,255,255,0.04) 60px);
    pointer-events: none;
  }
  .masthead-inner {
    position: relative;
    max-width: 1300px;
    margin: 0 auto;
    padding: 48px 40px 36px;
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 24px;
  }
  .club-badge {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .club-label {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.2em;
    text-transform: uppercase;
    color: var(--orange);
    opacity: 0.9;
  }
  .club-name {
    font-family: 'Bebas Neue', sans-serif;
    font-size: clamp(52px, 7vw, 96px);
    line-height: 0.9;
    letter-spacing: 0.02em;
    color: var(--paper);
  }
  .club-name span {
    color: var(--orange);
  }
  .season-info {
    text-align: left;
    flex-shrink: 0;
  }
  .season-tag {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.15em;
    color: var(--muted);
    text-transform: uppercase;
    margin-bottom: 4px;
  }
  .season-val {
    font-size: 28px;
    font-weight: 800;
    color: var(--gold);
    white-space: nowrap;
  }
  .total-count {
    font-size: 13px;
    color: rgba(245,240,232,0.5);
    margin-top: 4px;
  }

  /* ── TICKER LINE ── */
  .ticker {
    background: var(--orange);
    height: 3px;
  }

  /* ── TOOLBAR ── */
  .toolbar {
    background: var(--cream);
    border-bottom: 1px solid var(--line);
    position: sticky;
    top: 0;
    z-index: 100;
    box-shadow: 0 2px 12px rgba(0,0,0,0.08);
  }
  .toolbar-inner {
    max-width: 1300px;
    margin: 0 auto;
    padding: 0 40px;
    display: flex;
    align-items: stretch;
    gap: 0;
    min-height: 56px;
    flex-wrap: wrap;
  }
  .toolbar-section {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 24px 12px 0;
    border-left: 1px solid var(--line);
    flex-shrink: 0;
  }
  .toolbar-section:first-child { padding-right: 0; }
  .toolbar-section:last-child { border-left: none; padding-right: 0; padding-left: 0; margin-right: auto; }

  /* Active team-filter chips */
  .active-filters {
    max-width: 1300px;
    margin: 0 auto;
    padding: 0 40px 10px;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .active-filters:empty { display: none; }
  .filter-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    font-weight: 600;
    color: var(--cool);
    background: rgba(2,62,138,0.08);
    border: 1px solid rgba(2,62,138,0.2);
    border-radius: 100px;
    padding: 3px 6px 3px 10px;
  }
  .filter-chip button {
    border: none;
    background: rgba(2,62,138,0.12);
    color: var(--cool);
    width: 16px;
    height: 16px;
    border-radius: 50%;
    font-size: 10px;
    line-height: 1;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
  }
  .filter-chip button:hover { background: var(--orange); color: #fff; }

  .section-label {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.12em;
    color: var(--muted);
    text-transform: uppercase;
    white-space: nowrap;
    margin-left: 4px;
  }

  /* Toggle buttons */
  .btn-group { display: flex; gap: 3px; }
  .btn-toggle {
    font-family: 'Heebo', sans-serif;
    font-size: 13px;
    font-weight: 600;
    padding: 6px 14px;
    border: 1.5px solid var(--line);
    border-radius: 100px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    transition: all 0.15s;
    white-space: nowrap;
  }
  .btn-toggle:hover { border-color: var(--orange); color: var(--orange); }
  .btn-toggle.active {
    background: var(--orange);
    border-color: var(--orange);
    color: white;
    box-shadow: 0 2px 8px rgba(232,93,4,0.35);
  }

  /* Sort select */
  .sort-select {
    font-family: 'Heebo', sans-serif;
    font-size: 13px;
    font-weight: 600;
    padding: 6px 12px;
    border: 1.5px solid var(--line);
    border-radius: 100px;
    background: white;
    color: var(--text);
    cursor: pointer;
    outline: none;
    transition: border-color 0.15s;
    appearance: none;
    -webkit-appearance: none;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8'%3E%3Cpath d='M0 0l6 8 6-8z' fill='%23888'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: left 12px center;
    padding-left: 28px;
  }
  .sort-select:focus { border-color: var(--orange); }

  /* Team dropdown */
  .team-dropdown-wrap { position: relative; }
  .btn-teams {
    font-family: 'Heebo', sans-serif;
    font-size: 13px;
    font-weight: 600;
    padding: 6px 14px;
    border: 1.5px solid var(--line);
    border-radius: 100px;
    background: white;
    color: var(--text);
    cursor: pointer;
    transition: all 0.15s;
    white-space: nowrap;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .btn-teams:hover, .btn-teams.open { border-color: var(--orange); color: var(--orange); }
  .btn-teams .badge {
    background: var(--orange);
    color: white;
    border-radius: 100px;
    font-size: 10px;
    font-weight: 800;
    padding: 1px 6px;
    min-width: 18px;
    text-align: center;
    line-height: 1.5;
  }
  .team-menu {
    display: none;
    position: absolute;
    top: calc(100% + 8px);
    right: 0;
    background: white;
    border: 1.5px solid var(--line);
    border-radius: 12px;
    box-shadow: 0 8px 32px rgba(0,0,0,0.14);
    padding: 12px 0;
    min-width: 260px;
    z-index: 200;
    max-height: 380px;
    overflow-y: auto;
  }
  .team-menu.open { display: block; }
  .team-menu-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 16px 12px;
    border-bottom: 1px solid var(--line);
    margin-bottom: 8px;
  }
  .team-menu-header span { font-size: 11px; font-weight: 700; color: var(--muted); letter-spacing: 0.1em; text-transform: uppercase; }
  .team-menu-actions { display: flex; gap: 10px; }
  .team-menu-actions button {
    font-family: 'Heebo', sans-serif;
    font-size: 12px;
    font-weight: 600;
    color: var(--orange);
    background: none;
    border: none;
    cursor: pointer;
    padding: 0;
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .team-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px 16px;
    cursor: pointer;
    transition: background 0.1s;
  }
  .team-item:hover { background: rgba(232,93,4,0.06); }
  .team-item input[type="checkbox"] { accent-color: var(--orange); width: 15px; height: 15px; flex-shrink: 0; cursor: pointer; margin-top: 1px; align-self: flex-start; }
  .team-item-text { display: flex; flex-direction: column; gap: 1px; }
  .team-item-name { font-size: 14px; font-weight: 600; color: var(--text); }
  .team-item-league { font-size: 11px; font-weight: 500; color: var(--muted); }

  .team-menu-footer { padding: 10px 16px 2px; margin-top: 8px; border-top: 1px solid var(--line); }
  .btn-team-apply {
    width: 100%;
    padding: 9px;
    border-radius: 8px;
    border: none;
    background: var(--orange);
    color: #fff;
    font-family: 'Heebo', sans-serif;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    transition: opacity 0.12s;
  }
  .btn-team-apply:hover { opacity: 0.88; }

  /* Mobile overlay backdrop */
  .menu-backdrop {
    display: none;
    position: fixed;
    inset: 0;
    background: rgba(0,0,0,0.4);
    z-index: 99;
  }
  .menu-backdrop.active { display: block; }

  /* Results count */
  .results-tag {
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
    white-space: nowrap;
    padding: 6px 0;
  }
  .results-tag strong { color: var(--orange); }

  /* ── MAIN ── */
  .main {
    max-width: 1300px;
    margin: 0 auto;
    padding: 32px 40px 60px;
  }

  /* ── TABLE ── */
  .table-wrap {
    background: white;
    border-radius: 12px;
    border: 1px solid var(--line);
    overflow: hidden;
    box-shadow: 0 2px 16px rgba(0,0,0,0.06);
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 14px;
  }
  thead tr {
    background: var(--ink);
    color: var(--paper);
  }
  th {
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    padding: 14px 16px;
    text-align: right;
    white-space: nowrap;
    color: rgba(245,240,232,0.65);
  }
  th.col-score { text-align: center; }
  th.col-venue { color: rgba(245,240,232,0.4); }
  th.col-link, td.col-link { width: 32px; text-align: center; padding: 0 6px; }
  .match-link {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 6px;
    font-size: 13px;
    color: var(--muted);
    text-decoration: none;
    transition: background 0.12s, color 0.12s;
  }
  .match-link:hover { background: var(--orange); color: #fff; }

  .transport-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-top: 5px;
    padding: 3px 8px;
    border-radius: 4px;
    font-size: 11px;
    font-weight: 600;
    color: var(--orange);
    background: rgba(232,93,4,0.08);
    text-decoration: none;
    border: 1px solid rgba(232,93,4,0.25);
    white-space: nowrap;
    transition: background 0.12s, color 0.12s;
  }
  .transport-btn:hover { background: var(--orange); color: #fff; border-color: var(--orange); }

  .change-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-top: 5px;
    padding: 3px 8px;
    border-radius: 4px;
    font-size: 11px;
    font-weight: 600;
    color: var(--blue, #2563eb);
    background: rgba(37,99,235,0.08);
    cursor: pointer;
    border: 1px solid rgba(37,99,235,0.25);
    white-space: nowrap;
    transition: background 0.12s, color 0.12s;
  }
  .change-btn:hover { background: var(--blue, #2563eb); color: #fff; border-color: var(--blue, #2563eb); }

  tbody tr {
    border-bottom: 1px solid var(--line);
    transition: background 0.12s;
  }
  tbody tr:last-child { border-bottom: none; }
  tbody tr:hover { background: rgba(232,93,4,0.04); }
  tbody tr.home-row { background: rgba(2,62,138,0.03); }
  tbody tr.home-row:hover { background: rgba(2,62,138,0.07); }

  td {
    padding: 13px 16px;
    vertical-align: middle;
  }

  /* Date cell */
  .cell-date {
    white-space: nowrap;
    min-width: 120px;
  }
  .date-day {
    font-size: 11px;
    font-weight: 700;
    color: var(--muted);
    letter-spacing: 0.05em;
  }
  .date-full {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
    margin-top: 1px;
  }
  .date-time {
    font-size: 11px;
    color: var(--orange);
    font-weight: 700;
    margin-top: 1px;
  }

  /* Team cell */
  .cell-team {
    font-weight: 600;
    font-size: 14px;
  }
  .our-team {
    color: var(--cool);
    font-weight: 700;
  }
  .home-badge, .away-badge {
    display: inline-block;
    font-size: 9px;
    font-weight: 800;
    letter-spacing: 0.1em;
    padding: 2px 6px;
    border-radius: 3px;
    margin-right: 6px;
    vertical-align: middle;
    line-height: 1.4;
  }
  .home-badge { background: var(--cool); color: white; }
  .away-badge { background: var(--cream); color: var(--muted); border: 1px solid var(--line); }

  /* Score cell */
  .cell-score {
    text-align: center;
    min-width: 80px;
  }
  .score-box {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: 'Bebas Neue', sans-serif;
    font-size: 22px;
    letter-spacing: 0.03em;
    color: var(--text);
    line-height: 1;
  }
  .score-sep { font-size: 16px; color: var(--muted); }
  .score-vs {
    font-family: 'Heebo', sans-serif;
    font-size: 11px;
    font-weight: 700;
    color: var(--muted);
    letter-spacing: 0.1em;
    padding: 4px 10px;
    border: 1.5px solid var(--line);
    border-radius: 100px;
  }

  /* League */
  .cell-league { font-size: 13px; color: var(--muted); font-weight: 500; min-width: 140px; }
  .gender-dot {
    display: inline-block;
    width: 7px; height: 7px;
    border-radius: 50%;
    margin-left: 6px;
    vertical-align: middle;
  }
  .gender-F { background: #e066b0; }
  .gender-M { background: #3a86ff; }

  /* Venue */
  .cell-venue { font-size: 12px; color: #999; max-width: 200px; }
  .venue-inline { display: none; }

  /* Empty state */
  .empty-state {
    text-align: center;
    padding: 80px 24px;
    color: var(--muted);
  }
  .empty-state .empty-icon { font-size: 48px; margin-bottom: 12px; }
  .empty-state p { font-size: 16px; font-weight: 500; }

  /* ── DATE GROUP HEADER ROW ── */
  tr.date-group-header td {
    background: var(--cream);
    padding: 8px 16px;
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--muted);
    border-bottom: 1px solid var(--line);
  }

  /* ── TABS ── */
  .tab-bar {
    max-width: 1300px;
    margin: 0 auto;
    padding: 20px 40px 0;
    display: flex;
    gap: 4px;
    border-bottom: 2px solid var(--line);
    margin-bottom: 24px;
  }
  .tab-btn {
    font-family: 'Heebo', sans-serif;
    font-size: 14px;
    font-weight: 700;
    padding: 10px 22px;
    border: none;
    background: none;
    color: var(--muted);
    cursor: pointer;
    border-bottom: 3px solid transparent;
    margin-bottom: -2px;
    transition: color 0.15s, border-color 0.15s;
    white-space: nowrap;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .tab-btn:hover { color: var(--text); }
  .tab-btn.active { color: var(--orange); border-bottom-color: var(--orange); }
  .tab-btn .tab-badge {
    background: var(--orange);
    color: white;
    font-size: 10px;
    font-weight: 800;
    padding: 1px 6px;
    border-radius: 100px;
    min-width: 18px;
    text-align: center;
    line-height: 1.6;
  }
  .tab-btn .tab-badge.none { background: var(--line); color: var(--muted); }
  .tab-panel { display: none; }
  .tab-panel.active { display: block; }

  /* ── FREE DATES ── */
  .freedates-wrap {
    max-width: 1300px;
    margin: 0 auto;
    padding: 0 40px 60px;
  }
  .freedates-month {
    margin-bottom: 28px;
  }
  .freedates-month-title {
    font-family: 'Bebas Neue', sans-serif;
    font-size: 28px;
    letter-spacing: 0.05em;
    color: var(--ink);
    margin-bottom: 12px;
    padding-bottom: 8px;
    border-bottom: 2px solid var(--line);
  }
  .freedates-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .freedate-chip {
    background: white;
    border: 1.5px solid var(--line);
    border-radius: 8px;
    padding: 8px 14px 10px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    min-width: 86px;
    position: relative;
    transition: border-color 0.15s;
  }
  .freedate-chip:hover { border-color: var(--orange); }
  .freedate-chip.weekend { background: var(--cream); }
  .freedate-chip.has-match { border-color: var(--amber); background: #fffbf0; }
  .freedate-dayname {
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: var(--muted);
  }
  .freedate-num {
    font-family: 'Bebas Neue', sans-serif;
    font-size: 26px;
    line-height: 1;
    color: var(--text);
  }
  .freedate-chip.weekend .freedate-num { color: var(--muted); }
  /* slots row */
  .freedate-slots {
    display: flex;
    gap: 4px;
    flex-wrap: wrap;
    justify-content: center;
    margin-top: 4px;
  }
  .freedate-slot {
    font-size: 10px;
    font-weight: 700;
    color: var(--cool);
    background: rgba(2,62,138,0.08);
    border-radius: 4px;
    padding: 1px 5px;
    white-space: nowrap;
  }
  /* existing-match badge (top-left corner) */
  .freedate-match-badge {
    position: absolute;
    top: -7px;
    left: -7px;
    background: var(--amber);
    color: white;
    font-size: 9px;
    font-weight: 800;
    border-radius: 100px;
    padding: 1px 5px;
    white-space: nowrap;
    line-height: 1.5;
  }
  .freedate-chip.has-match { cursor: pointer; }
  .freedate-match-detail {
    display: none;
    margin-top: 4px;
    font-size: 10px;
    line-height: 1.4;
    color: var(--muted);
    text-align: center;
  }
  .freedate-match-detail.show { display: block; }
  /* holiday note */
  .freedate-chip.noted { border-color: var(--amber); background: #fffbf0; }
  .freedate-note {
    font-size: 9px;
    font-weight: 700;
    color: var(--amber);
    text-align: center;
    line-height: 1.2;
    max-width: 80px;
    margin-top: 3px;
  }

  /* ── CONFLICTS ── */
  .conflicts-wrap {
    max-width: 1300px;
    margin: 0 auto;
    padding: 0 40px 60px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .conflict-empty {
    text-align: center;
    padding: 80px 24px;
    color: var(--muted);
    font-size: 15px;
    font-weight: 500;
  }
  .conflict-empty .empty-icon { font-size: 48px; margin-bottom: 12px; }

  .conflict-card {
    background: white;
    border-radius: 12px;
    border: 2px solid var(--orange);
    overflow: hidden;
    box-shadow: 0 2px 12px rgba(232,93,4,0.12);
  }
  .conflict-header {
    background: var(--orange);
    color: white;
    padding: 8px 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .conflict-header-date { font-size: 13px; font-weight: 700; }
  .conflict-header-right { display: flex; align-items: center; gap: 8px; }
  .conflict-count {
    font-size: 11px;
    font-weight: 700;
    background: rgba(255,255,255,0.2);
    padding: 2px 8px;
    border-radius: 100px;
  }
  .conflict-body {
    display: flex;
    flex-direction: column;
  }
  .conflict-game {
    padding: 12px 18px;
    display: flex;
    align-items: baseline;
    gap: 14px;
    border-bottom: 1px solid var(--line);
  }
  .conflict-game:last-child { border-bottom: none; }
  .conflict-game-time {
    font-size: 13px;
    font-weight: 800;
    color: var(--orange);
    white-space: nowrap;
    flex-shrink: 0;
    min-width: 38px;
  }
  .conflict-game-info { flex: 1; }
  .conflict-game-team {
    font-size: 14px;
    font-weight: 700;
    color: var(--cool);
    margin-bottom: 1px;
  }
  .conflict-game-vs {
    font-size: 12px;
    color: var(--muted);
  }
  .conflict-game-meta {
    font-size: 11px;
    color: var(--muted);
    margin-top: 1px;
  }

  /* ── OPTIONAL VENUES ── */
  .venues-wrap {
    max-width: 1300px;
    margin: 0 auto;
    padding: 0 40px 60px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .venue-empty {
    text-align: center;
    padding: 80px 24px;
    color: var(--muted);
    font-size: 15px;
    font-weight: 500;
  }
  .venue-empty .empty-icon { font-size: 48px; margin-bottom: 12px; }

  .venue-date-header {
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--muted);
    margin-top: 8px;
  }
  .venue-date-header:first-child { margin-top: 0; }

  .venue-card {
    background: white;
    border-radius: 12px;
    border: 1.5px solid var(--line);
    overflow: hidden;
    box-shadow: 0 2px 12px rgba(0,0,0,0.05);
  }
  .venue-card-main {
    padding: 14px 18px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
  }
  .venue-card-label {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 10px;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--cool);
    margin-bottom: 3px;
  }
  .venue-card-venue { font-size: 16px; font-weight: 700; color: var(--text); }
  .venue-card-time {
    font-family: 'Bebas Neue', sans-serif;
    font-size: 26px;
    letter-spacing: 0.03em;
    color: var(--cool);
    white-space: nowrap;
  }
  .venue-card-meta {
    padding: 9px 18px;
    border-top: 1px solid var(--line);
    background: var(--cream);
    font-size: 12px;
    color: var(--muted);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .venue-card-meta .team-line { font-weight: 700; color: var(--text); }
  .venue-card-meta .match-link {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border-radius: 6px;
    font-size: 12px;
    color: var(--muted);
    text-decoration: none;
    flex-shrink: 0;
    transition: background 0.12s, color 0.12s;
  }
  .venue-card-meta .match-link:hover { background: var(--orange); color: #fff; }

  .email-btn {
    margin-top: 7px;
    padding: 4px 10px;
    font-size: 11px;
    font-weight: 600;
    color: var(--blue, #2563eb);
    background: transparent;
    border: 1.5px solid var(--blue, #2563eb);
    border-radius: 6px;
    cursor: pointer;
    transition: background 0.15s, color 0.15s;
  }
  .email-btn:hover { background: var(--blue, #2563eb); color: #fff; }

  /* ── EMAIL MODAL ── */
  .email-modal-overlay {
    display: none;
    position: fixed;
    inset: 0;
    background: rgba(0,0,0,0.45);
    z-index: 1000;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }
  .email-modal {
    background: #fff;
    border-radius: 14px;
    max-width: 540px;
    width: 100%;
    direction: rtl;
    box-shadow: 0 8px 40px rgba(0,0,0,0.22);
    overflow: hidden;
  }
  .email-modal-header {
    background: var(--orange);
    color: #fff;
    padding: 12px 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 14px;
    font-weight: 700;
  }
  .email-modal-header button {
    background: rgba(255,255,255,0.2);
    border: none;
    color: #fff;
    font-size: 16px;
    cursor: pointer;
    border-radius: 6px;
    width: 28px;
    height: 28px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .email-modal-body { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
  .email-modal-match-info {
    background: #f5f5f7;
    border-radius: 8px;
    padding: 8px 12px;
    font-size: 12px;
    color: var(--cool);
    font-weight: 600;
    line-height: 1.5;
  }
  .email-modal-fields {
    display: flex;
    gap: 12px;
  }
  .email-modal-fields > div { flex: 1; display: flex; flex-direction: column; gap: 4px; }
  .email-modal-fields label { font-size: 11px; font-weight: 700; color: var(--muted); }
  .email-modal-fields input {
    padding: 6px 10px;
    border: 1.5px solid var(--line);
    border-radius: 8px;
    font-size: 13px;
    outline: none;
    direction: ltr;
  }
  .email-modal-fields input:focus { border-color: var(--orange); }
  .email-output-block { display: flex; flex-direction: column; gap: 4px; }
  .email-output-block label { font-size: 11px; font-weight: 700; color: var(--muted); }
  .email-output-block > div { display: flex; gap: 8px; align-items: flex-start; }
  .email-output-block textarea {
    flex: 1;
    padding: 8px 10px;
    border: 1.5px solid var(--line);
    border-radius: 8px;
    font-size: 13px;
    font-family: inherit;
    resize: none;
    direction: rtl;
    background: #fafafa;
    color: var(--cool);
    line-height: 1.6;
  }
  .copy-btn {
    padding: 6px 10px;
    background: #16a34a;
    color: #fff;
    border: none;
    border-radius: 8px;
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
    transition: background 0.15s;
    align-self: flex-start;
  }
  .copy-btn:hover { background: #15803d; }
  .copy-btn.copied { background: #64748b; }
  .gmail-btn {
    width: 100%;
    padding: 10px;
    background: #1a73e8;
    color: #fff;
    border: none;
    border-radius: 8px;
    font-size: 14px;
    font-weight: 700;
    cursor: pointer;
    transition: background 0.15s;
  }
  .gmail-btn:hover { background: #1558b0; }
  .gmail-btn:disabled { background: #94a3b8; cursor: default; }

  /* ── FOOTER ── */
  .report-footer {
    max-width: 1300px;
    margin: 0 auto;
    padding: 0 40px 40px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 12px;
    color: var(--muted);
    border-top: 1px solid var(--line);
    padding-top: 20px;
    margin-top: -8px;
  }

  /* ── MOBILE ──────────────────────────────────────────────── */
  @media (max-width: 640px) {
    .gmail-btn { display: none; }

    /* Masthead */
    .masthead-inner {
      padding: 24px 16px 20px;
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .club-name { font-size: 44px; }
    .club-label { font-size: 9px; }
    .season-val { font-size: 20px; }
    .total-count { font-size: 11px; }

    /* Toolbar: 2 rows */
    .toolbar-inner {
      padding: 0 12px;
      flex-wrap: wrap;
      min-height: unset;
      gap: 0;
      row-gap: 0;
    }
    .active-filters { padding: 0 12px 10px; }
    .toolbar-section {
      padding: 10px 12px 10px 0;
      border-left: none;
      border-bottom: 1px solid var(--line);
      flex-shrink: 1;
    }
    .toolbar-section:nth-child(1) { /* מיקום */
      flex: 1;
      min-width: 0;
      padding-right: 0;
    }
    .toolbar-section:nth-child(2) { /* קבוצה */
      width: 100%;
      order: 3;
      border-bottom: none;
      padding-bottom: 10px;
    }
    .toolbar-section:nth-child(3) { /* מיון */
      flex-shrink: 0;
      padding-right: 0;
      padding-left: 0;
      border-bottom: 1px solid var(--line);
    }
    .toolbar-section:nth-child(4) { /* count */
      order: 4;
      border-bottom: none;
      margin-right: auto;
      padding: 8px 0;
    }
    .section-label { display: none; }
    .btn-toggle { font-size: 12px; padding: 5px 11px; }
    .sort-select { font-size: 12px; }

    /* Team dropdown: full-width menu */
    .team-dropdown-wrap { width: 100%; }
    .btn-teams { width: 100%; justify-content: space-between; border-radius: 8px; }
    .team-menu {
      position: fixed;
      top: auto;
      bottom: 0;
      right: 0;
      left: 0;
      width: 100%;
      border-radius: 16px 16px 0 0;
      border-bottom: none;
      max-height: 60vh;
      box-shadow: 0 -4px 32px rgba(0,0,0,0.18);
    }

    /* Main */
    .main { padding: 12px 0 48px; }
    .table-wrap {
      border-radius: 0;
      border-left: none;
      border-right: none;
      box-shadow: none;
    }

    /* Table → Card layout */
    table, tbody { display: block; width: 100%; }
    thead { display: none; }

    /* Group header rows */
    tr.date-group-header { display: block; }
    tr.date-group-header td {
      display: block;
      font-size: 10px;
      padding: 10px 16px 6px;
      border-bottom: 1px solid var(--line);
    }

    /* Match card */
    tbody tr:not(.date-group-header) {
      display: grid;
      grid-template-areas:
        "date  date"
        "home  home"
        "score score"
        "away  away"
        "meta  meta";
      grid-template-columns: 1fr;
      margin: 8px 12px;
      border-radius: 10px;
      border: 1px solid var(--line) !important;
      overflow: hidden;
      box-shadow: 0 1px 6px rgba(0,0,0,0.07);
      background: white;
    }
    tbody tr:not(.date-group-header):hover { background: white; }
    tbody tr.home-row:not(.date-group-header) { background: white; }

    td { display: block; border-bottom: none !important; padding: 0; }

    /* Date — card header */
    td.cell-date {
      grid-area: date;
      background: var(--ink);
      padding: 8px 14px;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    td.cell-date .date-day  { color: rgba(245,240,232,0.5); font-size: 10px; }
    td.cell-date .date-full { color: var(--paper); font-size: 12px; margin-top: 0; }
    td.cell-date .date-time { color: var(--gold); font-size: 12px; margin-top: 0; margin-right: auto; }

    /* Home team */
    td.col-home {
      grid-area: home;
      padding: 12px 14px 6px;
      font-size: 15px;
    }
    /* Score */
    td.col-score {
      grid-area: score;
      padding: 2px 14px;
      text-align: right;
    }
    .score-vs { font-size: 10px; padding: 3px 8px; }
    .score-box { font-size: 20px; }

    /* Away team */
    td.col-away {
      grid-area: away;
      padding: 6px 14px 12px;
      font-size: 15px;
    }

    /* League — card footer */
    td.col-league {
      grid-area: meta;
      background: var(--cream);
      padding: 7px 14px;
      font-size: 12px;
      border-top: 1px solid var(--line) !important;
    }
    /* Venue — hidden on mobile, shown inline inside league cell */
    td.col-venue { display: none !important; }
    .venue-inline { display: inline; font-size: 11px; color: var(--muted); }

    /* Footer */
    .report-footer { padding: 16px 16px 32px; flex-direction: column; gap: 4px; text-align: center; }

    /* Tabs */
    .tab-bar {
      padding: 12px 12px 0;
      margin-bottom: 12px;
      overflow-x: auto;
      overflow-y: visible;
      -webkit-overflow-scrolling: touch;
      scrollbar-width: none;
      flex-wrap: nowrap;
    }
    .tab-bar::-webkit-scrollbar { display: none; }
    .tab-btn { font-size: 13px; padding: 8px 12px; white-space: nowrap; flex-shrink: 0; }

    /* Conflicts */
    .conflicts-wrap { padding: 0 12px 48px; }
    .venues-wrap { padding: 0 12px 48px; }
    .venue-card-main { padding: 12px 14px; }
    .venue-card-meta { padding: 8px 14px; flex-direction: column; align-items: flex-start; gap: 4px; }

    /* Free dates */
    .freedates-wrap { padding: 0 12px 48px; }
  }
</style>
</head>
<body>

<!-- MASTHEAD -->
<header class="masthead">
  <div class="masthead-inner">
    <div class="club-badge">
      <div class="club-label">מועדון כדורסל</div>
      <div class="club-name">בני <span>יהודה</span></div>
    </div>
    <div class="season-info">
      <div class="season-tag">עונה</div>
      <div class="season-val">2026/2027</div>
      <div class="total-count" id="total-matches-label"></div>
    </div>
  </div>
</header>
<div class="ticker"></div>

<!-- TOOLBAR -->
<div class="toolbar">
  <div class="toolbar-inner">

    <div class="toolbar-section">
      <span class="section-label">מיקום</span>
      <div class="btn-group">
        <button class="btn-toggle active" data-location="all">הכל</button>
        <button class="btn-toggle" data-location="home">בית</button>
        <button class="btn-toggle" data-location="away">חוץ</button>
      </div>
    </div>

    <div class="toolbar-section">
      <span class="section-label">קבוצה</span>
      <div class="team-dropdown-wrap">
        <button class="btn-teams" id="teams-btn">
          <span id="teams-label">כל הקבוצות</span>
          <span class="badge" id="teams-badge" style="display:none">0</span>
        </button>
        <div class="team-menu" id="team-menu">
          <div class="team-menu-header">
            <span>קבוצות בני יהודה</span>
            <div class="team-menu-actions">
              <button onclick="selectAllTeams()">בחר הכל</button>
              <button onclick="clearAllTeams()">נקה</button>
            </div>
          </div>
          <div id="team-checkboxes"></div>
          <div class="team-menu-footer">
            <button class="btn-team-apply" onclick="closeTeamMenu()">✓ אישור</button>
          </div>
        </div>
      </div>
    </div>

    <div class="toolbar-section">
      <span class="section-label">מיון</span>
      <select class="sort-select" id="sort-select">
        <option value="date">לפי תאריך</option>
        <option value="team">לפי קבוצה</option>
        <option value="league">לפי ליגה</option>
      </select>
    </div>

    <div class="toolbar-section">
      <div class="results-tag" id="results-tag">
        <strong id="results-count">0</strong> משחקים
      </div>
    </div>

  </div>
  <div class="active-filters" id="active-filters"></div>
</div>

<div class="menu-backdrop" id="menu-backdrop"></div>

<!-- TAB BAR -->
<div class="tab-bar">
  <button class="tab-btn active" data-tab="schedule">
    לוח משחקים
    <span class="tab-badge" id="tab-badge-schedule">0</span>
  </button>
  <button class="tab-btn" data-tab="conflicts">
    התנגשויות
    <span class="tab-badge none" id="tab-badge-conflicts">0</span>
  </button>
  <button class="tab-btn" data-tab="freedates">
    תאריכים פנויים
    <span class="tab-badge none" id="tab-badge-freedates">0</span>
  </button>
  <button class="tab-btn" data-tab="optionalvenues">
    אולמות אופציונליים
    <span class="tab-badge none" id="tab-badge-optionalvenues">0</span>
  </button>
</div>

<!-- TAB 1: SCHEDULE -->
<div class="tab-panel active" id="panel-schedule">
  <main class="main">
    <div class="table-wrap">
      <table id="matches-table">
        <thead>
          <tr>
            <th class="col-date">תאריך</th>
            <th class="col-home">קבוצת בית</th>
            <th class="col-score">תוצאה</th>
            <th class="col-away">קבוצת אורח</th>
            <th class="col-league">ליגה</th>
            <th class="col-venue">אולם</th>
            <th class="col-link"></th>
          </tr>
        </thead>
        <tbody id="matches-body"></tbody>
      </table>
    </div>
  </main>
</div>

<!-- TAB 2: CONFLICTS -->
<div class="tab-panel" id="panel-conflicts">
  <div class="conflicts-wrap" id="conflicts-body"></div>
</div>

<!-- TAB 3: FREE DATES -->
<div class="tab-panel" id="panel-freedates">
  <div class="freedates-wrap" id="freedates-body"></div>
</div>

<!-- TAB 4: OPTIONAL VENUES -->
<div class="tab-panel" id="panel-optionalvenues">
  <div class="venues-wrap" id="optionalvenues-body"></div>
</div>

<footer class="report-footer">
  <div>נוצר ב־${genDate}, ${genTime}</div>
  <div>מקור: ibasketball.co.il</div>
</footer>

<script>
const MATCHES = ${jsonData};
const OUR_TEAMS = ${jsonTeams};
const OPTIONAL_VENUES = ${jsonOptionalVenues};
const CONFLICTS_EXCLUDED_PREFIXES = ${JSON.stringify(CONFLICTS_EXCLUDED_PREFIXES)};

// State
let filterLocation = 'all';    // 'all' | 'home' | 'away'
let filterTeams = new Set();   // empty = show all
let sortMode = 'date';         // 'date' | 'team' | 'league'

// Determine if a team name belongs to our club
function isOurs(name) {
  return name.includes('בני יהודה');
}

function getOurTeam(match) {
  if (isOurs(match.home)) return match.home;
  if (isOurs(match.away)) return match.away;
  return null;
}

function isHome(match) {
  return isOurs(match.home);
}

function buildTransportUrl(m) {
  const formBase = 'https://docs.google.com/forms/d/e/1FAIpQLSevfSSIgFn3X82Ggj0qOZXNj-LnCUvuUu0RG0EgO6UwYga2Qw/viewform';
  const gameOption = encodeURIComponent(\`\${m.league} | \${m.home} - \${m.away}\`);
  const [h, min] = m.timeLabel.split(':').map(Number);
  const depMins = h * 60 + min - 90;
  const depH = Math.floor(depMins / 60);
  const depMin = depMins % 60;
  const depTime = encodeURIComponent(\`\${String(depH).padStart(2,'0')}:\${String(depMin).padStart(2,'0')}\`);
  return \`\${formBase}?usp=pp_url&entry.387102172=\${gameOption}&entry.1196097229=\${depTime}\`;
}

// ── Build team+league checkboxes
const checkboxContainer = document.getElementById('team-checkboxes');
OUR_TEAMS.forEach(({ team, league }) => {
  const key = \`\${team}||\${league}\`;
  const item = document.createElement('label');
  item.className = 'team-item';
  item.innerHTML = \`
    <input type="checkbox" onchange="onTeamChange(this)">
    <span class="team-item-text">
      <span class="team-item-name">\${league}</span>
      <span class="team-item-league">\${team}</span>
    </span>\`;
  item.querySelector('input').value = key;
  checkboxContainer.appendChild(item);
});

function onTeamChange(cb) {
  if (cb.checked) filterTeams.add(cb.value);
  else filterTeams.delete(cb.value);
  updateBadge();
  render();
  renderConflicts();
  renderActiveFilters();
}
function selectAllTeams() {
  filterTeams.clear();
  checkboxContainer.querySelectorAll('input').forEach(cb => {
    cb.checked = true;
    filterTeams.add(cb.value);
  });
  updateBadge(); render(); renderConflicts(); renderActiveFilters();
}
function clearAllTeams() {
  filterTeams.clear();
  checkboxContainer.querySelectorAll('input').forEach(cb => cb.checked = false);
  updateBadge(); render(); renderConflicts(); renderActiveFilters();
}

function renderActiveFilters() {
  const container = document.getElementById('active-filters');
  if (!container) return;
  const keys = [...filterTeams];
  container.innerHTML = keys.map((key, i) => {
    const league = key.split('||')[1] || key;
    return \`<span class="filter-chip">\${league}<button type="button" onclick="removeTeamFilterAt(\${i})" aria-label="הסר סינון">✕</button></span>\`;
  }).join('');
}

function removeTeamFilterAt(i) {
  const key = [...filterTeams][i];
  if (key === undefined) return;
  filterTeams.delete(key);
  checkboxContainer.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    if (cb.value === key) cb.checked = false;
  });
  updateBadge();
  render();
  renderConflicts();
  renderActiveFilters();
}
function updateBadge() {
  const badge = document.getElementById('teams-badge');
  const label = document.getElementById('teams-label');
  if (filterTeams.size === 0 || filterTeams.size === OUR_TEAMS.length) {
    badge.style.display = 'none';
    label.textContent = 'כל הקבוצות';
  } else {
    badge.style.display = 'inline';
    badge.textContent = filterTeams.size;
    label.textContent = \`\${filterTeams.size} קבוצות\`;
  }
}

// ── Toggle menu
function closeTeamMenu() {
  document.getElementById('team-menu').classList.remove('open');
  document.getElementById('teams-btn').classList.remove('open');
  document.getElementById('menu-backdrop').classList.remove('active');
}
document.getElementById('teams-btn').addEventListener('click', e => {
  const menu = document.getElementById('team-menu');
  const btn = document.getElementById('teams-btn');
  const isOpen = menu.classList.contains('open');
  if (isOpen) { closeTeamMenu(); }
  else {
    menu.classList.add('open');
    btn.classList.add('open');
    document.getElementById('menu-backdrop').classList.add('active');
  }
  e.stopPropagation();
});
document.getElementById('menu-backdrop').addEventListener('click', closeTeamMenu);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeTeamMenu(); });

// ── Location filter
document.querySelectorAll('[data-location]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-location]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    filterLocation = btn.dataset.location;
    render();
  });
});

// ── Sort
document.getElementById('sort-select').addEventListener('change', e => {
  sortMode = e.target.value;
  render();
});

// ── Filter & sort
function getFiltered() {
  let list = MATCHES.filter(m => {
    // Location filter
    if (filterLocation === 'home' && !isHome(m)) return false;
    if (filterLocation === 'away' && isHome(m)) return false;
    // Team filter (team||league composite key)
    if (filterTeams.size > 0) {
      const our = getOurTeam(m);
      if (!our || !filterTeams.has(\`\${our}||\${m.league}\`)) return false;
    }
    return true;
  });

  if (sortMode === 'date') {
    list.sort((a, b) => a.date.localeCompare(b.date));
  } else if (sortMode === 'team') {
    list.sort((a, b) => {
      const ta = getOurTeam(a) || '';
      const tb = getOurTeam(b) || '';
      return ta.localeCompare(tb, 'he') || a.date.localeCompare(b.date);
    });
  } else if (sortMode === 'league') {
    list.sort((a, b) => a.league.localeCompare(b.league, 'he') || a.date.localeCompare(b.date));
  }
  return list;
}

// ── Render
function render() {
  const tbody = document.getElementById('matches-body');
  const list = getFiltered();
  document.getElementById('results-count').textContent = list.length;

  if (list.length === 0) {
    tbody.innerHTML = \`<tr><td colspan="7">
      <div class="empty-state">
        <div class="empty-icon">🏀</div>
        <p>לא נמצאו משחקים התואמים את הסינון</p>
      </div>
    </td></tr>\`;
    return;
  }

  let html = '';
  let lastGroupKey = null;

  list.forEach(m => {
    let groupKey;
    if (sortMode === 'date') {
      groupKey = m.date.slice(0, 10);
    } else if (sortMode === 'team') {
      groupKey = getOurTeam(m) || '—';
    } else {
      groupKey = m.league;
    }

    if (groupKey !== lastGroupKey) {
      let groupLabel = groupKey;
      if (sortMode === 'date') {
        const d = new Date(groupKey);
        const days = ['ראשון','שני','שלישי','רביעי','חמישי','שישי','שבת'];
        const months = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
        groupLabel = \`יום \${days[d.getDay()]}, \${d.getDate()} ב\${months[d.getMonth()]} \${d.getFullYear()}\`;
      }
      html += \`<tr class="date-group-header"><td colspan="7">\${groupLabel}</td></tr>\`;
      lastGroupKey = groupKey;
    }

    const ourTeamIsHome = isHome(m);
    const rowClass = ourTeamIsHome ? 'home-row' : '';
    const homeClass = isOurs(m.home) ? 'our-team' : '';
    const awayClass = isOurs(m.away) ? 'our-team' : '';
    const homeBadge = \`<span class="home-badge">בית</span>\`;
    const awayBadge = \`<span class="away-badge">חוץ</span>\`;

    const scoreHtml = m.score
      ? \`<div class="score-box"><span>\${m.homePoints}</span><span class="score-sep">–</span><span>\${m.awayPoints}</span></div>\`
      : \`<span class="score-vs">נגד</span>\`;

    const genderDot = m.gender
      ? \`<span class="gender-dot gender-\${m.gender}" title="\${m.gender === 'F' ? 'נשים' : 'גברים'}"></span>\`
      : '';

    const venue = m.venue ? m.venue.split(',')[0] : '—';

    const d = new Date(m.date);
    const dayNames = ['א׳','ב׳','ג׳','ד׳','ה׳','ו׳','ש׳'];

    html += \`<tr class="\${rowClass}">
      <td class="cell-date">
        <div class="date-day">יום \${dayNames[d.getDay()]}</div>
        <div class="date-full">\${d.getDate().toString().padStart(2,'0')}.\${(d.getMonth()+1).toString().padStart(2,'0')}.\${d.getFullYear()}</div>
        <div class="date-time">\${m.timeLabel}</div>
      </td>
      <td class="cell-team col-home">
        \${ourTeamIsHome ? homeBadge : ''}<span class="\${homeClass}">\${m.home}</span>
      </td>
      <td class="cell-score col-score">\${scoreHtml}</td>
      <td class="cell-team col-away">
        \${!ourTeamIsHome ? awayBadge : ''}<span class="\${awayClass}">\${m.away}</span>
      </td>
      <td class="cell-league col-league">
        \${genderDot}\${m.league}
        \${venue !== '—' ? \`<span class="venue-inline"> · 📍 \${venue}</span>\` : ''}
        \${!ourTeamIsHome && m.hasTransport ? \`<br><a href="\${buildTransportUrl(m)}" target="_blank" class="transport-btn">🚌 הזמן הסעה</a>\` : ''}
        <br><button class="change-btn" onclick='openEmailModal(\${JSON.stringify(m).replace(/'/g, "&#39;")})'>✉ בקש שינוי</button>
      </td>
      <td class="cell-venue col-venue">\${venue}</td>
      <td class="cell-link col-link">\${m.matchUrl ? \`<a href="\${m.matchUrl}" target="_blank" class="match-link" title="עמוד המשחק">↗</a>\` : ''}</td>
    </tr>\`;
  });

  tbody.innerHTML = html;
}

// ── Conflict detection ────────────────────────────────────────────────────────

function detectConflicts() {
  const homeGames = MATCHES.filter(m =>
    isOurs(m.home) &&
    !CONFLICTS_EXCLUDED_PREFIXES.some(p => m.league.startsWith(p))
  );

  // Group by date
  const byDate = new Map();
  for (const m of homeGames) {
    const day = m.date.slice(0, 10);
    if (!byDate.has(day)) byDate.set(day, []);
    byDate.get(day).push(m);
  }

  const conflicts = [];
  for (const [day, games] of byDate) {
    if (games.length < 2) continue;
    games.sort((a, b) => a.date.localeCompare(b.date));

    // Union-Find: group games that conflict (diff < 120 min) into clusters
    const parent = games.map((_, i) => i);
    function find(x) { return parent[x] === x ? x : (parent[x] = find(parent[x])); }
    function union(x, y) { parent[find(x)] = find(y); }

    for (let i = 0; i < games.length; i++)
      for (let j = i + 1; j < games.length; j++)
        if ((new Date(games[j].date) - new Date(games[i].date)) / 60000 < 120)
          union(i, j);

    // Collect clusters with 2+ members
    const clusters = new Map();
    games.forEach((g, i) => {
      const root = find(i);
      if (!clusters.has(root)) clusters.set(root, []);
      clusters.get(root).push(g);
    });

    for (const cluster of clusters.values()) {
      if (cluster.length < 2) continue;
      // Team filter: show the whole conflict if any of its games matches
      if (filterTeams.size > 0 && !cluster.some(m => filterTeams.has(\`\${getOurTeam(m)}||\${m.league}\`))) continue;
      conflicts.push({ day, games: cluster });
    }
  }

  conflicts.sort((x, y) => x.day.localeCompare(y.day));
  return conflicts;
}

function formatDayLabel(dateStr) {
  const d = new Date(dateStr);
  const days = ['ראשון','שני','שלישי','רביעי','חמישי','שישי','שבת'];
  const months = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
  return \`יום \${days[d.getDay()]}, \${d.getDate()} ב\${months[d.getMonth()]} \${d.getFullYear()}\`;
}

function renderConflicts() {
  const conflicts = detectConflicts();
  const container = document.getElementById('conflicts-body');
  const badge = document.getElementById('tab-badge-conflicts');

  badge.textContent = conflicts.length;
  badge.classList.toggle('none', conflicts.length === 0);

  if (conflicts.length === 0) {
    container.innerHTML = \`
      <div class="conflict-empty">
        <div class="empty-icon">✅</div>
        <p>לא נמצאו התנגשויות — כל משחקי הבית מרווחים ביותר משעתיים</p>
      </div>\`;
    return;
  }

  container.innerHTML = conflicts.map(({ day, games }) => {
    const gamesHtml = games.map(m => \`
      <div class="conflict-game">
        <span class="conflict-game-time">\${m.timeLabel}</span>
        <div class="conflict-game-info">
          <div class="conflict-game-team">\${m.league}</div>
          <div class="conflict-game-vs">נגד \${m.away}</div>
          <div class="conflict-game-meta">\${m.home}</div>
          <button class="email-btn" onclick='openEmailModal(\${JSON.stringify(m).replace(/'/g, "&#39;")})'>✉ צור מייל לשינוי</button>
        </div>
      </div>\`).join('');

    return \`
      <div class="conflict-card">
        <div class="conflict-header">
          <span class="conflict-header-date">\${formatDayLabel(day)}</span>
          <span class="conflict-count">\${games.length} משחקי בית</span>
        </div>
        <div class="conflict-body">\${gamesHtml}</div>
      </div>\`;
  }).join('');
}

// ── Free dates ────────────────────────────────────────────────────────────────

function timeToMin(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}
function minToTime(min) {
  return String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0');
}

// A home game in one of these leagues closes the whole day to any other game
const DAY_CLOSING_LEAGUES = new Set(['ליגת על נשים', 'גביע אתנה ווינר']);

// Returns null (day not available) or { existingCount, slots[] }
function analyzeDay(dateStr) {
  const dow = new Date(dateStr).getDay(); // 0=Sun,1=Mon,2=Tue,3=Wed,4=Thu,5=Fri,6=Sat
  const homeMatches = MATCHES.filter(m => m.date.slice(0, 10) === dateStr && isOurs(m.home));
  if (homeMatches.some(m => DAY_CLOSING_LEAGUES.has(m.league))) return null;
  const homeTimes = homeMatches.map(m => timeToMin(m.timeLabel)).sort((a, b) => a - b);
  const n = homeMatches.length;

  if (dow === 5) { // שישי — סלוט יחיד 13:00, רק אם אין משחק (שעון חורף)
    return n === 0 ? { existingCount: 0, slots: ['13:00'] } : null;
  }

  if (dow === 1 || dow === 3 || dow === 4) { // שני/רביעי/חמישי — חלון 17:00-21:00, הפרש שעתיים ממשחק קיים
    if (n === 0) return { existingCount: 0, slots: [] };
    if (n === 1) {
      const t = homeTimes[0];
      const slots = [];
      if (t + 120 <= 21 * 60) slots.push(minToTime(t + 120));
      if (t - 120 >= 17 * 60) slots.push(minToTime(t - 120));
      return slots.length ? { existingCount: 1, slots, matches: homeMatches } : null;
    }
    return null;
  }

  // ראשון, שלישי, שבת — רק אם פנוי לחלוטין
  return n === 0 ? { existingCount: 0, slots: [] } : null;
}

function toggleFreedateDetail(e, id) {
  e.stopPropagation();
  const el = document.getElementById(id);
  if (el) el.classList.toggle('show');
}

function renderFreeDates() {
  const FROM = '2026-10-04';
  let lastMatchDate = FROM;
  for (const m of MATCHES) {
    const d = m.date.slice(0, 10);
    if (d > lastMatchDate) lastMatchDate = d;
  }
  const toDate = new Date(lastMatchDate);
  toDate.setDate(toDate.getDate() + 7); // buffer past the last known match
  const TO = toDate.toISOString().slice(0, 10);

  // חגים וימי זיכרון לעונת 2026–2027 — עדכן ידנית בכל עונה
  const HOLIDAYS_EXCLUDE = new Set([
  ]);
  const HOLIDAYS_NOTE = {};

  // Collect days with available capacity
  const available = [];
  const cur = new Date(FROM);
  const end = new Date(TO);
  while (cur <= end) {
    const key = cur.toISOString().slice(0, 10);
    if (!HOLIDAYS_EXCLUDE.has(key)) {
      const result = analyzeDay(key);
      if (result) available.push({ date: new Date(cur), key, ...result });
    }
    cur.setDate(cur.getDate() + 1);
  }

  const badge = document.getElementById('tab-badge-freedates');
  badge.textContent = available.length;
  badge.classList.toggle('none', available.length === 0);

  const container = document.getElementById('freedates-body');
  if (available.length === 0) {
    container.innerHTML = '<div style="text-align:center;padding:60px;color:var(--muted)">אין תאריכים פנויים בטווח זה</div>';
    return;
  }

  const dayNames   = ['א׳','ב׳','ג׳','ד׳','ה׳','ו׳','ש׳'];
  const monthNames = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];

  // Group by month
  const byMonth = new Map();
  for (const item of available) {
    const mk = \`\${item.date.getFullYear()}-\${item.date.getMonth()}\`;
    if (!byMonth.has(mk)) byMonth.set(mk, { label: \`\${monthNames[item.date.getMonth()]} \${item.date.getFullYear()}\`, items: [] });
    byMonth.get(mk).items.push(item);
  }

  container.innerHTML = [...byMonth.values()].map(({ label, items }) => \`
    <div class="freedates-month">
      <div class="freedates-month-title">\${label}</div>
      <div class="freedates-grid">
        \${items.map(({ date: d, key, existingCount, slots, matches }) => {
          const dow = d.getDay();
          const isWeekend = dow === 5 || dow === 6;
          const hasMatch = existingCount > 0;
          const holidayNote = HOLIDAYS_NOTE[key] || null;
          const classes = [
            'freedate-chip',
            isWeekend ? 'weekend' : '',
            hasMatch  ? 'has-match' : '',
            holidayNote ? 'noted' : '',
          ].filter(Boolean).join(' ');

          const slotsHtml = slots.length
            ? \`<div class="freedate-slots">\${slots.map(s => \`<span class="freedate-slot">פנוי \${s}</span>\`).join('')}</div>\`
            : '';
          const badgeHtml = hasMatch
            ? \`<span class="freedate-match-badge">\${existingCount} משחק</span>\`
            : '';
          const noteHtml = holidayNote
            ? \`<span class="freedate-note">\${holidayNote}</span>\`
            : '';

          const detailId = 'freedate-detail-' + key;
          const detailHtml = hasMatch && matches?.[0]
            ? \`<div class="freedate-match-detail" id="\${detailId}">\${matches[0].home} נגד \${matches[0].away}<br>\${matches[0].league} • \${matches[0].timeLabel}</div>\`
            : '';
          const clickAttr = hasMatch ? \` onclick="toggleFreedateDetail(event, '\${detailId}')"\` : '';

          return \`<div class="\${classes}"\${clickAttr}>
            \${badgeHtml}
            <span class="freedate-dayname">יום \${dayNames[dow]}</span>
            <span class="freedate-num">\${d.getDate()}</span>
            \${slotsHtml}
            \${noteHtml}
            \${detailHtml}
          </div>\`;
        }).join('')}
      </div>
    </div>\`).join('');
}

// ── Optional venues ──────────────────────────────────────────────────────────

function renderOptionalVenues() {
  const container = document.getElementById('optionalvenues-body');
  const badge = document.getElementById('tab-badge-optionalvenues');

  badge.textContent = OPTIONAL_VENUES.length;
  badge.classList.toggle('none', OPTIONAL_VENUES.length === 0);

  if (OPTIONAL_VENUES.length === 0) {
    container.innerHTML = \`
      <div class="venue-empty">
        <div class="empty-icon">🏟️</div>
        <p>אין משחקי חוץ קרובים לקבוצות שאולמן עשוי להתפנות</p>
      </div>\`;
    return;
  }

  let html = '';
  let lastGroupKey = null;

  OPTIONAL_VENUES.forEach(item => {
    const groupKey = item.date.slice(0, 10);
    if (groupKey !== lastGroupKey) {
      html += \`<div class="venue-date-header">\${formatDayLabel(groupKey)}</div>\`;
      lastGroupKey = groupKey;
    }

    html += \`<div class="venue-card">
      <div class="venue-card-main">
        <div>
          <div class="venue-card-label">🏟️ יחידה פנויה</div>
          <div class="venue-card-venue">\${item.venue}</div>
        </div>
        <div class="venue-card-time">\${item.availFrom}–\${item.availTo}</div>
      </div>
      <div class="venue-card-meta">
        <span class="team-line">\${item.team} · \${item.league}</span>
        <span>משחק חוץ מול \${item.opponent} · \${item.timeLabel}\${item.matchUrl ? \` <a href="\${item.matchUrl}" target="_blank" class="match-link" title="עמוד המשחק">↗</a>\` : ''}</span>
      </div>
    </div>\`;
  });

  container.innerHTML = html;
}

// ── Tab switching
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('panel-' + btn.dataset.tab).classList.add('active');
    // Toolbar (location/team/sort filters) only applies to schedule + conflicts,
    // not free-dates or optional-venues
    document.querySelector('.toolbar').style.display =
      (btn.dataset.tab === 'freedates' || btn.dataset.tab === 'optionalvenues') ? 'none' : '';
  });
});

// ── Email modal helpers
function extractId(url) {
  if (!url) return '';
  const match = url.match(/[/]([0-9]+)/);
  return match ? match[1] : '';
}

function formatDateShort(iso) {
  const d = new Date(iso);
  const yy = String(d.getFullYear()).slice(-2);
  return \`\${d.getDate()}/\${d.getMonth() + 1}/\${yy}\`;
}

let _emailMatch = null;

function openEmailModal(match) {
  _emailMatch = match;
  document.getElementById('email-match-summary').textContent =
    \`\${match.home} נגד \${match.away} | \${match.league} | \${match.dateLabel} \${match.timeLabel}\`;
  document.getElementById('email-new-date').value = '';
  document.getElementById('email-new-time').value = '';
  document.getElementById('email-subject').value = '';
  document.getElementById('email-body').value = '';
  document.getElementById('email-overlay').style.display = 'flex';
  document.addEventListener('keydown', _escHandler);
}

function closeEmailModal() {
  document.getElementById('email-overlay').style.display = 'none';
  document.removeEventListener('keydown', _escHandler);
}

function _escHandler(e) { if (e.key === 'Escape') closeEmailModal(); }

function refreshEmail() {
  const m = _emailMatch;
  if (!m) return;
  const newDate = document.getElementById('email-new-date').value;
  const newTime = document.getElementById('email-new-time').value;
  if (!newDate || !newTime) return;

  const matchId = extractId(m.matchUrl);
  const homeId  = extractId(m.homeLink);
  const awayId  = extractId(m.awayLink);
  const origDate = formatDateShort(m.date);
  const nd = new Date(newDate);
  const newDateStr = \`\${nd.getDate()}/\${nd.getMonth() + 1}/\${String(nd.getFullYear()).slice(-2)}\`;

  document.getElementById('email-subject').value =
    \`שינוי משחק - \${m.league}\`;

  document.getElementById('email-body').value =
\`שלום,
בהסכמת שני המאמנים מבקשים להזיז את המשחק מתאריך \${origDate}
לתאריך \${newDateStr} בשעה \${newTime}

\${m.home} \${homeId}
נגד
\${m.away} \${awayId}

אנא אשרו את הבקשה.

תודה רבה\`;
}

function copyField(id) {
  const el = document.getElementById(id);
  navigator.clipboard.writeText(el.value).then(() => {
    const btn = el.parentElement.querySelector('.copy-btn');
    if (!btn) return;
    const orig = btn.textContent;
    btn.textContent = '✓ הועתק';
    btn.classList.add('copied');
    setTimeout(() => { btn.textContent = orig; btn.classList.remove('copied'); }, 1800);
  });
}

function openGmail() {
  const subject = document.getElementById('email-subject').value;
  const body = document.getElementById('email-body').value;
  if (!subject && !body) return;

  const su = encodeURIComponent(subject);
  const bd = encodeURIComponent(body);
  const webUrl = 'https://mail.google.com/mail/?view=cm&su=' + su + '&body=' + bd;

  const ua = navigator.userAgent;
  const isIOS = /iPhone|iPad|iPod/i.test(ua);
  const isAndroid = /Android/i.test(ua);

  if (isAndroid) {
    // Intent URL: Chrome opens Gmail app if installed, falls back to web automatically
    const fallback = encodeURIComponent(webUrl);
    const intentUrl = 'intent://co?subject=' + su + '&body=' + bd +
      '#Intent;scheme=googlegmail;package=com.google.android.gm' +
      ';S.browser_fallback_url=' + fallback + ';end';
    window.location.href = intentUrl;
  } else if (isIOS) {
    // Try Gmail app scheme, fall back to web after 1.5s if app not installed
    const appUrl = 'googlegmail:///co?subject=' + su + '&body=' + bd;
    let fallbackTimer = setTimeout(() => { window.location.href = webUrl; }, 1500);
    document.addEventListener('visibilitychange', function onHidden() {
      if (document.hidden) {
        clearTimeout(fallbackTimer);
        document.removeEventListener('visibilitychange', onHidden);
      }
    });
    window.location.href = appUrl;
  } else {
    window.open(webUrl, '_blank');
  }
}

// ── Init
const total = MATCHES.length;
document.getElementById('total-matches-label').textContent = \`\${total} משחקים עד סוף העונה\`;
document.getElementById('tab-badge-schedule').textContent = total;
render();
renderConflicts();
renderFreeDates();
renderActiveFilters();
renderOptionalVenues();
</script>

<div class="email-modal-overlay" id="email-overlay" onclick="closeEmailModal()">
  <div class="email-modal" onclick="event.stopPropagation()">
    <div class="email-modal-header">
      <span>יצירת מייל לשינוי משחק</span>
      <button onclick="closeEmailModal()">✕</button>
    </div>
    <div class="email-modal-body">
      <div id="email-match-summary" class="email-modal-match-info"></div>
      <div class="email-modal-fields">
        <div>
          <label>תאריך חדש</label>
          <input type="date" id="email-new-date" oninput="refreshEmail()">
        </div>
        <div>
          <label>שעה חדשה</label>
          <input type="time" id="email-new-time" oninput="refreshEmail()">
        </div>
      </div>
      <div class="email-output-block">
        <label>כותרת</label>
        <div>
          <textarea id="email-subject" rows="2" readonly></textarea>
          <button class="copy-btn" onclick="copyField('email-subject')">העתק</button>
        </div>
      </div>
      <div class="email-output-block">
        <label>תוכן</label>
        <div>
          <textarea id="email-body" rows="9" readonly></textarea>
          <button class="copy-btn" onclick="copyField('email-body')">העתק</button>
        </div>
      </div>
      <button class="gmail-btn" onclick="openGmail()">✉ שלח ב-Gmail</button>
    </div>
  </div>
</div>
</body>
</html>`;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const outFile = process.argv[2] || "report.html";
  console.log("Bnei Yehuda – Report Generator");
  console.log("================================");
  console.log("Fetching all season matches…");

  const { matches, optionalVenues } = await fetchAllMatches();
  console.log(`  ✓ ${matches.length} matches fetched`);

  const html = buildHtml(matches, optionalVenues);
  writeFileSync(outFile, html, "utf8");
  console.log(`  ✓ Report written to ${outFile}`);
  console.log(`\nOpen with:  open ${outFile}`);
}

main().catch(err => { console.error("Error:", err.message); process.exit(1); });
