const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

let allPlayers = [];
let currentFilter = "ALL";
let dynastyMode = false;
let debounceTimer = null;
let sortCol = null;   // current sort column key
let sortAsc = false;  // sort direction

// --- Scoring curves: position -> { top, floor, curveExp } ---
// Fitted from 4 years (2022-2025) of actual 16-team 2QB half-PPR scoring data.
// Formula: pts = floor + (top - floor) * ((N - rank) / (N - 1))^curveExp
// curveExp > 1 = top-heavy (elite players separate from the pack).
const SCORING_CURVES = {
    QB:  { top: 373, floor: 75,  curveExp: 1.45 },
    RB:  { top: 288, floor: 27,  curveExp: 2.12 },
    WR:  { top: 258, floor: 48,  curveExp: 1.86 },
    TE:  { top: 204, floor: 30,  curveExp: 2.44 },
    K:   { top: 168, floor: 32,  curveExp: 2.96 },
    DEF: { top: 153, floor: 32,  curveExp: 3.61 },
};

// --- Dynasty age curves (same as dynasty.py) ---
const AGE_CURVES = {
    QB:  { peak: 28, steepness: 0.06 },
    RB:  { peak: 25, steepness: 0.15 },
    WR:  { peak: 27, steepness: 0.10 },
    TE:  { peak: 27, steepness: 0.08 },
    K:   { peak: 30, steepness: 0.03 },
    DEF: { peak: null, steepness: null },
};

const ROSTER_SIZE = 15;

const FP_ECR_URL = "https://www.fantasypros.com/nfl/rankings/superflex-half-point-ppr-cheatsheets.php";

const PROXY_URL = "https://api.allorigins.win/raw?url=";

// --- Helpers ---

function getSettings() {
    return {
        teams: +$("#teams").value,
        budget: +$("#budget").value,
        scoring: $("#scoring").value,
        qb: +$("#qb").value,
        rb: +$("#rb").value,
        wr: +$("#wr").value,
        te: +$("#te").value,
        flex: +$("#flex").value,
        superflex: +$("#superflex").value,
        k: +$("#k").value,
        dst: +$("#dst").value,
        dynasty: $("#dynasty").checked,
    };
}

// --- ECR Fetch ---

async function fetchWithCache(url, cacheKey) {
    const cached = sessionStorage.getItem(cacheKey);
    if (cached) {
        try { return JSON.parse(cached); } catch { /* fall through */ }
    }
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const text = await resp.text();
    try {
        sessionStorage.setItem(cacheKey, JSON.stringify(text));
    } catch { /* sessionStorage full, skip caching */ }
    return text;
}

async function fetchECR() {
    const fpUrl = FP_ECR_URL;
    const cacheKey = "ecr_superflex_half_ppr";
    const html = await fetchWithCache(PROXY_URL + encodeURIComponent(fpUrl), cacheKey);

    // Extract ecrData JSON from page source using brace matching
    const startIdx = html.indexOf("var ecrData = ");
    if (startIdx === -1) throw new Error("Could not find ecrData in FantasyPros page");
    const jsonStart = html.indexOf("{", startIdx);
    let depth = 0, jsonEnd = jsonStart;
    for (let i = jsonStart; i < html.length; i++) {
        if (html[i] === "{") depth++;
        else if (html[i] === "}") depth--;
        if (depth === 0) { jsonEnd = i + 1; break; }
    }
    const jsonStr = html.substring(jsonStart, jsonEnd);

    const ecrData = JSON.parse(jsonStr);
    const players = ecrData.players || [];

    // Map position abbreviations from FP
    const posMap = { QB: "QB", RB: "RB", WR: "WR", TE: "TE", K: "K", DST: "DEF" };

    return players.map(p => {
        const pos = posMap[p.player_position_id] || p.player_position_id;
        // pos_rank is like "RB1", "QB12" — extract the number
        const posRankNum = parseInt((p.pos_rank || "").replace(/\D/g, "")) || 999;
        return {
            name: p.player_name,
            team: (p.player_team_id || "").toUpperCase(),
            position: pos,
            pos_rank: posRankNum,
            ecr_rank: parseFloat(p.rank_ecr) || 999,
        };
    }).filter(p => p.position in SCORING_CURVES);
}

// --- Sleeper age data ---

