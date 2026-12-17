// Fetches Red Sky's Steam leaderboards and writes them to redsky/leaderboards.json,
// which the Red Sky page (projectanchorage.net/redsky) shows on its Leaderboards tab.
//
// Runs inside GitHub Actions (.github/workflows/leaderboards.yml).
// Steam only allows leaderboard reads with a Steamworks *publisher* Web API key,
// so the key lives in the repo secret STEAM_PUBLISHER_KEY and is never sent to visitors.
//
// Run by hand (Node 18+):  STEAM_PUBLISHER_KEY=xxxx node scripts/fetch-leaderboards.mjs

import { readFile, writeFile } from "node:fs/promises";

const KEY = process.env.STEAM_PUBLISHER_KEY;
const APP_ID = process.env.STEAM_APP_ID || "3612360"; // Red Sky
const TOP_N = Number(process.env.LEADERBOARD_TOP_N || 100);
const OUT = new URL("../redsky/leaderboards.json", import.meta.url);
const API = "https://partner.steam-api.com";

if (!KEY) {
  console.error("Missing STEAM_PUBLISHER_KEY. Add it under repo Settings > Secrets and variables > Actions.");
  process.exit(1);
}

async function steam(path, params) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries({ key: KEY, ...params })) url.searchParams.set(k, String(v));
  const res = await fetch(url);
  if (!res.ok) {
    // Never print the URL: it contains the key.
    throw new Error(`${path} failed: HTTP ${res.status} ${res.statusText}`);
  }
  return res.json();
}

// Steam's response shapes aren't fully documented, so look for the first array
// of objects that has one of the expected fields, wherever it sits.
function findArray(obj, test) {
  if (Array.isArray(obj)) return obj.length && typeof obj[0] === "object" && test(obj[0]) ? obj : null;
  if (obj && typeof obj === "object") {
    for (const v of Object.values(obj)) {
      const found = findArray(v, test);
      if (found) return found;
    }
  }
  return null;
}
const pick = (o, ...names) => {
  for (const n of names) if (o[n] !== undefined) return o[n];
  return undefined;
};

async function main() {
  // 1. Every leaderboard defined for the game
  const lbRes = await steam("/ISteamLeaderboards/GetLeaderboardsForGame/v2/", { appid: APP_ID });
  const list = findArray(lbRes, o => "id" in o || "leaderboardid" in o) || [];
  console.log(`Found ${list.length} leaderboard(s).`);

  const boards = [];
  for (const lb of list) {
    const id = pick(lb, "id", "leaderboardid");
    // 2. Top entries of each board
    const entRes = await steam("/ISteamLeaderboards/GetLeaderboardEntries/v1/", {
      appid: APP_ID,
      leaderboardid: id,
      rangestart: 0,
      rangeend: TOP_N - 1,
      datarequest: "RequestGlobal",
    });
    const raw = findArray(entRes, o => "steamID" in o || "steamid" in o) || [];
    const total = pick(entRes?.leaderboardEntryInformation || {}, "totalLeaderBoardEntryCount", "totalLeaderboardEntryCount");
    boards.push({
      id,
      name: pick(lb, "name") || String(id),
      display: pick(lb, "display_name", "displayname", "display") || pick(lb, "name") || String(id),
      sort: pick(lb, "sortmethod", "sort_method") || "",
      displaytype: pick(lb, "displaytype", "display_type") || "Numeric",
      total: Number(total ?? raw.length),
      entries: raw
        .map(e => ({
          rank: Number(pick(e, "rank")),
          steamid: String(pick(e, "steamID", "steamid")),
          score: Number(pick(e, "score")),
        }))
        .sort((a, b) => a.rank - b.rank)
        .slice(0, TOP_N),
    });
    console.log(`  ${boards.at(-1).display}: ${boards.at(-1).entries.length} entries`);
  }

  // 3. Steam names and avatars for everyone on the boards
  const ids = [...new Set(boards.flatMap(b => b.entries.map(e => e.steamid)))];
  const players = {};
  for (let i = 0; i < ids.length; i += 100) {
    const res = await steam("/ISteamUser/GetPlayerSummaries/v2/", { steamids: ids.slice(i, i + 100).join(",") });
    for (const p of res?.response?.players || []) players[p.steamid] = p;
  }
  for (const b of boards) {
    for (const e of b.entries) {
      const p = players[e.steamid] || {};
      e.name = p.personaname || "Unknown commander";
      e.avatar = p.avatarmedium || p.avatar || "";
      e.profile = p.profileurl || `https://steamcommunity.com/profiles/${e.steamid}`;
    }
  }

  // 4. Only write when something changed, so the repo doesn't get a commit every 30 minutes
  let previous = null;
  try { previous = JSON.parse(await readFile(OUT, "utf8")); } catch {}
  if (previous && JSON.stringify(previous.boards) === JSON.stringify(boards)) {
    console.log("No changes since last run.");
    return;
  }
  const out = { updated: new Date().toISOString(), appid: Number(APP_ID), boards };
  await writeFile(OUT, JSON.stringify(out, null, 2) + "\n");
  console.log("Wrote redsky/leaderboards.json");
}

main().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
