import { DATA_EVENT } from "../app/events";
import { state } from "../app/state";
import { ensureDetails } from "../app/data";
import { CIRCUIT_SHAPES } from "../data/circuits";
import { fetchLiveOrder, type LiveOrder } from "../data/live";
import { flagFor } from "../data/flags";
import { teamColors } from "../data/teams";
import { $, esc } from "../lib/dom";
import { sessionsOf, fmtSessionTime, zoneShort } from "../lib/format";
import type { Race, SeasonData } from "../types";

/**
 * Live view: the circuit layout with the running order on it.
 *
 * The geometry comes from a bundled SVG path, the order and gaps from the
 * published lap times. Nothing here pretends to be GPS: positions along the
 * lap are derived from the gap to the leader and labelled as estimated.
 */

const REFRESH_LIVE_MS = 20_000;
const REFRESH_IDLE_MS = 5 * 60_000;
/** A session counts as live from its start until its usual length is over. */
const LIVE_GRACE_MS = 15 * 60_000;

interface SessionState {
  race: Race;
  session: { name: string; type: string; start: string; minutes: number };
  phase: "live" | "recent" | "upcoming" | "done";
  endsAt: number;
}

let timer: number | null = null;
let loading = false;
let order: LiveOrder | null = null;
let orderKey = "";
let lastAttempt = 0;

function sessionNow(data: SeasonData): SessionState | null {
  const now = Date.now();
  const races = data.races.slice().sort((a, b) => a.round - b.round);

  let upcoming: SessionState | null = null;
  let recent: SessionState | null = null;

  for (const race of races) {
    for (const session of sessionsOf(race)) {
      if (session.type !== "race" && session.type !== "sprint") continue;
      const start = Date.parse(session.start);
      if (Number.isNaN(start)) continue;
      const endsAt = start + Math.max(0, session.minutes || 0) * 60_000;

      if (now >= start && now <= endsAt + LIVE_GRACE_MS) {
        return { race, session, phase: "live", endsAt };
      }
      if (now > endsAt && now <= endsAt + 6 * 60 * 60_000 && !recent) {
        recent = { race, session, phase: "recent", endsAt };
      }
      if (now < start && !upcoming) {
        upcoming = { race, session, phase: "upcoming", endsAt };
      }
    }
  }

  return recent || upcoming;
}

function statusChip(state_: SessionState): string {
  if (state_.phase === "live") return '<span class="live-chip is-live"><span class="live-dot"></span>Live</span>';
  if (state_.phase === "recent") return '<span class="live-chip is-done">Finished</span>';
  if (state_.phase === "upcoming") return '<span class="live-chip">Up next</span>';
  return '<span class="live-chip">Idle</span>';
}

function tower(order_: LiveOrder, limit = 22): string {
  const rows = order_.drivers.slice(0, limit).map((driver) => {
    const gap = driver.pos === 1 ? "Leader" : driver.lapped ? "+1 lap" : "+" + driver.gap.toFixed(3);
    const colours = teamColors(driver.teamId);
    return (
      '<li class="live-row" data-driver="' + esc(driver.code) + '" style="--team:' + esc(colours.dark) + '">' +
        '<span class="live-row__pos' + (driver.pos <= 3 ? " is-p" + driver.pos : "") + '">' + driver.pos + "</span>" +
        '<span class="live-row__code">' + esc(driver.code) + "</span>" +
        '<span class="live-row__name">' + esc(driver.name) + "</span>" +
        '<span class="live-row__gap">' + esc(gap) + "</span>" +
      "</li>"
    );
  });
  return '<ol class="live-tower" aria-label="Running order">' + rows.join("") + "</ol>";
}

function mapPanel(race: Race): string {
  const shape = CIRCUIT_SHAPES[race.round];
  if (!shape) {
    return '<div class="live-map live-map--empty"><p>The circuit map is not available for this round.</p></div>';
  }
  return (
    '<div class="live-map">' +
      '<svg class="live-map__svg" viewBox="0 0 500 500" role="img" aria-label="' +
        esc(race.circuit || race.name) + ' layout">' +
        '<path class="live-map__track" id="live-track" d="' + shape.track + '"></path>' +
        '<g class="live-map__cars" id="live-cars"></g>' +
      "</svg>" +
      '<p class="live-map__note">Positions along the lap are estimated from the gap to the leader.</p>' +
    "</div>"
  );
}

/** Crops the view box to the drawn track so the layout fills the panel. */
function fitMap(): void {
  const svg = $(".live-map__svg");
  const track = $("#live-track");
  if (!(svg instanceof SVGSVGElement) || !(track instanceof SVGPathElement)) return;
  const box = track.getBBox();
  if (!box.width || !box.height) return;
  const pad = Math.max(box.width, box.height) * 0.07;
  const width = box.width + pad * 2;
  const height = box.height + pad * 2;
  svg.setAttribute("viewBox", [box.x - pad, box.y - pad, width, height].map((n) => n.toFixed(1)).join(" "));
  // Match the element to the crop so the track is not letterboxed in a square.
  svg.style.aspectRatio = width.toFixed(2) + " / " + height.toFixed(2);
}