async function fetchSleeperAges() {
    const cacheKey = "sleeper_players";
    const cached = sessionStorage.getItem(cacheKey);
    let data;
    if (cached) {
        try { data = JSON.parse(cached); } catch { data = null; }
    }
    if (!data) {
        const resp = await fetch("https://api.sleeper.com/players/nfl");
        if (!resp.ok) return {};
        data = await resp.json();
        // Only store what we need to avoid sessionStorage limits
        const slim = {};
        for (const [pid, p] of Object.entries(data)) {
            if (p.age != null) {
                const name = [p.first_name, p.last_name].filter(Boolean).join(" ");
                const pos = p.position || "";
                const team = (p.team || "").toUpperCase();
                slim[`${name}|${pos}|${team}`] = p.age;
                slim[`${name}|${pos}`] = p.age;
            }
        }
        try {
            sessionStorage.setItem(cacheKey, JSON.stringify(slim));
        } catch { /* skip */ }
        return slim;
    }
    return data;
}

function joinAges(players, ageMap) {
    for (const p of players) {
        const strict = `${p.name}|${p.position}|${p.team}`;
        const loose = `${p.name}|${p.position}`;
        p.age = ageMap[strict] ?? ageMap[loose] ?? null;
    }
}

// --- Synthetic Points ---
// Generates projected season point totals from positional rank using
// historical scoring curves. Formula:
//   pts = floor + (top - floor) * ((N - rank) / (N - 1)) ^ curveExp
// where N = number of players at that position.
// curveExp > 1 makes the curve top-heavy (elite players separate).

function syntheticPoints(pos, posRank, totalAtPos) {
    const curve = SCORING_CURVES[pos];
    if (!curve) return 0;
    const N = Math.max(totalAtPos, posRank, 2);
    const ratio = Math.max(0, (N - posRank) / (N - 1));
    return curve.floor + (curve.top - curve.floor) * Math.pow(ratio, curve.curveExp);
}

function assignPoints(players) {
    const posCounts = {};
    for (const p of players) {
        posCounts[p.position] = (posCounts[p.position] || 0) + 1;
    }
    for (const p of players) {
        p.proj_pts = Math.round(syntheticPoints(p.position, p.pos_rank, posCounts[p.position]) * 10) / 10;
    }
}

// --- Replacement Ranks (same logic as config.py) ---

function replacementRanks(settings) {
    const flex = settings.flex;
    const sf = settings.superflex;
    const teams = settings.teams;

    const flexRb = flex * 0.4;
    const flexWr = flex * 0.4;
    const flexTe = flex * 0.2;

    const sfQb = sf * 0.8;
    const sfRb = sf * 0.08;
    const sfWr = sf * 0.08;
    const sfTe = sf * 0.04;

    return {
        QB: Math.round(teams * (settings.qb + sfQb)),
        RB: Math.round(teams * (settings.rb + flexRb + sfRb)),
        WR: Math.round(teams * (settings.wr + flexWr + sfWr)),
        TE: Math.round(teams * (settings.te + flexTe + sfTe)),
        K: teams * settings.k,
        DEF: teams * settings.dst,
    };
}

// --- VBD + Auction $ (same logic as vbd.py) ---

function calculateVBD(players, settings) {
    const repl = replacementRanks(settings);

    // Sort each position by proj_pts descending to find replacement level
    const byPos = {};
    for (const p of players) {
        if (!byPos[p.position]) byPos[p.position] = [];
        byPos[p.position].push(p);
    }

    const replPts = {};
    for (const [pos, rank] of Object.entries(repl)) {
        const sorted = (byPos[pos] || []).slice().sort((a, b) => b.proj_pts - a.proj_pts);
        if (sorted.length >= rank) {
            replPts[pos] = sorted[rank - 1].proj_pts;
        } else if (sorted.length > 0) {
            replPts[pos] = sorted[sorted.length - 1].proj_pts;
        } else {
            replPts[pos] = 0;
        }
    }

    // Calculate VBD — zero out K/DEF, discount non-elite TEs
    for (const p of players) {
        if (p.position === "K" || p.position === "DEF") {
            p.vbd = 0;
        } else {
            p.vbd = Math.max(0, p.proj_pts - (replPts[p.position] || 0));
            // TE discount: top 2-3 TEs keep full value, rest discounted heavily
            // reflects that TE is mostly streamable outside the elite tier
            if (p.position === "TE" && p.pos_rank > 3) {
                p.vbd *= 0.3;
            }
        }
    }

    // Sort by VBD descending
    players.sort((a, b) => b.vbd - a.vbd);

    // Auction dollars — K/DEF get $1, all other budget goes to skill positions
    const rosterPlayers = ROSTER_SIZE * settings.teams;
    const topN = Math.min(rosterPlayers, players.length);
    const distributable = settings.budget * settings.teams - rosterPlayers;

    let draftVbd = 0;
    for (let i = 0; i < topN; i++) draftVbd += players[i].vbd;

    for (let i = 0; i < players.length; i++) {
        if (i < topN && draftVbd > 0) {
            players[i].auction = Math.max(1, Math.round(1 + (players[i].vbd / draftVbd) * distributable));
        } else {
            players[i].auction = 1;
        }
    }

    // Adjust so total equals budget exactly (only adjust skill position players)
    const target = settings.budget * settings.teams;
    let currentTotal = 0;
    for (let i = 0; i < topN; i++) currentTotal += players[i].auction;
    let diff = target - currentTotal;
    if (diff !== 0 && topN > 0) {
        const step = diff > 0 ? 1 : -1;
        let idx = 0;
        while (diff !== 0) {
            if (players[idx].position !== "K" && players[idx].position !== "DEF" && players[idx].auction + step >= 1) {
                players[idx].auction += step;
                diff -= step;
            }
            idx = (idx + 1) % topN;
        }
    }

    // Assign rank
    for (let i = 0; i < players.length; i++) {
        players[i].rank = i + 1;
    }
}

