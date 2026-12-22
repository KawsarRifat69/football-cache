import fs from "node:fs/promises";

const FD_LEAGUES = ["PL", "PD", "BL1", "SA", "FL1", "CL", "PPL"];
const EXTRA_LEAGUES = [
  { code: "SAU", name: "Saudi Pro League", apiFootballId: 307 },
  { code: "TUR", name: "Super Lig", apiFootballId: 203 },
];

const EMBEDDED_KEYS = {
  fd: [
    "dbbabd00d61843439237c4c3d3d18ac8",
    "70bedcc85da24daf9a30baa85e3ef767",
    "84f85478dd044e91829ba640a1efb074",
    "dc001bab1cdd4609898fac874e5a3bc0",
    "7ec0e11e5c234cbdb365fdada31320ce",
  ],
  hl: [
    "f122558b-df96-421d-997e-27c1004a3ccf",
    "e50261f2-864a-4e1f-806d-93e74e99896a",
    "8b6ef0a6-868a-43d5-bcef-ffec4b1c20b0",
    "d026f6f1-3a1d-430f-b347-2c67b3e90801",
    "816d8666-d833-465e-81b4-e9836adbaaaf",
  ],
  af: [
    "0eac4d62ccce6f58232364fbc83442cd",
    "e80504fb10be3e1e981113f29b44218c",
    "9f55091e2d3a46cf4b7e100db3b388fd",
  ],
  goal: [
    "gapi_1870a415f23d50e12bcd8b826beefbbfa22ac5198f0529aeefe380d6ec1151cc",
    "gapi_307ee6b95b86c5ba1f338afe9ffee595968e9ff00d625781041c8734f4c815f0",
    "gapi_01f0a6689a74d0427b89effba4e7ad837a1d323109d001f0d30a456d542ab87d",
    "gapi_abed6f123378f821162fcece19309b198858266d398abdd688ec0a09589f9fc4",
    "gapi_41a1fd5e232265f63cb3f2d9ae37df7dffc745b19a57a8365859ea8831518871",
    "gapi_bd212b5cf89bee9e413795c0faa62967434c31dc18e61059105fcedb4ea8af3e",
  ],
};

const parseEnvPool = (envVal, fallback) => {
  const list = (envVal || "").split(",").map((k) => k.trim()).filter(Boolean);
  return list.length ? list : fallback;
};

const KEY_POOLS = {
  fd: parseEnvPool(process.env.FOOTBALL_DATA_KEYS, EMBEDDED_KEYS.fd),
  hl: parseEnvPool(process.env.HIGHLIGHTLY_KEYS, EMBEDDED_KEYS.hl),
  af: parseEnvPool(process.env.APIFOOTBALL_KEYS, EMBEDDED_KEYS.af),
  goal: parseEnvPool(process.env.GOAL_API_KEYS, EMBEDDED_KEYS.goal),
};