/** Places every car along the track path from its gap to the leader. */
function placeCars(order_: LiveOrder, session: SessionState): void {
  const host = $("#live-cars");
  const path = $("#live-track");
  if (!(host instanceof SVGGElement) || !(path instanceof SVGPathElement)) return;

  const length = path.getTotalLength();
  if (!length) return;

  const leader = order_.drivers.find((driver) => driver.pos === 1) || order_.drivers[0];
  const lapSeconds = leader?.lastLap && leader.lastLap > 30 ? leader.lastLap : 90;
  const running = session.phase === "live";
  const startMs = Date.parse(session.session.start);
  // The leader starts at the line and moves one lap every lapSeconds.
  const leaderFraction = running && Number.isFinite(startMs)
    ? (((Date.now() - startMs) / 1000) % lapSeconds) / lapSeconds
    : 0;

  host.innerHTML = order_.drivers
    .map((driver) => {
      const behind = driver.pos === 1 ? 0 : Math.min(driver.gap / lapSeconds, 0.98);
      let fraction = leaderFraction - behind;
      fraction -= Math.floor(fraction);
      const point = path.getPointAtLength(fraction * length);
      const size = driver.pos === 1 ? 11 : 9.5;
      // Team colours, so a car can be spotted at a glance: the dark tone from
      // the palette is used instead of the page accent.
      const colours = teamColors(driver.teamId);
      return (
        '<g class="live-car" transform="translate(' + point.x.toFixed(1) + " " + point.y.toFixed(1) + ')"' +
          ' style="--car:' + esc(colours.dark) + ";--car-text:" + esc(onTeamColor(colours.dark)) + '">' +
          '<circle r="' + size + '"></circle>' +
          '<text y="3.2" text-anchor="middle">' + esc(driver.code) + "</text>" +
        "</g>"
      );
    })
    .join("");
}

/** Picks black or white text for a team colour, whichever contrasts more. */
function onTeamColor(hex: string): string {
  const value = hex.replace("#", "");
  if (value.length !== 6) return "#0b0b0c";
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  // Relative luminance (WCAG): light backgrounds get dark text.
  const channel = (c: number): number => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const luminance = 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  return luminance > 0.45 ? "#0b0b0c" : "#ffffff";
}

function header(state_: SessionState): string {
  const when = new Date(state_.session.start);
  return (
    '<div class="live-head">' +
      '<div class="live-head__text">' +
        '<p class="live-head__eyebrow">' +
          '<span class="live-head__flag">' + flagFor(state_.race.country) + "</span>" +
          "Round " + state_.race.round + " · " + esc(state_.session.name) +
        "</p>" +
        '<h2 class="live-head__title">' + esc(state_.race.name) + "</h2>" +
        '<p class="live-head__meta">' + esc(state_.race.circuit) +
          " · " + esc(fmtSessionTime(when)) + " " + esc(zoneShort(when)) + "</p>" +
      "</div>" +
      statusChip(state_) +
    "</div>"
  );
}

function body(data: SeasonData): string {
  const session = sessionNow(data);
  if (!session) {
    return '<p class="live-empty">No race weekend is running right now. The next session appears here.</p>';
  }

  const key = data.season + ":" + session.race.round;
  if (key !== orderKey && !loading && Date.now() - lastAttempt > 30_000) {
    void loadOrder(data, session);
  }

  const current = orderKey === key ? order : null;
  const lapLine = current
    ? '<p class="live-head__lap">' +
      (current.final
        ? "Final classification · " + current.drivers.length + " cars"
        : current.provisional
          ? "Starting order · waiting for lap timing"
          : (session.phase === "live" ? "Lap " + current.lap : "Final classification") +
            " · " + current.drivers.length + " cars") +
      "</p>"
    : '<p class="live-head__lap">' + (loading ? "Loading the running order…" : "") + "</p>";

  return (
    header(session) +
    lapLine +
    '<div class="live-grid">' +
      mapPanel(session.race) +
      '<div class="live-side">' +
        (current ? tower(current) : '<p class="live-empty">The running order appears when the session starts.</p>') +
      "</div>" +
    "</div>"
  );
}

/**
 * The final classification from the race sheet. Used once a Grand Prix has run
 * but the lap feed is not published: it is the official order, so the map shows
 * where everyone finished instead of the grid.
 */
function finalOrder(race: Race): LiveOrder | null {
  const rows = state.details?.races[race.round];
  if (!rows?.length) return null;
  const order_ = rows.slice().sort((a, b) => a.pos - b.pos);
  return {
    round: race.round,
    lap: 0,
    totalLaps: 0,
    final: true,
    drivers: order_.map((row, index) => ({
      code: row.code,
      name: row.driver,
      teamId: row.teamId,
      team: row.team,
      pos: row.pos || index + 1,
      laps: row.laps,
      gap: index === 0 ? 0 : Math.min(index * 2, 80),
      lapped: /lapped|\+\d+\s*laps?/i.test(row.status),
      lastLap: 0,
    })),
    fetchedAt: Date.now(),
  };
}