// --- Dynasty ---

function dynastyMultiplier(age, position) {
    if (age == null || !AGE_CURVES[position]) return 1.0;
    const { peak, steepness } = AGE_CURVES[position];
    if (peak == null) return 1.0;

    const diff = age - peak;
    if (diff <= 0) {
        const boost = Math.min(0.3, Math.abs(diff) * steepness * 0.8);
        return 1.0 + boost;
    } else {
        const penalty = diff * steepness;
        return Math.max(0.5, 1.0 - penalty);
    }
}

function applyDynastyValues(players, settings) {
    for (const p of players) {
        const mult = dynastyMultiplier(p.age, p.position);
        p.dynasty_vbd = Math.round(p.vbd * mult * 10) / 10;
    }

    // Re-sort by dynasty VBD
    players.sort((a, b) => b.dynasty_vbd - a.dynasty_vbd);

    // Recalculate auction from dynasty VBD
    const rosterPlayers = ROSTER_SIZE * settings.teams;
    const topN = Math.min(rosterPlayers, players.length);
    const distributable = settings.budget * settings.teams - rosterPlayers;

    let draftVbd = 0;
    for (let i = 0; i < topN; i++) draftVbd += players[i].dynasty_vbd;

    for (let i = 0; i < players.length; i++) {
        if (i < topN && draftVbd > 0) {
            players[i].dynasty_auction = Math.max(1, Math.round(1 + (players[i].dynasty_vbd / draftVbd) * distributable));
        } else {
            players[i].dynasty_auction = 1;
        }
    }

    // Adjust total (skip K/DEF)
    const target = settings.budget * settings.teams;
    let currentTotal = 0;
    for (let i = 0; i < topN; i++) currentTotal += players[i].dynasty_auction;
    let diff = target - currentTotal;
    if (diff !== 0 && topN > 0) {
        const step = diff > 0 ? 1 : -1;
        let idx = 0;
        while (diff !== 0) {
            if (players[idx].position !== "K" && players[idx].position !== "DEF" && players[idx].dynasty_auction + step >= 1) {
                players[idx].dynasty_auction += step;
                diff -= step;
            }
            idx = (idx + 1) % topN;
        }
    }

    // Re-rank
    for (let i = 0; i < players.length; i++) {
        players[i].rank = i + 1;
    }
}

// --- CSV Export ---