// Role-based per-key caps & run ceilings
const POLICY = {
  fd: { role: "standings_fixtures_eu", idx: 0, delayMs: 6500, maxPerKey: 8, runMax: 40, totalUsed: 0, used: {}, lastAt: {} },
  af: { role: "saudi_turkey_ratings", idx: 0, delayMs: 1500, maxPerKey: 25, runMax: 75, totalUsed: 0, used: {}, lastAt: {} },
  hl: { role: "analysis_fallback", idx: 0, delayMs: 1500, maxPerKey: 20, runMax: 100, totalUsed: 0, used: {}, lastAt: {} },
  goal: { role: "h2h_archive", idx: 0, delayMs: 2000, maxPerKey: 10, runMax: 60, totalUsed: 0, used: {}, lastAt: {} },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function nextKey(provider) {
  const pool = KEY_POOLS[provider];
  const st = POLICY[provider];
  if (!pool?.length || st.totalUsed >= st.runMax) return null;

  for (let i = 0; i < pool.length; i++) {
    const pointer = (st.idx + i) % pool.length;
    const key = pool[pointer];
    if ((st.used[key] || 0) < st.maxPerKey) {
      st.idx = (pointer + 1) % pool.length;
      return key;
    }
  }
  return null;
}

async function fetchWithPool(provider, url, buildHeaders) {
  const pool = KEY_POOLS[provider];
  const st = POLICY[provider];
  if (!pool?.length) return null;

  for (let attempt = 0; attempt < pool.length; attempt++) {
    const key = nextKey(provider);
    if (!key) return null;

    const wait = st.delayMs - (Date.now() - (st.lastAt[key] || 0));
    if (wait > 0) await sleep(wait);

    st.lastAt[key] = Date.now();
    st.used[key] = (st.used[key] || 0) + 1;
    st.totalUsed += 1;

    try {
      const res = await fetch(url, { headers: buildHeaders(key) });
      if (res.status === 429 || res.status === 401 || res.status === 403) {
        st.used[key] = st.maxPerKey;
        continue;
      }
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }
  return null;
}

function buildTeamWindows(matches) {
  const byTeam = new Map();
  for (const m of matches) {
    for (const side of ["home", "away"]) {
      const team = m[side];
      if (!team?.id) continue;
      if (!byTeam.has(team.id)) {
        byTeam.set(team.id, { id: team.id, name: team.name, finished: [], upcoming: [] });
      }
      const bucket = byTeam.get(team.id);
      if (m.status === "FINISHED") bucket.finished.push(m);
      else bucket.upcoming.push(m);
    }
  }
  const summary = {};
  for (const [id, entry] of byTeam.entries()) {
    entry.finished.sort((a, b) => new Date(b.utcDate) - new Date(a.utcDate));
    entry.upcoming.sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
    summary[id] = {
      name: entry.name,
      last5: entry.finished.slice(0, 5),
      upcoming3: entry.upcoming.slice(0, 3),
    };
  }
  return summary;
}

async function fetchFdLeague(code) {
  const standingsJson = await fetchWithPool(
    "fd",
    `https://api.football-data.org/v4/competitions/${code}/standings`,
    (key) => ({ "X-Auth-Token": key })
  );
  const matchesJson = await fetchWithPool(
    "fd",
    `https://api.football-data.org/v4/competitions/${code}/matches`,
    (key) => ({ "X-Auth-Token": key })
  );
  if (!standingsJson && !matchesJson) return null;

  const standings =
    standingsJson?.standings?.find((s) => s.type === "TOTAL")?.table?.map((row) => ({
      position: row.position,
      teamId: row.team.id,
      teamName: row.team.name,
      logo: row.team.crest || null,
      played: row.playedGames,
      won: row.won,
      draw: row.draw,
      lost: row.lost,
      gf: row.goalsFor,
      ga: row.goalsAgainst,
      gd: row.goalDifference,
      points: row.points,
    })) || [];

  const matches = (matchesJson?.matches || []).map((m) => ({
    id: m.id,
    utcDate: m.utcDate,
    status: m.status,
    home: { id: m.homeTeam.id, name: m.homeTeam.name, goals: m.score?.fullTime?.home ?? null },
    away: { id: m.awayTeam.id, name: m.awayTeam.name, goals: m.score?.fullTime?.away ?? null },
  }));

  return { standings, matches };
}

async function fetchAfLeague(apiFootballId, season = 2026) {
  const headers = (key) => ({ "x-apisports-key": key });
  const standingsJson = await fetchWithPool(
    "af",
    `https://v3.football.api-sports.io/standings?league=${apiFootballId}&season=${season}`,
    headers
  );
  const fixturesJson = await fetchWithPool(
    "af",
    `https://v3.football.api-sports.io/fixtures?league=${apiFootballId}&season=${season}`,
    headers
  );
  if (!standingsJson && !fixturesJson) return null;

  const tableRows = standingsJson?.response?.[0]?.league?.standings?.[0] || [];
  const standings = tableRows.map((row) => ({
    position: row.rank,
    teamId: row.team.id,
    teamName: row.team.name,
    logo: row.team.logo || null,
    played: row.all.played,
    won: row.all.win,
    draw: row.all.draw,
    lost: row.all.lose,
    gf: row.all.goals.for,
    ga: row.all.goals.against,
    gd: row.goalsDiff,
    points: row.points,
  }));

  const matches = (fixturesJson?.response || []).map((item) => ({
    id: item.fixture.id,
    utcDate: item.fixture.date,
    status: item.fixture.status.short === "FT" ? "FINISHED" : "SCHEDULED",
    home: { id: item.teams.home.id, name: item.teams.home.name, goals: item.goals.home },
    away: { id: item.teams.away.id, name: item.teams.away.name, goals: item.goals.away },
  }));

  return { standings, matches };
}

async function fetchGoalH2H(teamA, teamB) {
  return fetchWithPool(
    "goal",
    `https://api.goalapi.com/v1/h2h/${encodeURIComponent(teamA)}/${encodeURIComponent(teamB)}`,
    (key) => ({ Authorization: `Bearer ${key}`, "X-API-Key": key })
  );
}

function isValidPayload(output) {
  const pl = output?.leagues?.PL;
  return Boolean(pl && Array.isArray(pl.standings) && pl.standings.length > 0);
}

async function readJsonSafe(filePath) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function run() {
  const prev =
    (await readJsonSafe("data/football.last-good.json")) ||
    (await readJsonSafe("data/football.json")) ||
    {};

  const output = {
    updatedAt: new Date().toISOString(),
    roles: {
      fd: POLICY.fd.role,
      af: POLICY.af.role,
      hl: POLICY.hl.role,
      goal: POLICY.goal.role,
    },
    leagues: {},
    h2h: prev.h2h || {},
  };

  for (const code of FD_LEAGUES) {
    const res = await fetchFdLeague(code);
    if (res) {
      output.leagues[code] = {
        source: "football-data.org",
        standings: res.standings,
        teamWindows: buildTeamWindows(res.matches),
        upcomingSample: res.matches.filter((m) => m.status !== "FINISHED").slice(0, 30),
      };
    } else if (prev.leagues?.[code]) {
      output.leagues[code] = prev.leagues[code];
    }
  }

  for (const lg of EXTRA_LEAGUES) {
    const res = await fetchAfLeague(lg.apiFootballId, 2026);
    if (res) {
      output.leagues[lg.code] = {
        source: "api-football",
        standings: res.standings,
        teamWindows: buildTeamWindows(res.matches),
        upcomingSample: res.matches.filter((m) => m.status !== "FINISHED").slice(0, 30),
      };
    } else if (prev.leagues?.[lg.code]) {
      output.leagues[lg.code] = prev.leagues[lg.code];
    }
  }

  // H2H: max 15 uncached upcoming pairs per run
  const pairsToCheck = new Set();
  for (const lg of Object.values(output.leagues)) {
    for (const m of lg.upcomingSample || []) {
      const pairKey = [m.home?.name, m.away?.name].filter(Boolean).sort().join("__vs__");
      if (pairKey && !output.h2h[pairKey]) pairsToCheck.add(pairKey);
    }
  }

  let h2hFetched = 0;
  for (const pairKey of pairsToCheck) {
    if (h2hFetched >= 15) break;
    const [a, b] = pairKey.split("__vs__");
    const h2hData = await fetchGoalH2H(a, b);
    if (h2hData) {
      output.h2h[pairKey] = h2hData;
      h2hFetched += 1;
    }
  }

  if (!isValidPayload(output)) {
    console.error("Validation failed: keeping existing last-good cache untouched.");
    process.exit(1);
  }

  await fs.mkdir("data", { recursive: true });
  const serialized = JSON.stringify(output, null, 2);
  await fs.writeFile("data/football.last-good.json", serialized);
  await fs.writeFile("data/football.json", serialized);

  console.log("Sync ok. Usage:", {
    fd: POLICY.fd.totalUsed,
    af: POLICY.af.totalUsed,
    hl: POLICY.hl.totalUsed,
    goal: POLICY.goal.totalUsed,
  });
}

run();