/**
 * A stand-in order for the moments when lap data is not published yet: the
 * grid (or qualifying order) still tells you who is where on the track, so the
 * map is useful instead of empty.
 */
function provisionalOrder(race: Race): LiveOrder | null {
  const bundle = state.details;
  if (!bundle) return null;
  const grid = (bundle.races[race.round] || []).filter((row) => row.grid > 0);
  const quali = bundle.qualifying[race.round] || [];
  const rows = grid.length
    ? grid.slice().sort((a, b) => a.grid - b.grid).map((row, index) => ({
        code: row.code,
        name: row.driver,
        teamId: row.teamId,
        team: row.team,
        pos: index + 1,
      }))
    : quali.slice().sort((a, b) => a.pos - b.pos).map((row) => ({
        code: row.code,
        name: row.driver,
        teamId: row.teamId,
        team: row.team,
        pos: row.pos,
      }));
  if (!rows.length) return null;
  return {
    round: race.round,
    lap: 0,
    totalLaps: 0,
    provisional: true,
    drivers: rows.map((row) => ({
      code: row.code,
      name: row.name,
      teamId: row.teamId,
      team: row.team,
      pos: row.pos,
      laps: 0,
      gap: (row.pos - 1) * 2,
      lapped: false,
      lastLap: 0,
    })),
    fetchedAt: Date.now(),
  };
}

async function loadOrder(data: SeasonData, session: SessionState): Promise<void> {
  loading = true;
  lastAttempt = Date.now();
  const controller = new AbortController();
  const timerId = window.setTimeout(() => controller.abort(), 60_000);
  try {
    // Lap pages are heavy and the summary refresh fires at the same moment, so
    // give it a head start instead of pushing both into the rate limit.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    let result: LiveOrder | null = null;
    for (let attempt = 0; attempt < 3 && !result && !controller.signal.aborted; attempt += 1) {
      try {
        result = await fetchLiveOrder(data, session.race.round, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (attempt === 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 3000 * (attempt + 1)));
      }
    }
    if (result) {
      order = result;
    } else {
      // A finished Grand Prix with no lap feed still has an official order.
      order =
        session.phase === "recent" || session.phase === "done"
          ? finalOrder(session.race) || provisionalOrder(session.race) || order
          : provisionalOrder(session.race) || order;
    }
    if (order) {
      orderKey = data.season + ":" + session.race.round;
      paint();
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      console.warn("[F1] Live timing unavailable:", error);
      const fallback =
        session.phase === "recent" || session.phase === "done"
          ? finalOrder(session.race) || provisionalOrder(session.race)
          : provisionalOrder(session.race);
      if (fallback) {
        order = fallback;
        orderKey = data.season + ":" + session.race.round;
        paint();
      }
    }
  } finally {
    window.clearTimeout(timerId);
    loading = false;
    schedule(data);
  }
}

function schedule(data: SeasonData): void {
  stopSchedule();
  // Only the visible view keeps polling; switching away must not leave a
  // background timer fetching lap pages every twenty seconds.
  if (document.body.dataset.view !== "live") return;
  const session = sessionNow(data);
  const delay = session?.phase === "live" ? REFRESH_LIVE_MS : REFRESH_IDLE_MS;
  timer = window.setTimeout(() => {
    timer = null;
    if (document.body.dataset.view !== "live") return;
    const next = sessionNow(data);
    if (next) void loadOrder(data, next);
    else schedule(data);
  }, delay);
}

function stopSchedule(): void {
  if (timer !== null) {
    window.clearTimeout(timer);
    timer = null;
  }
}

export function renderLive(): void {
  const host = $("#live-body");
  if (!host || !state.data) return;
  host.innerHTML = body(state.data);
  fitMap();
  const session = sessionNow(state.data);
  if (session && order && orderKey === state.data.season + ":" + session.race.round) {
    placeCars(order, session);
  }
}

function paint(): void {
  const host = $("#live-body");
  if (!host || !state.data) return;
  host.innerHTML = body(state.data);
  fitMap();
  const session = sessionNow(state.data);
  if (session && order) placeCars(order, session);
}

export function initLive(): void {
  document.addEventListener(DATA_EVENT, () => {
    if (document.body.dataset.view === "live") renderLive();
  });
  document.addEventListener("f1:view", (event) => {
    const view = (event as CustomEvent<string>).detail;
    if (view !== "live") {
      stopSchedule();
      return;
    }
    // The provisional order comes from the result sheets, so make sure they
    // are on their way even when the visitor lands on Live first.
    void ensureDetails();
    renderLive();
    if (state.data) schedule(state.data);
  });
}