function exportCSV() {
    if (!allPlayers.length) return;
    const cols = ["rank", "name", "position", "team"];
    const headers = ["Rank", "Player", "Pos", "Team"];

    if (dynastyMode) {
        cols.push("age");
        headers.push("Age");
    }
    cols.push("proj_pts", "vbd", "auction");
    headers.push("Proj Pts", "VBD", "Auction $");

    if (dynastyMode) {
        cols.push("dynasty_vbd", "dynasty_auction");
        headers.push("Dynasty VBD", "Dynasty $");
    }

    const lines = [headers.join(",")];
    for (const p of allPlayers) {
        const row = cols.map(c => {
            const val = p[c];
            if (val == null) return "";
            if (typeof val === "string" && val.includes(",")) return `"${val}"`;
            return val;
        });
        lines.push(row.join(","));
    }

    const blob = new Blob([lines.join("\n")], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "auction_values.csv";
    a.click();
    URL.revokeObjectURL(url);
}

// --- UI: Column definitions ---
// Each column has a key (for sorting), header label, and render function.

function getColumns() {
    const cols = [
        { key: "rank",     label: "#",    num: true,  render: (p, i) => currentFilter === "ALL" ? p.rank : i + 1 },
        { key: "name",     label: "Player", num: false, render: p => p.name },
        { key: "position", label: "Pos",  num: false, render: p => `<span class="pos-${p.position}">${p.position}</span>` },
        { key: "team",     label: "Tm",   num: false, render: p => p.team || "" },
    ];
    if (dynastyMode) {
        cols.push({ key: "age", label: "Age", num: true, render: p => p.age != null ? Math.round(p.age) : "?" });
    }
    cols.push(
        { key: "proj_pts", label: "Pts",  num: true, render: p => p.proj_pts != null ? p.proj_pts.toFixed(1) : "" },
        { key: "vbd",      label: "VBD",  num: true, render: p => p.vbd != null ? Math.round(p.vbd) : "" },
        { key: "auction",  label: "$",    num: true, render: p => `<span class="auction-cell">$${p.auction}</span>`, cssClass: "auction-cell" },
    );
    if (dynastyMode) {
        cols.push({
            key: "dynasty_auction", label: "Dyn$", num: true,
            render: p => { const da = p.dynasty_auction != null ? p.dynasty_auction : p.auction; return `<span class="dynasty-cell">$${da}</span>`; },
        });
    }
    return cols;
}

function buildHeaders() {
    const row = $("#header-row");
    const cols = getColumns();
    row.innerHTML = cols.map(c => {
        const cls = c.num ? "num sortable" : "sortable";
        const arrow = sortCol === c.key ? (sortAsc ? " ▲" : " ▼") : "";
        return `<th class="${cls}" data-sort="${c.key}">${c.label}${arrow}</th>`;
    }).join("");

    // Attach sort handlers
    row.querySelectorAll("th.sortable").forEach(th => {
        th.style.cursor = "pointer";
        th.addEventListener("click", () => {
            const key = th.dataset.sort;
            if (sortCol === key) {
                sortAsc = !sortAsc;
            } else {
                sortCol = key;
                sortAsc = key === "name" || key === "position" || key === "team"; // text cols default A-Z
            }
            buildHeaders(); // refresh arrows
            renderTable();
        });
    });
}

function getSortedPlayers() {
    let filtered = currentFilter === "ALL"
        ? allPlayers.slice()
        : allPlayers.filter(p => p.position === currentFilter);

    if (sortCol) {
        filtered.sort((a, b) => {
            let va = a[sortCol], vb = b[sortCol];
            // Handle nulls
            if (va == null && vb == null) return 0;
            if (va == null) return 1;
            if (vb == null) return -1;
            // String vs number
            if (typeof va === "string") {
                const cmp = va.localeCompare(vb);
                return sortAsc ? cmp : -cmp;
            }
            return sortAsc ? va - vb : vb - va;
        });
    }
    return filtered;
}

function renderTable() {
    const filtered = getSortedPlayers();
    const cols = getColumns();
    const tbody = $("#rankings-body");
    const rows = [];

    filtered.forEach((p, i) => {
        const cells = cols.map(c => {
            const val = c.render(p, i);
            return `<td${c.num ? ' class="num"' : ''}>${val}</td>`;
        });
        rows.push(`<tr>${cells.join("")}</tr>`);
    });

    tbody.innerHTML = rows.join("");
}

function updateModelPanel(settings) {
    const repl = replacementRanks(settings);
    const auctionCol = dynastyMode ? "dynasty_auction" : "auction";

    // Replacement levels table
    const replBody = $("#repl-table tbody");
    const starterMap = { QB: settings.qb, RB: settings.rb, WR: settings.wr, TE: settings.te, K: settings.k, DEF: settings.dst };
    const posOrder = ["QB", "RB", "WR", "TE", "K", "DEF"];

    // Count players per position and find replacement pts
    const byPos = {};
    for (const p of allPlayers) {
        if (!byPos[p.position]) byPos[p.position] = [];
        byPos[p.position].push(p);
    }

    replBody.innerHTML = posOrder.map(pos => {
        const sorted = (byPos[pos] || []).slice().sort((a, b) => b.proj_pts - a.proj_pts);
        const rank = repl[pos] || 0;
        const replPts = rank > 0 && sorted.length >= rank ? sorted[rank - 1].proj_pts : 0;
        const starters = starterMap[pos] || 0;
        return `<tr>
            <td class="pos-${pos}">${pos}</td>
            <td class="num">${starters}</td>
            <td class="num">${rank}</td>
            <td class="num">${replPts.toFixed(0)}</td>
        </tr>`;
    }).join("");

    // Position spend summary
    const spendBody = $("#spend-table tbody");
    const totalBudget = settings.budget * settings.teams;
    const rosterPlayers = ROSTER_SIZE * settings.teams;
    const topN = Math.min(rosterPlayers, allPlayers.length);

    spendBody.innerHTML = posOrder.map(pos => {
        const posPlayers = allPlayers.filter(p => p.position === pos);
        // Only count players in the draftable pool
        const draftable = posPlayers.filter(p => p.rank <= topN);
        const total = draftable.reduce((s, p) => s + (p[auctionCol] || p.auction), 0);
        const count = draftable.length;
        const avg = count > 0 ? (total / count).toFixed(0) : 0;
        const pct = totalBudget > 0 ? ((total / totalBudget) * 100).toFixed(1) : 0;
        return `<tr>
            <td class="pos-${pos}">${pos}</td>
            <td class="num">${count}</td>
            <td class="num">$${total}</td>
            <td class="num">$${avg}</td>
            <td class="num">${pct}%</td>
        </tr>`;
    }).join("");
}

async function fetchRankings() {
    const settings = getSettings();
    dynastyMode = settings.dynasty;
    sortCol = null; // reset sort on new data
    const status = $("#status");
    status.textContent = "Loading ECR data...";
    $("#rankings").classList.add("loading");

    try {
        status.textContent = "Fetching ECR from FantasyPros...";
        const ecrPromise = fetchECR();
        const agePromise = settings.dynasty ? fetchSleeperAges() : Promise.resolve({});

        let ecrPlayers, ageMap;
        try {
            ecrPlayers = await ecrPromise;
        } catch (err) {
            throw new Error(`ECR fetch failed: ${err.message}`);
        }
        try {
            ageMap = await agePromise;
        } catch (err) {
            console.warn("Age data fetch failed, continuing without ages:", err);
            ageMap = {};
        }

        status.textContent = `Calculating values for ${ecrPlayers.length} players...`;

        // Generate synthetic points
        assignPoints(ecrPlayers);

        // Join age data if dynasty
        if (settings.dynasty) {
            joinAges(ecrPlayers, ageMap);
        }

        // VBD + auction
        calculateVBD(ecrPlayers, settings);

        // Dynasty adjustments
        if (settings.dynasty) {
            applyDynastyValues(ecrPlayers, settings);
        }

        allPlayers = ecrPlayers;
        buildHeaders();
        renderTable();
        updateModelPanel(settings);

        const repl = replacementRanks(settings);
        const replStr = Object.entries(repl).map(([k, v]) => `${k}:${v}`).join(" ");
        $("#info-bar").textContent =
            `${allPlayers.length} players | Budget: $${settings.budget * settings.teams} | Repl: ${replStr}`;
        status.textContent = "Updated";
        setTimeout(() => { status.textContent = ""; }, 2000);
    } catch (err) {
        status.textContent = `Error: ${err.message}`;
        console.error(err);
    } finally {
        $("#rankings").classList.remove("loading");
    }
}

function debouncedFetch() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(fetchRankings, 600);
}

// --- Event Listeners ---

$$(".settings-panel input, .settings-panel select").forEach(el => {
    el.addEventListener("change", debouncedFetch);
    el.addEventListener("input", debouncedFetch);
});

$("#refresh-btn").addEventListener("click", () => {
    // Clear ECR cache on manual refresh to get fresh data
    for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith("ecr_")) sessionStorage.removeItem(key);
    }
    fetchRankings();
});

$("#export-btn").addEventListener("click", exportCSV);

$("#toggle-model").addEventListener("click", () => {
    const panel = $("#model-panel");
    const btn = $("#toggle-model");
    panel.classList.toggle("hidden");
    btn.textContent = panel.classList.contains("hidden") ? "Model Info ▸" : "Model Info ▾";
});

$$(".tab").forEach(tab => {
    tab.addEventListener("click", () => {
        $$(".tab").forEach(t => t.classList.remove("active"));
        tab.classList.add("active");
        currentFilter = tab.dataset.pos;
        sortCol = null; // reset sort when changing position filter
        renderTable();
    });
});

// Initial load
fetchRankings();
