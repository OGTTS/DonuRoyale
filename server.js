/**
 * Donut Royale server v5 — zero dependencies (Node built-ins only)
 * Run:  node server.js        (PORT env optional, default 8000)
 *
 * DonutSMP-only unified balance ($):
 *  - Shorthand amounts ("10k", "1m", "250m", "1b") supported everywhere
 *  - 1x Deposit Wager Lock (deposit 100M -> must wager 100M before withdrawing)
 *  - Max Withdraw $250,000,000 (250M) + Per-Player 5-Minute Withdraw Cooldown
 *  - 1B & >1B Deposit Tier Celebration broadcasts
 *  - Manual Referral Code + Promo Code system + $10M Referral Vaults
 *  - Arena Locked state (Owner-toggleable, locked by default)
 */
const OWNER = (process.env.OWNER_IGN || "Vynn_Noir").trim();
const OWNERS = new Set([OWNER.toLowerCase()]);
let primaryWebOwnerIgn = OWNER;
const COOWNERS = new Set((process.env.COOWNERS_IGN || "Vynn_Co").split(",").map(s => s.trim().toLowerCase()).filter(Boolean));
const ADMINS = new Set((process.env.ADMINS_IGN || "Vynn_Admin").split(",").map(s => s.trim().toLowerCase()).filter(Boolean));
const MODS = new Set((process.env.MODS_IGN || "Vynn_Mod").split(",").map(s => s.trim().toLowerCase()).filter(Boolean));

const VAULT_AMOUNT = 10_000_000;
const REF_DEPOSIT_REQ = 1_000_000;
const REF_WAGER_REQ = 3_000_000;
const MIN_DEPOSIT = 1_000_000;
const MAX_DEPOSIT = 3_000_000_000;
const MAX_WITHDRAW = 250_000_000;
const WITHDRAW_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes per individual player

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// Persistent shared secret between server.js and /home/user/bot/donut-bot.js
const BOT_SECRET_FILE = path.join(__dirname, "bot", ".bot-secret");
function loadOrCreateBotSecret() {
  if (process.env.BOT_SECRET) return process.env.BOT_SECRET.trim();
  try {
    if (fs.existsSync(BOT_SECRET_FILE)) {
      const s = fs.readFileSync(BOT_SECRET_FILE, "utf8").trim();
      if (s.length >= 16) return s;
    }
    fs.mkdirSync(path.dirname(BOT_SECRET_FILE), { recursive: true });
    const generated = "dr_live_" + crypto.randomBytes(16).toString("hex");
    fs.writeFileSync(BOT_SECRET_FILE, generated + "\n", { mode: 0o600 });
    return generated;
  } catch {
    return "dr_live_default_change_me_9f8a7b6c";
  }
}
let BOT_SECRET = loadOrCreateBotSecret();

function parseAmt(v) {
  if (typeof v === "number") return Number.isFinite(v) ? Math.floor(v) : 0;
  const s = String(v ?? "").trim().replace(/[$,_\s]/g, "").toLowerCase();
  if (!s) return 0;
  const m = s.match(/^(\d+(?:\.\d+)?)([kmb])?$/);
  if (!m) return 0;
  const num = parseFloat(m[1]);
  const mult = m[2] === "k" ? 1e3 : m[2] === "m" ? 1e6 : m[2] === "b" ? 1e9 : 1;
  return Math.floor(num * mult);
}

const VPN_API_KEY = process.env.VPN_API_KEY || "";
const IPHUB_KEY = process.env.IPHUB_KEY || "";
const vpnCache = new Map();

function clientIp(req) {
  const xff = (req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return xff || req.socket.remoteAddress || "";
}
function isPrivateIp(ip) {
  return !ip || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|::ffff:(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.))/.test(ip) || ip === "::1";
}
async function vpnBlocked(req) {
  const ip = clientIp(req);
  if (req.headers["x-vpn-block"] === "1") return true;
  if (!ip || isPrivateIp(ip)) return false;
  if (vpnCache.has(ip)) return vpnCache.get(ip);
  try {
    if (VPN_API_KEY) {
      const r = await fetch(`https://pro.ip-api.com/json/${encodeURIComponent(ip)}?key=${VPN_API_KEY}&fields=proxy,hosting,status`);
      const j = await r.json();
      const blocked = !!(j && j.status === "success" && (j.proxy || j.hosting));
      vpnCache.set(ip, blocked);
      return blocked;
    }
    if (IPHUB_KEY) {
      const r = await fetch(`https://v2.api.iphub.info/ip/${encodeURIComponent(ip)}`, { headers: { "X-Key": IPHUB_KEY } });
      const j = await r.json();
      const blocked = !!(j && j.block === 1);
      vpnCache.set(ip, blocked);
      return blocked;
    }
  } catch {}
  return false;
}

const PORT = process.env.PORT || 8000;
let publicDomain = (process.env.PUBLIC_DOMAIN || "donutroyale.com").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
const DB_FILE = path.join(__dirname, "data", "donutroyale-db.json");
const SERVER_BOOT_AT = Date.now();

const clients = new Set();
const users = new Map();
const deposits = [];
const withdraws = [];
const vaults = [];
const securityFlags = [];
const notifications = [];
const mutedIgns = new Set();
const chatHistory = [];
let ownerFund = 100_000_000;
const fundLog = [{ amount: 100_000_000, by: OWNER, at: Date.now() }];
let arenaLocked = true;
let seq = 1;
let payTargetIgn = OWNER;

const botState = {
  botIgn: OWNER,
  host: "donutsmp.net",
  lastSeenAt: 0,
  autoPayWithdraws: true, // Automatic instant payouts enabled per Owner preference
  pos: null,
  activity: "Idle",
  depositsHandled: 0,
  withdrawsPaid: 0,
  logs: [],
};
const seenBotTx = new Map(); // dedupKey -> timestamp

function pushBotLog(kind, msg) {
  botState.logs.unshift({ kind, msg, at: Date.now() });
  if (botState.logs.length > 30) botState.logs.pop();
}

function pubBotState() {
  const online = (Date.now() - botState.lastSeenAt) < 25_000;
  return {
    online,
    payTargetIgn,
    botIgn: botState.botIgn || payTargetIgn,
    host: botState.host,
    lastSeenAt: botState.lastSeenAt,
    autoPayWithdraws: botState.autoPayWithdraws,
    pos: botState.pos,
    activity: online ? botState.activity : "Offline (Start donut-bot.js on your PC/VPS)",
    depositsHandled: botState.depositsHandled,
    withdrawsPaid: botState.withdrawsPaid,
    logs: botState.logs.slice(0, 15),
  };
}

function checkBotAuth(req, res) {
  const got = String(req.headers["x-bot-secret"] || "").trim();
  if (!got || got.length !== BOT_SECRET.length) {
    sendJson(res, 401, { ok: false, error: "Unauthorized bot secret" });
    return false;
  }
  const ok = crypto.timingSafeEqual(Buffer.from(got), Buffer.from(BOT_SECRET));
  if (!ok) {
    sendJson(res, 401, { ok: false, error: "Unauthorized bot secret" });
    return false;
  }
  return true;
}

function handleIncomingBotPayment({ payer, amount, rawChat, txId }) {
  const cleanPayer = String(payer || "").trim();
  const amt = parseAmt(amount);
  if (!IGN_RE.test(cleanPayer) || !amt || amt <= 0) {
    return { ok: false, error: "Invalid payer IGN or amount" };
  }
  // Deduplicate identical (payer, amount) within 4 seconds or exact txId
  const now = Date.now();
  for (const [k, ts] of seenBotTx.entries()) {
    if (now - ts > 60_000) seenBotTx.delete(k);
  }
  const dedupKey = txId || `${cleanPayer.toLowerCase()}:${amt}:${Math.floor(now / 4000)}`;
  if (seenBotTx.has(dedupKey)) {
    return { ok: true, duplicate: true };
  }
  seenBotTx.set(dedupKey, now);

  const u = ensureUser(cleanPayer);

  // Case A: Small verification payment ($100 - $299) -> +$1,000,000 Verification Bonus (once per user)
  if (amt >= 100 && amt < 300) {
    if (u.mcVerified) {
      pushBotLog("info", `Ignored repeat verify payment $${amt} from ${u.ign}`);
      return { ok: true, kind: "already_verified", user: pubUser(u) };
    }
    u.mcVerified = true;
    const bonus = 1_000_000;
    u.wallet += bonus;
    u.wagerReq = (u.wagerReq || 0) + bonus;
    u.wagerReqTotal = (u.wagerReqTotal || 0) + bonus;
    pushBotLog("verify", `Verified ${u.ign} via $${amt} /pay -> credited +$1,000,000 bonus`);
    broadcast({ type: "deposit_live", ign: u.ign, amount: bonus, wallet: u.wallet, id: "VER-" + (seq++), at: now });
    return { ok: true, kind: "verified", bonus, user: pubUser(u) };
  }

  // Case B: Standard DonutSMP Deposit ($1M - $3B)
  if (amt < MIN_DEPOSIT) {
    pushBotLog("warn", `Payment $${amt.toLocaleString()} from ${u.ign} is below $1M minimum`);
    notify(u.ign, `⚠️ Received $${amt.toLocaleString()} in-game, which is below the $1,000,000 (1m) minimum deposit.`);
    return { ok: false, error: "Below minimum deposit ($1M)" };
  }
  const cappedAmt = Math.min(MAX_DEPOSIT, amt);

  // Match an existing pending ticket from this IGN if present, otherwise create a confirmed ticket
  let dep = deposits.find(d => d.status === "pending" && !d.isTestSeed && d.ign.toLowerCase() === u.ign.toLowerCase() && d.amount === cappedAmt);
  if (!dep) {
    dep = deposits.find(d => d.status === "pending" && !d.isTestSeed && d.ign.toLowerCase() === u.ign.toLowerCase());
  }
  if (dep) {
    dep.amount = cappedAmt;
    dep.status = "confirmed";
    dep.handledBy = `Bot (${botState.botIgn})`;
    dep.rawChat = String(rawChat || "").slice(0, 200);
    dep.confirmedAt = now;
  } else {
    dep = {
      id: "BOTDEP-" + (seq++),
      ign: u.ign,
      fromIgnRequired: u.ign,
      payCommand: `/pay ${payTargetIgn} ${cappedAmt}`,
      amount: cappedAmt,
      status: "confirmed",
      handledBy: `Bot (${botState.botIgn})`,
      rawChat: String(rawChat || "").slice(0, 200),
      at: now,
    };
    deposits.push(dep);
  }

  creditConfirmedDeposit(u, cappedAmt);
  botState.depositsHandled++;
  pushBotLog("deposit", `Auto-credited +$${cappedAmt.toLocaleString()} to ${u.ign}`);
  notify(u.ign, `✅ DonutSMP Bot verified your /pay: +$${cappedAmt.toLocaleString()} credited!`);
  broadcast({ type: "deposit_live", ign: u.ign, amount: cappedAmt, wallet: u.wallet, id: dep.id, at: now });
  broadcast({ type: "bot_status", bot: pubBotState() });

  return { ok: true, kind: "deposit", deposit: dep, user: pubUser(u) };
}

function seedTestAdminItems() {
  if (!vaults.some(v => v.status === "awaiting_release")) {
    vaults.push(
      { id: "VLT-" + (seq++), referrer: "RoyalTester", referred: "EmeraldMiner", amount: VAULT_AMOUNT, status: "awaiting_release", isTestSeed: true, at: Date.now() },
      { id: "VLT-" + (seq++), referrer: "WhalePlayer", referred: "NetherKnight", amount: VAULT_AMOUNT, status: "awaiting_release", isTestSeed: true, at: Date.now() }
    );
  }
  if (!deposits.some(d => d.status === "pending")) {
    deposits.push({ id: "DEP-" + (seq++), ign: "DonutBuilder", fromIgnRequired: "DonutBuilder", payCommand: `/pay ${payTargetIgn} 5000000`, amount: 5_000_000, status: "pending", isTestSeed: true, at: Date.now() });
  }
  if (!withdraws.some(w => w.status === "pending")) {
    withdraws.push({ id: "WDR-" + (seq++), ign: "SpireExplorer", amount: 12_000_000, status: "pending", isTestSeed: true, at: Date.now() });
  }
}
seedTestAdminItems();

/* ---- Promo Codes ---- */
const promoCodes = new Map([
  ["ROYALE", { code: "ROYALE", amount: 500_000, maxUses: 1000, usedBy: new Set() }],
  ["DONUT1M", { code: "DONUT1M", amount: 1_000_000, maxUses: 1000, usedBy: new Set() }],
  ["KING10M", { code: "KING10M", amount: 10_000_000, maxUses: 500, usedBy: new Set() }],
  ["COMET1B", { code: "COMET1B", amount: 1_000_000_000, maxUses: 250, usedBy: new Set() }],
]);

/* ---- Support Tickets & Player Suggestions ---- */
const tickets = [
  {
    id: "TKT-1001",
    ign: "EmeraldFox",
    category: "Referral Vault",
    priority: "normal",
    subject: "Question about my $10M Referral Vault",
    txRef: "VLT-1",
    status: "open",
    createdAt: Date.now() - 180_000,
    updatedAt: Date.now() - 180_000,
    messages: [
      { id: "m1", author: "EmeraldFox", role: null, text: "Hey Owner! My friend finished wagering $3M — when does the $10M vault unlock?", at: Date.now() - 180_000 }
    ]
  }
];
const suggestions = [];

const GAME_LABELS = {
  crash: "Crash", towers: "Towers", moles: "Whack-a-Mole", hilo: "HiLo", mines: "Mines",
  cases: "Cases", casebattle: "Case Battles", plinko: "Plinko", blackjack: "Blackjack",
  roulette: "Roulette", limbo: "Limbo", dice: "Dice", cf: "Coinflip", rps: "RPS",
  wheel: "Royal Wheel", keno: "Obsidian Keno", lavahop: "Lava Hop",
  chess: "1v1 Chess", geoguesser: "GeoGuesser", connect4: "Connect 4",
  minesweeper: "Minesweeper", colourfind: "Colour Find"
};

function computeFavGame(gamePlays) {
  const gp = gamePlays || {};
  let bestId = null, bestPlays = 0;
  for (const [gid, cnt] of Object.entries(gp)) {
    if (cnt > bestPlays) { bestPlays = cnt; bestId = gid; }
  }
  if (!bestId || bestPlays <= 0) return { id: "cf", name: "Coinflip", plays: 0 };
  return { id: bestId, name: GAME_LABELS[bestId] || bestId, plays: bestPlays };
}

function syncPeakBalance(u) {
  if (!u) return;
  if (typeof u.highestBalance !== "number") u.highestBalance = u.wallet || 0;
  if ((u.wallet || 0) > u.highestBalance) u.highestBalance = u.wallet;
}

/* ---- Legacy Rain Stub (Rain Removed from Chat per User Request) ---- */
let rain = { pot: 0, nextPot: 0, endsAt: 0, joined: new Set() };
function pubRain() { return { pot: 0, nextPot: 0, endsAt: 0, joinedCount: 0, disabled: true }; }

/* ---- 1v1 Arena Rooms ---- */
const arenaRooms = new Map();
function pubRoom(r) {
  return {
    id: r.id, game: r.game, stake: r.stake, host: r.host, guest: r.guest,
    status: r.status, turn: r.turn, winner: r.winner, reason: r.reason || "",
    moves: r.moves, scores: r.scores, seed: r.seed, createdAt: r.createdAt, updatedAt: r.updatedAt,
  };
}

const IGN_RE = /^\.?[A-Za-z0-9_]{3,16}$/;

/* ---- Live Multiplayer Crash Engine ---- */
const BOT_RIDERS = ["KxngDonut", "NetherValk", "EmeraldFox", "SpireLord", "BlazeBaron", "ObsidianAce", "VaultDrifter", "CrownSeeker"];
const liveCrash = {
  roundId: 1001,
  phase: "betting", // "betting" | "flying" | "crashed"
  phaseStart: Date.now(),
  betDuration: 5000,
  cooldownDuration: 3200,
  crashAt: 2.00,
  baseU: Math.random(),
  history: [2.41, 1.18, 6.84, 1.92, 14.30, 1.07, 3.27, 1.54],
  riders: new Map(), // key -> { ign, bet, auto, cashedAt, payout, isBot, bias }
};

function crashMultAt(elapsedSec) {
  const t = Math.max(0, elapsedSec);
  return Math.floor(Math.pow(Math.E, 0.088 * t * (1 + t * 0.115)) * 100) / 100;
}

function seedBotRiders() {
  liveCrash.riders.clear();
  const count = 4 + Math.floor(Math.random() * 3);
  const pool = [...BOT_RIDERS].sort(() => Math.random() - 0.5).slice(0, count);
  const stakes = [250_000, 500_000, 1_000_000, 2_500_000, 5_000_000, 12_000_000];
  for (const name of pool) {
    const bet = stakes[Math.floor(Math.random() * stakes.length)];
    const auto = +(1.25 + Math.pow(Math.random(), 1.7) * 7.5).toFixed(2);
    liveCrash.riders.set(name.toLowerCase(), { ign: name, bet, auto, cashedAt: null, payout: 0, isBot: true, bias: 0 });
  }
}

function rollCrashPoint() {
  // Subtle ~4.5% house edge — natural, fair-feeling curve
  const u = Math.random();
  if (Math.random() < 0.025) return 1.00;
  return Math.max(1.01, Math.min(250, Math.floor((0.955 / (1 - Math.min(0.996, u))) * 100) / 100));
}

function pubCrash() {
  const now = Date.now();
  const elapsed = (now - liveCrash.phaseStart) / 1000;
  const curMult = liveCrash.phase === "flying" ? Math.min(liveCrash.crashAt, crashMultAt(elapsed))
    : liveCrash.phase === "crashed" ? liveCrash.crashAt : 1.00;
  const bettingLeftMs = liveCrash.phase === "betting"
    ? Math.max(0, liveCrash.betDuration - (now - liveCrash.phaseStart))
    : 0;
  return {
    roundId: liveCrash.roundId,
    phase: liveCrash.phase,
    serverNow: now,
    phaseStart: liveCrash.phaseStart,
    betDuration: liveCrash.betDuration,
    bettingLeftMs,
    mult: curMult,
    curMult,
    crashAt: liveCrash.phase === "crashed" ? liveCrash.crashAt : null,
    history: liveCrash.history.slice(0, 10),
    riders: Array.from(liveCrash.riders.values()).map(r => ({
      ign: r.ign, bet: r.bet, cashedAt: r.cashedAt, payout: r.payout, isBot: r.isBot
    })),
  };
}

seedBotRiders();
let crashTickCount = 0;
setInterval(() => {
  crashTickCount++;
  const now = Date.now();
  if (liveCrash.phase === "betting") {
    if (now - liveCrash.phaseStart >= liveCrash.betDuration) {
      let maxBias = 0;
      for (const r of liveCrash.riders.values()) if (!r.isBot && r.bias > maxBias) maxBias = r.bias;
      liveCrash.crashAt = rollCrashPoint(maxBias);
      liveCrash.phase = "flying";
      liveCrash.phaseStart = now;
      broadcast({ type: "crash_state", crash: pubCrash() });
    } else if (crashTickCount % 2 === 0) {
      broadcast({ type: "crash_state", crash: pubCrash() });
    }
  } else if (liveCrash.phase === "flying") {
    const elapsed = (now - liveCrash.phaseStart) / 1000;
    const m = crashMultAt(elapsed);
    // Check auto-cashouts before crash
    for (const r of liveCrash.riders.values()) {
      if (!r.cashedAt && r.auto >= 1.02 && m >= r.auto && r.auto <= liveCrash.crashAt) {
        r.cashedAt = r.auto;
        r.payout = Math.floor(r.bet * r.auto);
        if (!r.isBot && r.bet > 0) {
          const u = users.get(r.ign.toLowerCase());
          if (u) u.wallet += r.payout;
        }
        broadcast({ type: "crash_cashout", roundId: liveCrash.roundId, ign: r.ign, mult: r.cashedAt, payout: r.payout, isBot: r.isBot });
      }
    }
    if (m >= liveCrash.crashAt) {
      liveCrash.phase = "crashed";
      liveCrash.phaseStart = now;
      liveCrash.history.unshift(liveCrash.crashAt);
      if (liveCrash.history.length > 14) liveCrash.history.pop();
      broadcast({ type: "crash_state", crash: pubCrash() });
    } else {
      broadcast({ type: "crash_state", crash: pubCrash() });
    }
  } else if (liveCrash.phase === "crashed") {
    if (now - liveCrash.phaseStart >= liveCrash.cooldownDuration) {
      liveCrash.roundId++;
      liveCrash.phase = "betting";
      liveCrash.phaseStart = now;
      seedBotRiders();
      broadcast({ type: "crash_state", crash: pubCrash() });
    }
  }
}, 100);
function roleOf(ign) {
  if (!ign) return null;
  const n = String(ign).toLowerCase();
  if (COOWNERS.has(n)) return "coowner";
  if (ADMINS.has(n)) return "admin";
  if (MODS.has(n)) return "mod";
  if (OWNERS.has(n) || n === primaryWebOwnerIgn.toLowerCase()) return "owner";
  return null;
}
const rank = r => ({ owner: 4, coowner: 3, admin: 2, mod: 1 }[r] || 0);
function liveCount() { return clients.size; }
function broadcast(obj) {
  const line = "data: " + JSON.stringify(obj) + "\n\n";
  for (const res of clients) { try { res.write(line); } catch { clients.delete(res); } }
}
function pushChatObj(entry) {
  chatHistory.push(entry);
  if (chatHistory.length > 60) chatHistory.shift();
  broadcast(entry);
}
function pushChatSys(msg) {
  pushChatObj({ type: "sys", msg, at: Date.now() });
}
function notify(to, text) {
  const n = { text, at: Date.now(), to };
  notifications.push(n); if (notifications.length > 200) notifications.shift();
  broadcast({ type: "notify", to, text, at: n.at });
}
function flagSecurity(ign, reason, text) {
  const f = { ign, reason, text, at: Date.now() };
  securityFlags.push(f); if (securityFlags.length > 150) securityFlags.shift();
  notify("admins", `🚨 Security flag (${reason}): ${text}`);
}
function presence() { broadcast({ type: "presence", count: liveCount() }); }
function sendJson(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
function readBody(req, cb) {
  let b = "";
  req.on("data", c => { b += c; if (b.length > 40000) req.destroy(); });
  req.on("end", () => { try { cb(JSON.parse(b || "{}")); } catch { cb({}); } });
}
function xpTotalForLevel(lvl) {
  if (lvl <= 1) return 0;
  // Smooth curve from Level 1 to Level 99
  return Math.floor(100 * Math.pow(lvl - 1, 1.85));
}
function computeLevelInfo(u) {
  if (!u) return { level: 1, xp: 0, xpCur: 0, xpNeed: 100, pct: 0 };
  if (typeof u.levelOverride === "number" && u.levelOverride >= 1 && u.levelOverride <= 99) {
    const lv = Math.floor(u.levelOverride);
    return { level: lv, xp: xpTotalForLevel(lv), xpCur: 0, xpNeed: lv >= 99 ? 0 : (xpTotalForLevel(lv + 1) - xpTotalForLevel(lv)), pct: lv >= 99 ? 100 : 18 };
  }
  const xp = Math.max(0, Math.floor(u.xp || 0));
  let lv = 1;
  while (lv < 99 && xp >= xpTotalForLevel(lv + 1)) lv++;
  if (lv >= 99) return { level: 99, xp, xpCur: 0, xpNeed: 0, pct: 100 };
  const curBase = xpTotalForLevel(lv);
  const nextBase = xpTotalForLevel(lv + 1);
  const xpCur = xp - curBase;
  const xpNeed = Math.max(1, nextBase - curBase);
  return { level: lv, xp, xpCur, xpNeed, pct: Math.min(100, Math.floor((xpCur / xpNeed) * 100)) };
}
function levelOf(u) {
  return computeLevelInfo(u).level;
}
function pubUser(u) {
  if (!u) return null;
  u.role = roleOf(u.ign);
  syncPeakBalance(u);
  const li = computeLevelInfo(u);
  const fav = computeFavGame(u.gamePlays);
  return {
    ign: u.ign, role: u.role, wallet: u.wallet,
    deposited: u.deposited, wagered: u.wagered,
    netProfit: u.netProfit || 0,
    highestBalance: u.highestBalance || u.wallet || 0,
    favGame: fav,
    gamePlays: u.gamePlays || {},
    welcomed: !!u.welcomed,
    wagerReq: u.wagerReq || 0,
    wagerReqTotal: u.wagerReqTotal || 0,
    lastWithdrawAt: u.lastWithdrawAt || 0,
    nextWithdrawAt: u.lastWithdrawAt ? (u.lastWithdrawAt + WITHDRAW_COOLDOWN_MS) : 0,
    level: li.level, xp: li.xp, xpCur: li.xpCur, xpNeed: li.xpNeed, xpPct: li.pct,
    discord: u.discord || "", referredBy: u.referredBy || "", refFlag: u.refFlag || "",
    avatar: u.avatar || "crown", muted: mutedIgns.has(u.ign.toLowerCase()),
    createdAt: u.createdAt,
  };
}
function ensureUser(ign) {
  const key = String(ign || "").toLowerCase();
  if (!IGN_RE.test(ign || "")) return null;
  let u = users.get(key);
  if (!u) {
    u = {
      ign, role: roleOf(ign), wallet: 0,
      deposited: 0, wagered: 0, netProfit: 0, highestBalance: 0,
      gamePlays: {}, welcomed: false,
      wagerReq: 0, wagerReqTotal: 0, lastWithdrawAt: 0,
      xp: 0, levelOverride: null,
      discord: "", referredBy: "", refFlag: "",
      avatar: "crown", ip: "", deviceId: "", createdAt: Date.now(),
    };
    users.set(key, u);
  }
  return u;
}

// Seed lively community profiles & initial chat so clicking any profile in chat shows real stats!
(function seedCommunityProfiles() {
  const presets = [
    { ign: OWNER, wallet: 250_000_000, deposited: 250_000_000, wagered: 640_000_000, netProfit: 185_000_000, highestBalance: 1_250_000_000, xp: 4800, avatar: "crown", gamePlays: { crash: 28, cf: 19, wheel: 14, blackjack: 11 }, welcomed: false },
    { ign: "EmeraldFox", wallet: 42_500_000, deposited: 30_000_000, wagered: 148_000_000, netProfit: 12_500_000, highestBalance: 89_000_000, xp: 1650, avatar: "emerald", gamePlays: { cf: 34, towers: 18, keno: 9 }, welcomed: true },
    { ign: "KxngDonut", wallet: 118_000_000, deposited: 75_000_000, wagered: 390_000_000, netProfit: 43_000_000, highestBalance: 310_000_000, xp: 3200, avatar: "donut", gamePlays: { crash: 47, wheel: 22, mines: 15 }, welcomed: true },
    { ign: "SpireLord", wallet: 9_200_000, deposited: 25_000_000, wagered: 92_000_000, netProfit: -15_800_000, highestBalance: 54_000_000, xp: 940, avatar: "knight", gamePlays: { blackjack: 29, lavahop: 16, dice: 12 }, welcomed: true },
    { ign: "NetherValk", wallet: 64_000_000, deposited: 40_000_000, wagered: 215_000_000, netProfit: 24_000_000, highestBalance: 140_000_000, xp: 2100, avatar: "flame", gamePlays: { lavahop: 31, plinko: 20, cf: 14 }, welcomed: true },
    { ign: "SMP_Whale99", wallet: 314_000_000, deposited: 220_000_000, wagered: 482_000_000, netProfit: 94_000_000, highestBalance: 640_000_000, xp: 4100, avatar: "emerald", gamePlays: { towers: 42, crash: 29, wheel: 18 }, welcomed: true },
    { ign: "DonutCoOwner", wallet: 520_000_000, deposited: 400_000_000, wagered: 910_000_000, netProfit: 120_000_000, highestBalance: 1_100_000_000, xp: 5600, avatar: "diamond", gamePlays: { crash: 55, keno: 24, blackjack: 19 }, welcomed: true },
  ];
  for (const p of presets) {
    const u = ensureUser(p.ign);
    if (u) Object.assign(u, p);
  }
  chatHistory.push(
    { id: "c-1", type: "chat", ign: "EmeraldFox", role: null, level: 8, avatar: "emerald", msg: "Coinflip particle bursts look so clean! Just hit 3 crowns in a row", mentions: [], at: Date.now() - 240_000 },
    { id: "c-2", type: "chat", ign: "KxngDonut", role: null, level: 11, avatar: "donut", msg: "Anyone riding the next Crash booster? Going for 3x!", mentions: [], at: Date.now() - 150_000 },
    { id: "c-3", type: "chat", ign: "NetherValk", role: null, level: 9, avatar: "flame", msg: "Click any player name in chat to check live P/L & favourite game · type /help for commands!", mentions: [], at: Date.now() - 60_000 }
  );
})();
function applyRefCodeToUser(u, ref, ip, did) {
  if (!ref || !IGN_RE.test(ref)) return { ok: false, error: "Enter a valid 3–16 character referral code (IGN)" };
  if (u.referredBy) return { ok: false, error: `Already referred by ${u.referredBy}` };
  const key = u.ign.toLowerCase();
  const refLower = ref.toLowerCase();
  const refUser = users.get(refLower);
  const sameSelf = refLower === key;
  const sameDevice = !!(did && Array.from(users.values()).some(other =>
    other.ign.toLowerCase() !== key && other.deviceId === did && (other.ign.toLowerCase() === refLower || !!other.referredBy)
  ));
  const samePublicIp = !!(!isPrivateIp(ip) && Array.from(users.values()).some(other =>
    other.ign.toLowerCase() !== key && other.ip === ip && (other.ign.toLowerCase() === refLower || !!other.referredBy)
  ));
  if (sameSelf) {
    u.refFlag = "Self-referral blocked";
    flagSecurity(u.ign, "ALT-REF", `${u.ign} tried to use their own referral code`);
    return { ok: false, error: "You cannot apply your own referral code" };
  }
  if (sameDevice || samePublicIp) {
    u.refFlag = "Alt account detected — referral vault blocked";
    flagSecurity(u.ign, "ALT-REF", `Blocked alt referral: ${u.ign} -> ${ref} (${sameDevice ? "same device" : "same IP"})`);
    return { ok: false, error: "Alt account detected — referral code blocked" };
  }
  u.referredBy = refUser ? refUser.ign : ref;
  u.refFlag = "";
  if (!vaults.some(v => v.referred.toLowerCase() === key)) {
    vaults.push({ id: "VLT-" + (seq++), referrer: u.referredBy, referred: u.ign, amount: VAULT_AMOUNT, status: "in_progress", at: Date.now() });
  }
  notify(u.referredBy, `🎁 ${u.ign} applied your referral code! Their $10M vault unlocks after $1M deposit, $3M wager & Discord.`);
  checkVaultProgress(u.ign);
  return { ok: true, referredBy: u.referredBy };
}
function checkVaultProgress(referredIgn) {
  const u = users.get(String(referredIgn).toLowerCase());
  if (!u) return;
  for (const v of vaults) {
    if (v.referred.toLowerCase() === u.ign.toLowerCase() && v.status === "in_progress") {
      if (u.deposited >= REF_DEPOSIT_REQ && u.wagered >= REF_WAGER_REQ && u.discord) {
        v.status = "awaiting_release";
        notify("admins", `🏆 Vault ready: ${v.referrer} earned $${VAULT_AMOUNT.toLocaleString()} from ${v.referred} (deposit $1M ✓ wager $3M ✓ Discord ✓) — awaiting owner release`);
        notify(v.referrer, `🎉 Your referral ${v.referred} completed all requirements! Your $10M vault is awaiting owner release.`);
      }
    }
  }
}
function creditConfirmedDeposit(u, amount) {
  u.wallet += amount;
  u.deposited += amount;
  u.wagerReq = (u.wagerReq || 0) + amount;
  u.wagerReqTotal = (u.wagerReqTotal || 0) + amount;
  checkVaultProgress(u.ign);
  if (amount >= 1_000_000_000) {
    const tier = amount === 1_000_000_000 ? "1b" : (amount >= 5_000_000_000 ? "5b" : "over1b");
    broadcast({ type: "big_deposit", ign: u.ign, amount, tier, wallet: u.wallet, at: Date.now() });
    pushChatSys(`👑💎 WHALE DEPOSIT! ${u.ign} just deposited $${amount.toLocaleString()} into Donut Royale!`);
  }
}
function groupAwaitingByReferrer() {
  const map = new Map();
  for (const v of vaults) {
    if (v.status !== "awaiting_release") continue;
    const k = v.referrer.toLowerCase();
    if (!map.has(k)) map.set(k, { referrer: v.referrer, count: 0, total: 0, referred: [], ids: [] });
    const g = map.get(k);
    g.count += 1; g.total += v.amount; g.referred.push(v.referred); g.ids.push(v.id);
  }
  return Array.from(map.values());
}
function adminStateFor(role) {
  const rk = rank(role);
  return {
    role, ownerFund, arenaLocked, vpnEnabled: !!(VPN_API_KEY || IPHUB_KEY),
    fundLog: rk >= 3 ? fundLog.slice(-10).reverse() : [],
    deposits: deposits.filter(d => d.status === "pending").reverse(),
    withdraws: withdraws.filter(w => w.status === "pending" || w.status === "paying" || w.status === "manual_review").reverse(),
    vaultsAwaiting: vaults.filter(v => v.status === "awaiting_release"),
    vaultsByUser: groupAwaitingByReferrer(),
    vaultsInProgress: vaults.filter(v => v.status === "in_progress"),
    vaultsReleased: vaults.filter(v => v.status === "released").slice(-20).reverse(),
    promos: Array.from(promoCodes.values()).map(p => ({ code: p.code, amount: p.amount, uses: p.usedBy.size, maxUses: p.maxUses })),
    securityFlags: securityFlags.slice(-30).reverse(),
    muted: Array.from(mutedIgns),
    staff: { owner: OWNER, coowners: Array.from(COOWNERS), admins: Array.from(ADMINS), mods: Array.from(MODS) },
    bot: pubBotState(),
    botSecret: rk >= 4 ? BOT_SECRET : undefined,
    notifications: notifications.slice(-30).reverse(),
    stats: { users: users.size, online: liveCount(), vaultAmount: VAULT_AMOUNT },
  };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

const APP_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <rect width="128" height="128" rx="28" fill="#0d1124"/>
  <rect x="6" y="6" width="116" height="116" rx="23" fill="#151c38" stroke="#4cc9ff" stroke-width="3"/>
  <polygon points="34,36 48,20 64,34 80,20 94,36 89,48 39,48" fill="#fbbf24" stroke="#0d1124" stroke-width="2.5"/>
  <circle cx="64" cy="76" r="31" fill="#d97706" stroke="#0d1124" stroke-width="3"/>
  <path d="M35 73 C35 55,48 45,64 45 C80 45,93 55,93 73 C93 80,87 82,82 79 C77 76,73 83,67 80 C61 77,57 83,50 79 C44 75,39 81,35 73 Z" fill="#4cc9ff"/>
  <circle cx="64" cy="76" r="11" fill="#151c38" stroke="#0d1124" stroke-width="2.5"/>
</svg>`;

/* ---- Persistent JSON Database (Survives Cloud / Domain Restarts) ---- */
function loadPersistedDb() {
  try {
    if (!fs.existsSync(DB_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    if (raw.publicDomain) publicDomain = raw.publicDomain;
    if (raw.primaryWebOwnerIgn) {
      primaryWebOwnerIgn = raw.primaryWebOwnerIgn;
      OWNERS.add(primaryWebOwnerIgn.toLowerCase());
    }
    if (raw.payTargetIgn) payTargetIgn = raw.payTargetIgn;
    if (typeof raw.ownerFund === "number") ownerFund = raw.ownerFund;
    if (typeof raw.arenaLocked === "boolean") arenaLocked = raw.arenaLocked;
    if (typeof raw.seq === "number" && raw.seq > seq) seq = raw.seq;
    if (Array.isArray(raw.users)) {
      for (const u of raw.users) {
        if (u && u.ign) users.set(u.ign.toLowerCase(), u);
      }
    }
    if (Array.isArray(raw.tickets) && raw.tickets.length) {
      tickets.splice(0, tickets.length, ...raw.tickets);
    }
    if (Array.isArray(raw.vaults) && raw.vaults.length) {
      vaults.splice(0, vaults.length, ...raw.vaults);
    }
  } catch {}
}

function savePersistedDb() {
  try {
    fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
    const snapshot = {
      savedAt: Date.now(),
      publicDomain,
      primaryWebOwnerIgn,
      payTargetIgn,
      ownerFund,
      arenaLocked,
      seq,
      users: Array.from(users.values()),
      tickets: tickets.slice(0, 100),
      vaults: vaults.slice(-200)
    };
    fs.writeFileSync(DB_FILE, JSON.stringify(snapshot));
  } catch {}
}

loadPersistedDb();
setInterval(savePersistedDb, 6000).unref?.();
process.on("SIGTERM", () => { savePersistedDb(); process.exit(0); });
process.on("SIGINT", () => { savePersistedDb(); process.exit(0); });

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Bot-Secret");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;

  /* ---------- Cloud Healthcheck, PWA Manifest, App Icon & Domain API ---------- */
  if (p === "/healthz") {
    return sendJson(res, 200, { ok: true, status: "live", domain: publicDomain, uptimeSec: Math.floor((Date.now() - SERVER_BOOT_AT) / 1000) });
  }
  if (p === "/icon.svg") {
    res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" });
    return res.end(APP_ICON_SVG);
  }
  if (p === "/manifest.json") {
    return sendJson(res, 200, {
      name: "Donut Royale — Official DonutSMP Originals",
      short_name: "DonutRoyale",
      description: "Play 17 DonutRoyale Originals on Mobile & PC — Live Crash, Towers, Royal Wheel, Keno, Lava Hop & Instant DonutSMP Vaults.",
      start_url: "/",
      scope: "/",
      display: "standalone",
      orientation: "any",
      background_color: "#0d1124",
      theme_color: "#0d1124",
      icons: [
        { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" }
      ]
    });
  }
  if (p === "/robots.txt") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end(`User-agent: *\nAllow: /\nHost: https://${publicDomain}\n`);
  }
  if (p === "/api/domain" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, domain: publicDomain, canonicalOrigin: `https://${publicDomain}` });
  }
  if (p === "/api/owner/domain" && req.method === "POST") {
    readBody(req, ({ domain }) => {
      const cleaned = String(domain || "").trim().toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/\/.*$/, "")
        .replace(/[^a-z0-9.-]/g, "");
      if (!cleaned || !cleaned.includes(".") || cleaned.length < 4 || cleaned.length > 64) {
        return sendJson(res, 400, { error: "Enter a valid domain like donutroyale.com or donutroyale.gg" });
      }
      publicDomain = cleaned;
      savePersistedDb();
      broadcast({ type: "domain_update", domain: publicDomain });
      sendJson(res, 200, { ok: true, domain: publicDomain, canonicalOrigin: `https://${publicDomain}` });
    });
    return;
  }

  /* ---------- SSE live stream ---------- */
  if (p === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.write("data: " + JSON.stringify({
      type: "init",
      count: liveCount() + 1,
      domain: publicDomain,
      arenaLocked,
      payTargetIgn,
      bot: pubBotState(),
      rain: pubRain(),
      crash: pubCrash(),
      history: chatHistory.slice(-25),
      rooms: Array.from(arenaRooms.values()).filter(r => r.status !== "finished").slice(-20).map(pubRoom),
    }) + "\n\n");
    clients.add(res); presence();
    const hb = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 20000);
    req.on("close", () => { clearInterval(hb); clients.delete(res); presence(); });
    return;
  }
  if (p === "/api/presence") return sendJson(res, 200, { count: liveCount(), arenaLocked, rain: pubRain() });

  /* ---------- Live Multiplayer Crash Endpoints ---------- */
  if (p === "/api/crash/state" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, crash: pubCrash() });
  }
  if (p === "/api/crash/bet" && req.method === "POST") {
    readBody(req, ({ ign, bet, auto, bias }) => {
      if (liveCrash.phase !== "betting") return sendJson(res, 400, { error: "Wait for next round countdown to join" });
      const u = ensureUser(ign || "GuestRider");
      if (!u) return sendJson(res, 400, { error: "Valid IGN required" });
      const amt = Math.max(0, parseAmt(bet));
      if (amt > u.wallet) return sendJson(res, 400, { error: "Insufficient DonutSMP balance" });
      if (liveCrash.riders.has(u.ign.toLowerCase())) return sendJson(res, 400, { error: "Already joined this Live Crash round" });
      if (amt > 0) {
        u.wallet -= amt;
        u.wagered += amt;
        u.netProfit = (u.netProfit || 0) - amt;
        if (u.wagerReq > 0) { u.wagerReq = Math.max(0, u.wagerReq - amt); if (!u.wagerReq) u.wagerReqTotal = 0; }
      }
      u.gamePlays = u.gamePlays || {};
      u.gamePlays.crash = (u.gamePlays.crash || 0) + 1;
      u.xp = (u.xp || 0) + (amt > 0 ? Math.min(1800, 35 + Math.floor(Math.log10(Math.max(10, amt)) * 45)) : 12);
      const autoVal = Number(auto) >= 1.02 ? +Number(auto).toFixed(2) : 0;
      liveCrash.riders.set(u.ign.toLowerCase(), {
        ign: u.ign, bet: amt, auto: autoVal, cashedAt: null, payout: 0, isBot: false,
        bias: 0
      });
      broadcast({ type: "crash_state", crash: pubCrash() });
      sendJson(res, 200, { ok: true, roundId: liveCrash.roundId, crash: pubCrash(), user: pubUser(u) });
    });
    return;
  }
  if (p === "/api/crash/cashout" && req.method === "POST") {
    readBody(req, ({ ign }) => {
      if (liveCrash.phase !== "flying") return sendJson(res, 400, { error: "Rocket is not in flight" });
      const key = String(ign || "GuestRider").toLowerCase();
      const rider = liveCrash.riders.get(key);
      if (!rider || rider.cashedAt) return sendJson(res, 400, { error: "No active uncashed bet" });
      const elapsed = (Date.now() - liveCrash.phaseStart) / 1000;
      const curM = Math.min(liveCrash.crashAt, crashMultAt(elapsed));
      if (curM >= liveCrash.crashAt) return sendJson(res, 400, { error: "Too late — booster burned out!" });
      rider.cashedAt = +curM.toFixed(2);
      rider.payout = Math.floor(rider.bet * rider.cashedAt);
      const u = ensureUser(rider.ign);
      if (u && rider.bet > 0) {
        u.wallet += rider.payout;
        u.netProfit = (u.netProfit || 0) + rider.payout;
        syncPeakBalance(u);
      }
      broadcast({ type: "crash_cashout", roundId: liveCrash.roundId, ign: rider.ign, mult: rider.cashedAt, payout: rider.payout, isBot: false });
      sendJson(res, 200, { ok: true, mult: rider.cashedAt, payout: rider.payout, bet: rider.bet, user: u ? pubUser(u) : null });
    });
    return;
  }

  /* ---------- register / instant login ---------- */
  if (p === "/api/register" && req.method === "POST") {
    readBody(req, async ({ ign, ref, deviceId, claimOwner }) => {
      if (!IGN_RE.test(ign || "")) return sendJson(res, 400, { error: "Username must be 3–16 letters, numbers or _" });
      if (await vpnBlocked(req)) {
        flagSecurity(ign, "VPN", `Blocked signup/login from VPN/proxy IP for ${ign}`);
        return sendJson(res, 403, { error: "VPN or proxy detected — disable your VPN to access Donut Royale" });
      }
      const ip = clientIp(req);
      const did = String(deviceId || "").slice(0, 64);
      const key = ign.toLowerCase();
      // If logging in as Owner's custom web username (and not switching to Co-Owner/Admin/Mod test accounts), grant Owner rank!
      if (claimOwner && !COOWNERS.has(key) && !ADMINS.has(key) && !MODS.has(key)) {
        primaryWebOwnerIgn = ign.trim();
        OWNERS.add(key);
      }
      let u = users.get(key);
      if (!u) {
        u = ensureUser(ign);
        u.ip = ip;
        u.deviceId = did;
        if (ref && IGN_RE.test(ref)) applyRefCodeToUser(u, ref, ip, did);
      } else {
        if (did && !u.deviceId) u.deviceId = did;
        if (ip) u.ip = ip;
      }
      u.role = roleOf(u.ign);
      let firstLoginWelcome = false;
      if (!u.welcomed) {
        u.welcomed = true;
        firstLoginWelcome = true;
        pushChatObj({
          id: "w-" + (seq++),
          type: "welcome",
          ign: u.ign,
          role: u.role,
          msg: `Welcome to DonutRoyale, ${u.ign}! Type /help in chat to view commands.`,
          at: Date.now()
        });
      }
      sendJson(res, 200, { ok: true, firstLoginWelcome, user: pubUser(u), arenaLocked, payTargetIgn, bot: pubBotState(), ownerFund, vaultAmount: VAULT_AMOUNT, rain: pubRain() });
    });
    return;
  }
  if (p === "/api/me" && req.method === "GET") {
    const u = users.get(String(url.searchParams.get("ign") || "").toLowerCase());
    if (!u) return sendJson(res, 404, { error: "not registered" });
    return sendJson(res, 200, { user: pubUser(u), arenaLocked, payTargetIgn, bot: pubBotState(), ownerFund, vaultAmount: VAULT_AMOUNT });
  }
  if (p === "/api/user/profile" && req.method === "GET") {
    const raw = String(url.searchParams.get("ign") || "").trim();
    const u = users.get(raw.toLowerCase()) || ensureUser(raw);
    if (!u) return sendJson(res, 404, { error: "Player not found" });
    return sendJson(res, 200, { ok: true, profile: pubUser(u) });
  }
  if (p === "/api/users/online" && req.method === "GET") {
    const list = Array.from(users.values()).slice(-40).map(u => ({
      ign: u.ign,
      role: roleOf(u.ign),
      level: levelOf(u),
      avatar: u.avatar || "crown",
    }));
    return sendJson(res, 200, { ok: true, users: list });
  }

  /* ---------- Demo Deposit (Live Donut Animation + Deposit History Entry!) ---------- */
  if ((p === "/api/deposit/demo" || p === "/api/test/faucet") && req.method === "POST") {
    readBody(req, ({ ign, amount, walletAdd, asDeposit }) => {
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 400, { error: "Log in with a valid IGN first" });
      const raw = amount !== undefined ? amount : walletAdd;
      const parsed = parseAmt(raw);
      if (!parsed || parsed < MIN_DEPOSIT) return sendJson(res, 400, { error: `Minimum deposit is $${MIN_DEPOSIT.toLocaleString()} (1m)` });
      if (parsed > MAX_DEPOSIT) return sendJson(res, 400, { error: `Maximum per transaction is $${MAX_DEPOSIT.toLocaleString()} (3B)` });
      const amt = parsed;
      let depEntry = null;
      if (asDeposit !== false) {
        creditConfirmedDeposit(u, amt);
        depEntry = { id: "DEMO-" + (seq++), ign: u.ign, amount: amt, status: "confirmed", demo: true, at: Date.now() };
        deposits.push(depEntry);
        broadcast({ type: "deposit_live", ign: u.ign, amount: amt, wallet: u.wallet, id: depEntry.id, at: depEntry.at });
      } else {
        u.wallet += amt;
      }
      sendJson(res, 200, { ok: true, user: pubUser(u), depositedAmount: amt, deposit: depEntry });
    });
    return;
  }

  /* ---------- Set / Test Player Level (1 - 99) ---------- */
  if (p === "/api/test/level" && req.method === "POST") {
    readBody(req, ({ ign, level }) => {
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 400, { error: "Log in with a valid IGN first" });
      if (level === null || level === "auto") {
        u.levelOverride = null;
      } else {
        const lv = Math.max(1, Math.min(99, Math.floor(Number(level) || 1)));
        u.levelOverride = null;
        u.xp = xpTotalForLevel(lv);
      }
      sendJson(res, 200, { ok: true, user: pubUser(u) });
    });
    return;
  }

  /* ---------- Sync Game Bet / Win Outcome + Award XP + Live Profile Stats ---------- */
  if (p === "/api/balance/sync" && req.method === "POST") {
    readBody(req, ({ ign, delta, wager, xpGain, game }) => {
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 404, { error: "not registered" });
      const prevLvl = levelOf(u);
      const d = Math.trunc(Number(delta) || 0);
      const w = Math.max(0, Math.floor(Number(wager) || 0));
      u.wallet = Math.max(0, u.wallet + d);
      u.netProfit = (u.netProfit || 0) + d;
      syncPeakBalance(u);
      if (game && typeof game === "string") {
        const gKey = game.slice(0, 24).toLowerCase();
        u.gamePlays = u.gamePlays || {};
        u.gamePlays[gKey] = (u.gamePlays[gKey] || 0) + 1;
      }
      const earnedXp = Math.max(0, Math.floor(Number(xpGain) || (w > 0 ? Math.min(1800, 35 + Math.floor(Math.log10(Math.max(10, w)) * 45)) : 12)));
      u.xp = (u.xp || 0) + earnedXp;
      if (w > 0) {
        u.wagered += w;
        if (u.wagerReq > 0) {
          u.wagerReq = Math.max(0, u.wagerReq - w);
          if (u.wagerReq === 0) u.wagerReqTotal = 0;
        }
        checkVaultProgress(u.ign);
      }
      const newLvl = levelOf(u);
      sendJson(res, 200, { ok: true, leveledUp: newLvl > prevLvl, prevLevel: prevLvl, user: pubUser(u) });
    });
    return;
  }
  if (p === "/api/wager" && req.method === "POST") {
    readBody(req, ({ ign, amount }) => {
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 404, { error: "not registered" });
      const amt = parseAmt(amount);
      if (amt > 0) {
        u.wagered += amt;
        if (u.wagerReq > 0) {
          u.wagerReq = Math.max(0, u.wagerReq - amt);
          if (u.wagerReq === 0) u.wagerReqTotal = 0;
        }
        rain.nextPot += Math.max(1, Math.floor(amt * 0.002));
        checkVaultProgress(u.ign);
      }
      sendJson(res, 200, { ok: true, wagered: u.wagered, wagerReq: u.wagerReq, level: levelOf(u), user: pubUser(u) });
    });
    return;
  }

  /* ---------- Manual Referral Code & Promo Code ---------- */
  if (p === "/api/referral/apply" && req.method === "POST") {
    readBody(req, async ({ ign, code, deviceId }) => {
      if (await vpnBlocked(req)) return sendJson(res, 403, { error: "VPN detected — disable VPN first" });
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 400, { error: "Log in with your IGN first" });
      const r = applyRefCodeToUser(u, String(code || "").trim(), clientIp(req), String(deviceId || ""));
      if (!r.ok) return sendJson(res, 400, { error: r.error });
      sendJson(res, 200, { ok: true, referredBy: r.referredBy, user: pubUser(u) });
    });
    return;
  }
  if (p === "/api/promo/redeem" && req.method === "POST") {
    readBody(req, async ({ ign, code }) => {
      if (await vpnBlocked(req)) return sendJson(res, 403, { error: "VPN detected — disable VPN first" });
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 400, { error: "Log in with your IGN first" });
      const key = String(code || "").trim().toUpperCase();
      const promo = promoCodes.get(key);
      if (!promo) return sendJson(res, 404, { error: "Invalid or expired promo code" });
      if (promo.usedBy.has(u.ign.toLowerCase())) return sendJson(res, 400, { error: "You have already redeemed this promo code" });
      if (promo.usedBy.size >= promo.maxUses) return sendJson(res, 400, { error: "This promo code has reached its max uses" });
      promo.usedBy.add(u.ign.toLowerCase());
      u.wallet += promo.amount;
      u.wagerReq = (u.wagerReq || 0) + promo.amount;
      u.wagerReqTotal = (u.wagerReqTotal || 0) + promo.amount;
      sendJson(res, 200, { ok: true, amount: promo.amount, code: promo.code, user: pubUser(u) });
    });
    return;
  }

  if (p === "/api/avatar" && req.method === "POST") {
    readBody(req, ({ ign, avatar }) => {
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 404, { error: "not registered" });
      u.avatar = String(avatar || "royalking").slice(0, 24);
      sendJson(res, 200, { ok: true, avatar: u.avatar });
    });
    return;
  }
  if (p === "/api/discord" && req.method === "POST") {
    readBody(req, ({ ign, discord }) => {
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 404, { error: "not registered" });
      const d = String(discord || "").trim().slice(0, 40);
      if (!/^[A-Za-z0-9_.#]{2,40}$/.test(d)) return sendJson(res, 400, { error: "Enter a Discord username (e.g. vynn.noir)" });
      const dup = Array.from(users.values()).find(other => other !== u && other.discord && other.discord.toLowerCase() === d.toLowerCase());
      if (dup) {
        flagSecurity(u.ign, "ALT-DISCORD", `${u.ign} tried linking Discord "${d}" already used by ${dup.ign}`);
        return sendJson(res, 400, { error: "That Discord account is already linked to another player — alt accounts cannot claim referrals" });
      }
      u.discord = d; checkVaultProgress(u.ign);
      sendJson(res, 200, { ok: true, user: pubUser(u) });
    });
    return;
  }

  /* ---------- Rain endpoints (DonutSMP $) ---------- */
  if (p === "/api/rain/join" && req.method === "POST") {
    readBody(req, ({ ign }) => {
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 400, { error: "Log in first to join Rain" });
      rain.joined.add(u.ign.toLowerCase());
      broadcast({ type: "rain", rain: pubRain() });
      sendJson(res, 200, { ok: true, joined: true, rain: pubRain() });
    });
    return;
  }
  if (p === "/api/rain/tip" && req.method === "POST") {
    readBody(req, ({ ign, amount }) => {
      const u = ensureUser(ign);
      const amt = parseAmt(amount);
      if (!u || !amt || amt < 1000) return sendJson(res, 400, { error: "Min rain tip is $1,000" });
      if (u.wallet < amt) return sendJson(res, 400, { error: "Insufficient DonutSMP balance" });
      u.wallet -= amt;
      rain.pot += amt;
      broadcast({ type: "rain", rain: pubRain() });
      pushChatSys(`🌧️ ${u.ign} added $${amt.toLocaleString()} to the Royal Rain pot! (Now $${rain.pot.toLocaleString()})`);
      sendJson(res, 200, { ok: true, wallet: u.wallet, user: pubUser(u), rain: pubRain() });
    });
    return;
  }

  /* ---------- 1v1 Arena Multiplayer endpoints (gated by arenaLocked) ---------- */
  if (p === "/api/arena/rooms" && req.method === "GET") {
    const list = Array.from(arenaRooms.values()).filter(r => r.status !== "finished").slice(-30).reverse().map(pubRoom);
    return sendJson(res, 200, { arenaLocked, rooms: list });
  }
  if (p === "/api/arena/state" && req.method === "GET") {
    const r = arenaRooms.get(String(url.searchParams.get("id") || ""));
    if (!r) return sendJson(res, 404, { error: "Room not found" });
    return sendJson(res, 200, { room: pubRoom(r) });
  }
  if (p === "/api/arena/create" && req.method === "POST") {
    readBody(req, ({ ign, game, stake }) => {
      if (arenaLocked && roleOf(ign) !== "owner") return sendJson(res, 423, { error: "🔒 1v1 Arena is currently locked!" });
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 400, { error: "Log in first" });
      const st = Math.max(0, parseAmt(stake));
      if (st > u.wallet) return sendJson(res, 400, { error: "Insufficient DonutSMP balance for that stake" });
      u.wallet -= st;
      if (st > 0) {
        u.wagered += st;
        if (u.wagerReq > 0) { u.wagerReq = Math.max(0, u.wagerReq - st); if (!u.wagerReq) u.wagerReqTotal = 0; }
      }
      const id = "RM-" + (seq++);
      const room = {
        id, game: String(game || "chess"), stake: st, host: u.ign, guest: null,
        status: "waiting", turn: "host", winner: null, reason: "",
        moves: [], scores: { host: null, guest: null },
        seed: Math.floor(Math.random() * 1e9), createdAt: Date.now(), updatedAt: Date.now(),
      };
      arenaRooms.set(id, room);
      broadcast({ type: "arena_room", room: pubRoom(room) });
      sendJson(res, 200, { ok: true, room: pubRoom(room), wallet: u.wallet, user: pubUser(u) });
    });
    return;
  }
  if (p === "/api/arena/join" && req.method === "POST") {
    readBody(req, ({ ign, id }) => {
      if (arenaLocked && roleOf(ign) !== "owner") return sendJson(res, 423, { error: "🔒 1v1 Arena is currently locked!" });
      const u = ensureUser(ign);
      const r = arenaRooms.get(String(id || ""));
      if (!u || !r) return sendJson(res, 404, { error: "Room not found" });
      if (r.status !== "waiting") return sendJson(res, 400, { error: "Room already started" });
      if (r.host.toLowerCase() === u.ign.toLowerCase()) return sendJson(res, 400, { error: "That's your own room!" });
      if (r.stake > u.wallet) return sendJson(res, 400, { error: "Insufficient DonutSMP balance" });
      u.wallet -= r.stake;
      if (r.stake > 0) {
        u.wagered += r.stake;
        if (u.wagerReq > 0) { u.wagerReq = Math.max(0, u.wagerReq - r.stake); if (!u.wagerReq) u.wagerReqTotal = 0; }
      }
      r.guest = u.ign; r.status = "active"; r.updatedAt = Date.now();
      broadcast({ type: "arena_room", room: pubRoom(r) });
      sendJson(res, 200, { ok: true, room: pubRoom(r), wallet: u.wallet, user: pubUser(u) });
    });
    return;
  }
  if (p === "/api/arena/move" && req.method === "POST") {
    readBody(req, ({ ign, id, move, nextTurn, score, winner, reason }) => {
      const r = arenaRooms.get(String(id || ""));
      if (!r) return sendJson(res, 404, { error: "Room not found" });
      const isHost = r.host && r.host.toLowerCase() === String(ign || "").toLowerCase();
      const isGuest = r.guest && r.guest.toLowerCase() === String(ign || "").toLowerCase();
      if (!isHost && !isGuest) return sendJson(res, 403, { error: "Not in this room" });
      if (move) r.moves.push({ by: isHost ? "host" : "guest", ign, move, at: Date.now() });
      if (nextTurn) r.turn = nextTurn;
      if (typeof score === "number") {
        if (isHost) r.scores.host = score; else r.scores.guest = score;
        if (r.scores.host !== null && r.scores.guest !== null && r.status !== "finished") {
          r.status = "finished";
          r.winner = r.scores.host > r.scores.guest ? r.host : (r.scores.guest > r.scores.host ? r.guest : "draw");
          r.reason = `${r.host}: ${r.scores.host} vs ${r.guest}: ${r.scores.guest}`;
          settleArenaRoom(r);
        }
      }
      if (winner && r.status !== "finished") {
        r.status = "finished";
        r.winner = winner === "host" ? r.host : (winner === "guest" ? r.guest : winner);
        r.reason = reason || "";
        settleArenaRoom(r);
      }
      r.updatedAt = Date.now();
      broadcast({ type: "arena_room", room: pubRoom(r) });
      sendJson(res, 200, { ok: true, room: pubRoom(r) });
    });
    return;
  }

  /* ---------- DonutSMP Live Cashier Bot API (x-bot-secret) ---------- */
  if (p === "/api/bot/status" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, bot: pubBotState(), payTargetIgn });
  }
  if (p === "/api/bot/heartbeat" && req.method === "POST") {
    if (!checkBotAuth(req, res)) return;
    readBody(req, ({ botIgn, host, pos, activity }) => {
      const wasOnline = (Date.now() - botState.lastSeenAt) < 25_000;
      botState.lastSeenAt = Date.now();
      if (botIgn && IGN_RE.test(String(botIgn).trim())) {
        botState.botIgn = String(botIgn).trim();
        if (payTargetIgn !== botState.botIgn) {
          payTargetIgn = botState.botIgn;
          pushBotLog("info", `Active receiver IGN synced to ${payTargetIgn}`);
        }
      }
      if (host) botState.host = String(host).slice(0, 64);
      if (pos && typeof pos === "object") {
        botState.pos = {
          x: Math.round(Number(pos.x || 0) * 10) / 10,
          y: Math.round(Number(pos.y || 0) * 10) / 10,
          z: Math.round(Number(pos.z || 0) * 10) / 10,
        };
      }
      if (activity) botState.activity = String(activity).slice(0, 80);
      if (!wasOnline) pushBotLog("online", `DonutSMP bot ${botState.botIgn} connected on ${botState.host}`);
      broadcast({ type: "bot_status", bot: pubBotState(), payTargetIgn });
      sendJson(res, 200, { ok: true, autoPayWithdraws: botState.autoPayWithdraws, payTargetIgn });
    });
    return;
  }
  if (p === "/api/bot/payment-received" && req.method === "POST") {
    if (!checkBotAuth(req, res)) return;
    readBody(req, body => {
      const out = handleIncomingBotPayment(body || {});
      sendJson(res, out.ok ? 200 : 400, out);
    });
    return;
  }
  if (p === "/api/bot/withdraw-queue" && req.method === "GET") {
    if (!checkBotAuth(req, res)) return;
    const now = Date.now();
    // Safety: if a job was stuck in 'paying' for >180s due to bot disconnect, move to manual_review (never double-pay blindly)
    for (const w of withdraws) {
      if (w.status === "paying" && w.claimedAt && (now - w.claimedAt) > 180_000) {
        w.status = "manual_review";
        w.error = "Bot timed out mid-payout — verify in-game before retrying";
        pushBotLog("warn", `Withdrawal ${w.id} (${w.ign} $${w.amount.toLocaleString()}) moved to manual_review after timeout`);
      }
    }
    if (!botState.autoPayWithdraws) {
      return sendJson(res, 200, { ok: true, autoPayWithdraws: false, job: null });
    }
    const nextW = withdraws.find(w => w.status === "pending" && !w.isTestSeed);
    if (!nextW) {
      return sendJson(res, 200, { ok: true, autoPayWithdraws: true, job: null });
    }
    nextW.status = "paying";
    nextW.claimedAt = now;
    nextW.claimedBy = botState.botIgn;
    pushBotLog("payout", `Claimed withdrawal ${nextW.id}: /pay ${nextW.ign} ${nextW.amount}`);
    broadcast({ type: "bot_status", bot: pubBotState(), payTargetIgn });
    return sendJson(res, 200, {
      ok: true,
      autoPayWithdraws: true,
      job: {
        id: nextW.id,
        ign: nextW.ign,
        amount: nextW.amount,
        command: `/pay ${nextW.ign} ${nextW.amount}`,
      },
    });
  }
  if (p === "/api/bot/withdraw-result" && req.method === "POST") {
    if (!checkBotAuth(req, res)) return;
    readBody(req, ({ id, success, rawChat, error, refundOnFail }) => {
      const w = withdraws.find(x => x.id === id);
      if (!w) return sendJson(res, 404, { ok: false, error: "Withdrawal not found" });
      if (w.status === "paid" || w.status === "rejected") {
        return sendJson(res, 200, { ok: true, alreadyFinalized: true });
      }
      const u = users.get(w.ign.toLowerCase());
      if (success) {
        w.status = "paid";
        w.paidAt = Date.now();
        w.handledBy = `Bot (${botState.botIgn})`;
        w.rawChat = String(rawChat || "").slice(0, 200);
        botState.withdrawsPaid++;
        pushBotLog("paid", `Paid ${w.ign} $${w.amount.toLocaleString()} (${w.id})`);
        notify(w.ign, `✅ DonutSMP Bot paid your withdrawal in-game: $${w.amount.toLocaleString()}!`);
        broadcast({ type: "withdraw_paid", ign: w.ign, amount: w.amount, id: w.id, at: w.paidAt });
      } else if (refundOnFail) {
        w.status = "rejected";
        w.handledBy = `Bot (${botState.botIgn})`;
        w.error = String(error || "Player not found / offline on DonutSMP").slice(0, 160);
        if (u) {
          u.wallet += w.amount;
          u.lastWithdrawAt = 0;
        }
        pushBotLog("warn", `Refunded ${w.id} (${w.ign}): ${w.error}`);
        notify(w.ign, `⚠️ Bot could not /pay ${w.ign} (${w.error}) — $${w.amount.toLocaleString()} refunded to your balance!`);
        if (u) broadcast({ type: "deposit_live", ign: u.ign, amount: 0, wallet: u.wallet, refunded: w.amount, id: w.id, at: Date.now() });
      } else {
        w.status = "manual_review";
        w.error = String(error || "Unconfirmed chat receipt").slice(0, 160);
        pushBotLog("warn", `Held ${w.id} (${w.ign} $${w.amount.toLocaleString()}) for staff check: ${w.error}`);
        notify("admins", `⚠️ Bot payout ${w.id} (${w.ign} $${w.amount.toLocaleString()}) needs manual check: ${w.error}`);
      }
      broadcast({ type: "bot_status", bot: pubBotState(), payTargetIgn });
      sendJson(res, 200, { ok: true, status: w.status });
    });
    return;
  }

  /* ---------- Deposits & Withdrawals (250M Max, Per-User 5m Cooldown, 1x Wager Lock) ---------- */
  if (p === "/api/deposit" && req.method === "POST") {
    readBody(req, async ({ ign, amount }) => {
      if (await vpnBlocked(req)) return sendJson(res, 403, { error: "VPN detected — turn off VPN to deposit" });
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 404, { error: "Login with your IGN first" });
      const amt = parseAmt(amount);
      if (!amt || amt < MIN_DEPOSIT) return sendJson(res, 400, { error: `Minimum deposit is $${MIN_DEPOSIT.toLocaleString()} (1m)` });
      if (amt > MAX_DEPOSIT) return sendJson(res, 400, { error: `Maximum per transaction is $${MAX_DEPOSIT.toLocaleString()} (3B)` });
      const d = { id: "DEP-" + (seq++), ign: u.ign, fromIgnRequired: u.ign, payCommand: `/pay ${payTargetIgn} ${amt}`, amount: amt, status: "pending", at: Date.now() };
      deposits.push(d);
      const botOnline = (Date.now() - botState.lastSeenAt) < 25_000;
      notify("admins", `💰 New deposit ticket: ${u.ign} ($${amt.toLocaleString()}) via /pay ${payTargetIgn} ${amt}${botOnline ? " [Bot listening]" : " [Awaiting confirm]"}`);
      sendJson(res, 200, { ok: true, deposit: d, botOnline, payTargetIgn });
    });
    return;
  }
  if (p === "/api/mydeposits" && req.method === "GET") {
    const ign = String(url.searchParams.get("ign") || "").toLowerCase();
    return sendJson(res, 200, { deposits: deposits.filter(d => d.ign.toLowerCase() === ign).slice(-20).reverse() });
  }
  if (p === "/api/withdraw" && req.method === "POST") {
    readBody(req, async ({ ign, amount }) => {
      if (await vpnBlocked(req)) return sendJson(res, 403, { error: "VPN detected — turn off VPN to withdraw" });
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 404, { error: "Login with your IGN first" });
      const amt = parseAmt(amount);
      if (!amt || amt < 1) return sendJson(res, 400, { error: "Enter a valid withdrawal amount (e.g. 10m, 250m)" });
      if (amt > MAX_WITHDRAW) {
        return sendJson(res, 400, { error: `Max withdraw per request is $${MAX_WITHDRAW.toLocaleString()} (250M)` });
      }
      // Per-user 5-minute cooldown check
      const now = Date.now();
      const nextAt = u.lastWithdrawAt ? (u.lastWithdrawAt + WITHDRAW_COOLDOWN_MS) : 0;
      if (nextAt > now) {
        const leftSec = Math.ceil((nextAt - now) / 1000);
        const mm = String(Math.floor(leftSec / 60)).padStart(2, "0");
        const ss = String(leftSec % 60).padStart(2, "0");
        return sendJson(res, 429, {
          error: `Withdraw cooldown for ${u.ign}: please wait ${mm}:${ss} before your next withdrawal`,
          nextWithdrawAt: nextAt,
        });
      }
      // 1x Deposit Wager requirement check
      if ((u.wagerReq || 0) > 0) {
        return sendJson(res, 400, {
          error: `1× Wager Lock: you must wager $${u.wagerReq.toLocaleString()} more before withdrawing your deposit`,
          wagerReq: u.wagerReq,
        });
      }
      if (u.wallet < amt) return sendJson(res, 400, { error: "Insufficient DonutSMP balance" });

      u.wallet -= amt;
      u.lastWithdrawAt = now;
      const w = { id: "WDR-" + (seq++), ign: u.ign, amount: amt, status: "pending", at: now };
      withdraws.push(w);
      const botOnline = (Date.now() - botState.lastSeenAt) < 25_000;
      notify("admins", `🏧 Withdrawal requested: ${u.ign} — $${amt.toLocaleString()} (${botOnline && botState.autoPayWithdraws ? "queued for instant Bot /pay" : `run /pay ${u.ign} ${amt} in-game`})`);
      sendJson(res, 200, { ok: true, withdraw: w, wallet: u.wallet, nextWithdrawAt: now + WITHDRAW_COOLDOWN_MS, botAutoPay: botOnline && botState.autoPayWithdraws, user: pubUser(u) });
    });
    return;
  }
  if (p === "/api/mywithdraws" && req.method === "GET") {
    const ign = String(url.searchParams.get("ign") || "").toLowerCase();
    return sendJson(res, 200, { withdraws: withdraws.filter(w => w.ign.toLowerCase() === ign).slice(-20).reverse() });
  }

  /* ---------- referrals ---------- */
  if (p === "/api/referrals" && req.method === "GET") {
    const me = String(url.searchParams.get("ign") || "");
    const list = vaults.filter(v => v.referrer.toLowerCase() === me.toLowerCase()).map(v => {
      const r = users.get(v.referred.toLowerCase());
      return { ...v, referredDeposit: r ? r.deposited : 0, referredWager: r ? r.wagered : 0, referredDiscord: r ? r.discord : "", referredWallet: r ? r.wallet : 0 };
    });
    const u = users.get(me.toLowerCase());
    return sendJson(res, 200, {
      referredBy: u ? u.referredBy : "",
      refFlag: u ? u.refFlag : "",
      vaultAmount: VAULT_AMOUNT, depositReq: REF_DEPOSIT_REQ, wagerReq: REF_WAGER_REQ,
      list,
      awaitingCount: list.filter(v => v.status === "awaiting_release").length,
      releasedCount: list.filter(v => v.status === "released").length,
    });
  }

  /* ---------- admin / staff menus ---------- */
  if (p === "/api/admin/state" && req.method === "GET") {
    const ign = String(url.searchParams.get("ign") || "");
    const role = roleOf(ign);
    if (!role) return sendJson(res, 403, { error: "Staff only" });
    return sendJson(res, 200, adminStateFor(role));
  }
  if (p.startsWith("/api/admin/") && req.method === "POST") {
    readBody(req, body => {
      const role = roleOf(body.by);
      const need = (min, label) => {
        if (rank(role) < min) {
          sendJson(res, 403, { error: `Requires ${label || "higher rank"} — your role: ${role || "none"}` });
          return false;
        }
        return true;
      };
      if (p === "/api/admin/seed") {
        if (!need(1, "Staff")) return;
        seedTestAdminItems();
        return sendJson(res, 200, { ok: true, admin: adminStateFor(role) });
      }
      if (p === "/api/admin/arena-lock") {
        if (!need(4, "Owner")) return;
        arenaLocked = typeof body.locked === "boolean" ? body.locked : !arenaLocked;
        broadcast({ type: "arena_lock", arenaLocked });
        return sendJson(res, 200, { ok: true, arenaLocked, admin: adminStateFor(role) });
      }
      if (p === "/api/admin/bot-config") {
        if (!need(4, "Owner")) return;
        if (typeof body.autoPayWithdraws === "boolean") {
          botState.autoPayWithdraws = body.autoPayWithdraws;
          pushBotLog("config", `Owner set Auto-Pay Withdrawals → ${botState.autoPayWithdraws ? "ON" : "OFF"}`);
        }
        if (body.payTargetIgn !== undefined) {
          const nextIgn = String(body.payTargetIgn || "").trim();
          if (!IGN_RE.test(nextIgn)) return sendJson(res, 400, { error: "Receiver IGN must be a valid 3–16 char Minecraft username" });
          payTargetIgn = nextIgn;
          botState.botIgn = nextIgn;
          pushBotLog("config", `Owner updated /pay receiver IGN → ${payTargetIgn}`);
        }
        if (body.rotateSecret) {
          BOT_SECRET = "dr_live_" + crypto.randomBytes(16).toString("hex");
          try { fs.writeFileSync(BOT_SECRET_FILE, BOT_SECRET + "\n", { mode: 0o600 }); } catch {}
          pushBotLog("config", "Owner rotated BOT_SECRET");
        }
        broadcast({ type: "bot_status", bot: pubBotState(), payTargetIgn });
        return sendJson(res, 200, { ok: true, payTargetIgn, bot: pubBotState(), admin: adminStateFor(role) });
      }
      if (p === "/api/admin/bot-simulate") {
        if (!need(4, "Owner")) return;
        const payer = String(body.payer || OWNER).trim();
        const amount = parseAmt(body.amount || "10m");
        const out = handleIncomingBotPayment({
          payer,
          amount,
          rawChat: `[Test Simulation] ${payer} paid you $${amount.toLocaleString()}.`,
          txId: "SIM-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7),
        });
        if (!out.ok) return sendJson(res, 400, out);
        return sendJson(res, 200, { ok: true, simulated: out, admin: adminStateFor(role) });
      }
      if (p === "/api/admin/promo") {
        if (!need(4, "Owner")) return;
        const code = String(body.code || "").trim().toUpperCase();
        const amount = parseAmt(body.amount);
        const maxUses = Math.max(1, Math.floor(Number(body.maxUses) || 100));
        if (!/^[A-Z0-9_-]{3,20}$/.test(code) || amount < 1) return sendJson(res, 400, { error: "Enter valid code (3–20 chars) and amount" });
        promoCodes.set(code, { code, amount, maxUses, usedBy: new Set() });
        return sendJson(res, 200, { ok: true, admin: adminStateFor(role) });
      }
      if (p === "/api/admin/role") {
        if (!need(4, "Owner")) return;
        const target = String(body.target || "").trim();
        const setRole = String(body.role || "none").toLowerCase();
        if (!IGN_RE.test(target)) return sendJson(res, 400, { error: "Valid Minecraft IGN required" });
        const tl = target.toLowerCase();
        if (tl === OWNER.toLowerCase()) return sendJson(res, 400, { error: "Cannot change primary Owner role" });
        COOWNERS.delete(tl); ADMINS.delete(tl); MODS.delete(tl);
        if (setRole === "coowner") COOWNERS.add(tl);
        else if (setRole === "admin") ADMINS.add(tl);
        else if (setRole === "mod") MODS.add(tl);
        const u = users.get(tl); if (u) u.role = roleOf(u.ign);
        notify("admins", `👑 ${body.by} updated ${target}'s staff role → ${setRole.toUpperCase()}`);
        if (setRole !== "none") notify(target, `🛡️ You were assigned staff role: ${setRole.toUpperCase()} by ${body.by}`);
        return sendJson(res, 200, { ok: true, admin: adminStateFor(role) });
      }
      if (p === "/api/admin/mute") {
        if (!need(1, "Mod+")) return;
        const target = String(body.target || "").trim().toLowerCase();
        if (!target) return sendJson(res, 400, { error: "Target IGN required" });
        if (rank(roleOf(target)) >= rank(role)) return sendJson(res, 403, { error: "Cannot mute equal/higher staff" });
        if (mutedIgns.has(target)) mutedIgns.delete(target); else mutedIgns.add(target);
        notify("admins", `🔧 ${body.by} ${mutedIgns.has(target) ? "muted" : "unmuted"} ${body.target} in chat`);
        return sendJson(res, 200, { ok: true, muted: mutedIgns.has(target), admin: adminStateFor(role) });
      }
      if (p === "/api/admin/fund") {
        if (!need(3, "Owner/Co-Owner")) return;
        const amt = parseAmt(body.amount);
        if (!amt || amt < 1) return sendJson(res, 400, { error: "Bad amount" });
        ownerFund += amt; fundLog.push({ amount: amt, by: body.by, at: Date.now() });
        notify("admins", `🏦 Vault fund topped up by ${body.by}: +$${amt.toLocaleString()} (fund now $${ownerFund.toLocaleString()})`);
        return sendJson(res, 200, { ok: true, ownerFund, admin: adminStateFor(role) });
      }
      if (p === "/api/admin/deposit/confirm" || p === "/api/admin/deposit/reject") {
        if (!need(2, "Admin+")) return;
        const d = deposits.find(x => x.id === body.id && x.status === "pending");
        if (!d) return sendJson(res, 404, { error: "Deposit not found" });
        d.status = p.endsWith("confirm") ? "confirmed" : "rejected"; d.handledBy = body.by;
        const u = ensureUser(d.ign);
        if (d.status === "confirmed" && u) {
          creditConfirmedDeposit(u, d.amount);
          notify(u.ign, `✅ Deposit confirmed from ${u.ign}: +$${d.amount.toLocaleString()} added to your DonutSMP balance!`);
        }
        if (d.status === "rejected") notify(d.ign, `❌ Deposit of $${d.amount.toLocaleString()} was rejected — payment must come from ${d.ign}`);
        return sendJson(res, 200, { ok: true, admin: adminStateFor(role) });
      }
      if (p === "/api/admin/withdraw/paid" || p === "/api/admin/withdraw/reject") {
        if (!need(2, "Admin+")) return;
        const w = withdraws.find(x => x.id === body.id && (x.status === "pending" || x.status === "manual_review"));
        if (!w) return sendJson(res, 404, { error: "Withdrawal not found (or currently being paid by bot)" });
        const u = users.get(w.ign.toLowerCase());
        if (p.endsWith("reject")) {
          w.status = "rejected";
          if (u) { u.wallet += w.amount; u.lastWithdrawAt = 0; }
          notify(w.ign, `❌ Withdrawal $${w.amount.toLocaleString()} rejected — funds returned to your balance`);
        } else {
          w.status = "paid";
          notify(w.ign, `✅ Withdrawal paid in-game: $${w.amount.toLocaleString()}`);
        }
        w.handledBy = body.by;
        return sendJson(res, 200, { ok: true, admin: adminStateFor(role) });
      }
      if (p === "/api/admin/vault/release") {
        if (!need(3, "Owner/Co-Owner")) return;
        const v = vaults.find(x => x.id === body.id && x.status === "awaiting_release");
        if (!v) return sendJson(res, 404, { error: "Vault not found" });
        if (ownerFund < v.amount) return sendJson(res, 400, { error: `Vault fund insufficient: need $${v.amount.toLocaleString()}, fund has $${ownerFund.toLocaleString()}` });
        ownerFund -= v.amount; v.status = "released"; v.releasedBy = body.by; v.releasedAt = Date.now();
        const ref = ensureUser(v.referrer);
        if (ref) ref.wallet += v.amount;
        notify(v.referrer, `🏆💰 Your $10M referral vault (from ${v.referred}) was RELEASED by ${body.by}!`);
        return sendJson(res, 200, { ok: true, ownerFund, admin: adminStateFor(role) });
      }
      if (p === "/api/admin/vault/release-user") {
        if (!need(3, "Owner/Co-Owner")) return;
        const target = String(body.referrer || "").toLowerCase();
        const ready = vaults.filter(v => v.status === "awaiting_release" && v.referrer.toLowerCase() === target);
        if (!ready.length) return sendJson(res, 404, { error: "No ready vaults for that username" });
        const total = ready.length * VAULT_AMOUNT;
        if (ownerFund < total) return sendJson(res, 400, { error: `Vault fund insufficient: need $${total.toLocaleString()}, fund has $${ownerFund.toLocaleString()}` });
        ownerFund -= total;
        const refName = ready[0].referrer;
        const ref = ensureUser(refName);
        for (const v of ready) { v.status = "released"; v.releasedBy = body.by; v.releasedAt = Date.now(); if (ref) ref.wallet += v.amount; }
        notify(refName, `🏆💰 ${ready.length} referral vault(s) = $${total.toLocaleString()} RELEASED to your balance by ${body.by}!`);
        return sendJson(res, 200, { ok: true, released: ready.length, total, ownerFund, admin: adminStateFor(role) });
      }
      if (p === "/api/admin/vault/release-all") {
        if (!need(3, "Owner/Co-Owner")) return;
        const awaiting = vaults.filter(v => v.status === "awaiting_release");
        const total = awaiting.length * VAULT_AMOUNT;
        if (!awaiting.length) return sendJson(res, 200, { ok: true, released: 0, total: 0, admin: adminStateFor(role) });
        if (ownerFund < total) return sendJson(res, 400, { error: `Release-all needs $${total.toLocaleString()} (${awaiting.length} × $10M) but fund has $${ownerFund.toLocaleString()}`, needed: total, fund: ownerFund, count: awaiting.length });
        ownerFund -= total;
        for (const v of awaiting) {
          v.status = "released"; v.releasedBy = body.by; v.releasedAt = Date.now();
          const ref = ensureUser(v.referrer);
          if (ref) ref.wallet += v.amount;
          notify(v.referrer, `🏆💰 Your $10M referral vault (from ${v.referred}) was RELEASED by ${body.by}!`);
        }
        return sendJson(res, 200, { ok: true, released: awaiting.length, total, ownerFund, admin: adminStateFor(role) });
      }
      sendJson(res, 404, { error: "unknown admin endpoint" });
    });
    return;
  }

  /* ---------- Support Tickets & Player Suggestions ---------- */
  if (p === "/api/tickets" && req.method === "GET") {
    const ign = String(url.searchParams.get("ign") || "").trim();
    const isStaff = rank(roleOf(ign)) >= 1;
    const list = isStaff
      ? tickets.slice().sort((a, b) => b.updatedAt - a.updatedAt)
      : tickets.filter(t => t.ign.toLowerCase() === ign.toLowerCase()).sort((a, b) => b.updatedAt - a.updatedAt);
    return sendJson(res, 200, { ok: true, isStaff, tickets: list });
  }
  if (p === "/api/tickets/create" && req.method === "POST") {
    readBody(req, ({ ign, category, priority, subject, txRef, message }) => {
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 400, { error: "Log in with your username first" });
      const subj = String(subject || "").trim().slice(0, 90) || `${category || "Support"} Request`;
      const msg = String(message || "").trim().slice(0, 800);
      if (!msg) return sendJson(res, 400, { error: "Please describe how we can help" });
      const now = Date.now();
      const tkt = {
        id: "TKT-" + (1001 + tickets.length),
        ign: u.ign,
        category: String(category || "General Support").slice(0, 40),
        priority: ["low", "normal", "high", "urgent"].includes(priority) ? priority : "normal",
        subject: subj,
        txRef: String(txRef || "").trim().slice(0, 48),
        status: "open",
        createdAt: now,
        updatedAt: now,
        messages: [
          { id: "m-" + (seq++), author: u.ign, role: roleOf(u.ign), text: msg, at: now }
        ]
      };
      tickets.unshift(tkt);
      notify("admins", `🎫 New Support Ticket ${tkt.id} from ${u.ign} [${tkt.category}]: ${tkt.subject}`);
      broadcast({ type: "ticket_update", ticket: tkt });
      sendJson(res, 200, { ok: true, ticket: tkt });
    });
    return;
  }
  if (p === "/api/tickets/reply" && req.method === "POST") {
    readBody(req, ({ ign, id, message, status, grantAmount }) => {
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 400, { error: "Log in first" });
      const tkt = tickets.find(x => x.id === id);
      if (!tkt) return sendJson(res, 404, { error: "Ticket not found" });
      const rRole = roleOf(u.ign);
      const isStaff = rank(rRole) >= 1;
      if (!isStaff && tkt.ign.toLowerCase() !== u.ign.toLowerCase()) {
        return sendJson(res, 403, { error: "Access denied" });
      }
      const msg = String(message || "").trim().slice(0, 800);
      const now = Date.now();
      let granted = 0;
      if (isStaff && grantAmount) {
        const gAmt = parseAmt(grantAmount);
        if (gAmt > 0 && rank(rRole) >= 3) {
          const targetU = ensureUser(tkt.ign);
          if (targetU) {
            targetU.wallet += gAmt;
            syncPeakBalance(targetU);
            granted = gAmt;
            broadcast({ type: "deposit_live", ign: targetU.ign, amount: gAmt, wallet: targetU.wallet, id: "SUP-" + (seq++), at: now });
          }
        }
      }
      if (msg || granted > 0) {
        tkt.messages.push({
          id: "m-" + (seq++),
          author: u.ign,
          role: rRole,
          text: msg || `Credited +$${granted.toLocaleString()} support resolution bonus.`,
          granted,
          at: now
        });
      }
      if (isStaff && status && ["open", "in_progress", "resolved"].includes(status)) {
        tkt.status = status;
      } else if (isStaff && tkt.status === "open") {
        tkt.status = "in_progress";
      } else if (!isStaff && tkt.status === "resolved") {
        tkt.status = "open";
      }
      tkt.updatedAt = now;
      broadcast({ type: "ticket_update", ticket: tkt });
      sendJson(res, 200, { ok: true, ticket: tkt });
    });
    return;
  }
  if (p === "/api/tickets/status" && req.method === "POST") {
    readBody(req, ({ ign, id, status }) => {
      if (rank(roleOf(ign)) < 1) return sendJson(res, 403, { error: "Staff only" });
      const tkt = tickets.find(x => x.id === id);
      if (!tkt) return sendJson(res, 404, { error: "Ticket not found" });
      if (["open", "in_progress", "resolved"].includes(status)) tkt.status = status;
      tkt.updatedAt = Date.now();
      broadcast({ type: "ticket_update", ticket: tkt });
      sendJson(res, 200, { ok: true, ticket: tkt });
    });
    return;
  }
  if (p === "/api/suggestions" && req.method === "POST") {
    readBody(req, ({ ign, suggestion }) => {
      const u = ensureUser(ign);
      const text = String(suggestion || "").trim().slice(0, 300);
      if (!u || !text) return sendJson(res, 400, { error: "Usage: /suggestions <your idea>" });
      const item = { id: "SUG-" + (seq++), ign: u.ign, text, at: Date.now() };
      suggestions.unshift(item);
      notify("admins", `💡 Suggestion from ${u.ign}: "${text}"`);
      sendJson(res, 200, { ok: true, suggestion: item });
    });
    return;
  }
  if (p === "/api/referral/simulate-ready" && req.method === "POST") {
    readBody(req, ({ ign }) => {
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 400, { error: "Log in first" });
      const friendName = "RefFriend_" + Math.floor(100 + Math.random() * 899);
      const friend = ensureUser(friendName);
      friend.referredBy = u.ign;
      friend.deposited = REF_DEPOSIT_REQ;
      friend.wagered = REF_WAGER_REQ;
      friend.discord = friendName.toLowerCase();
      const v = { id: "VLT-" + (seq++), referrer: u.ign, referred: friendName, amount: VAULT_AMOUNT, status: "awaiting_release", at: Date.now() };
      vaults.push(v);
      notify("admins", `🏆 Vault ready: ${u.ign} earned $10M from ${friendName} — ready for Owner release`);
      sendJson(res, 200, { ok: true, vault: v });
    });
    return;
  }

  /* ---------- chat + @pings + bet shares + tips (DonutSMP $) ---------- */
  if (p === "/api/chat" && req.method === "POST") {
    readBody(req, ({ ign, msg }) => {
      if (!IGN_RE.test(ign || "")) return sendJson(res, 400, { error: "bad ign" });
      if (mutedIgns.has(ign.toLowerCase())) return sendJson(res, 403, { error: "You are muted in chat by a moderator" });
      const text = String(msg || "").slice(0, 300).trim();
      if (!text) return sendJson(res, 400, { error: "empty" });
      const u = ensureUser(ign);
      const mentions = [];
      const mRe = /@(\.?[A-Za-z0-9_]{3,16})\b/g;
      let mMatch;
      while ((mMatch = mRe.exec(text)) !== null) {
        const targetRaw = mMatch[1];
        const known = users.get(targetRaw.toLowerCase());
        mentions.push(known ? known.ign : targetRaw);
      }
      const entry = {
        id: "c-" + (seq++) + "-" + Date.now().toString(36),
        type: "chat",
        ign: u.ign,
        role: roleOf(u.ign),
        level: levelOf(u),
        avatar: u.avatar || "crown",
        msg: text,
        mentions: Array.from(new Set(mentions)),
        at: Date.now()
      };
      pushChatObj(entry);
      sendJson(res, 200, { ok: true, entry });
    });
    return;
  }
  if (p === "/api/chat/bet" && req.method === "POST") {
    readBody(req, ({ ign, game, bet, payout, mult }) => {
      const u = ensureUser(ign);
      if (!u) return sendJson(res, 400, { error: "bad ign" });
      pushChatObj({
        type: "bet", ign: u.ign, game: String(game || ""), bet: Number(bet) || 0,
        payout: Number(payout) || 0, mult: Number(mult) || 0, won: Number(payout) >= Number(bet), at: Date.now(),
      });
      sendJson(res, 200, { ok: true });
    });
    return;
  }
  if (p === "/api/tip" && req.method === "POST") {
    readBody(req, ({ from, to, amount }) => {
      const amt = parseAmt(amount);
      const f = users.get(String(from || "").toLowerCase());
      const t = users.get(String(to || "").toLowerCase());
      if (!f || !t) return sendJson(res, 400, { error: "Both players must be online/registered to tip" });
      if (!amt || amt < 1) return sendJson(res, 400, { error: "Enter a valid tip amount (e.g. 50k, 1m)" });
      if (f === t) return sendJson(res, 400, { error: "You can't tip yourself" });
      if (f.wallet < amt) return sendJson(res, 400, { error: "Insufficient DonutSMP balance" });
      f.wallet -= amt; t.wallet += amt;
      pushChatObj({ type: "tip", from: f.ign, to: t.ign, amount: amt, balances: { [f.ign.toLowerCase()]: f.wallet, [t.ign.toLowerCase()]: t.wallet }, at: Date.now() });
      sendJson(res, 200, { ok: true, yourBalance: f.wallet, user: pubUser(f) });
    });
    return;
  }

  /* ---------- static files ---------- */
  const rel = p === "/" ? "index.html" : decodeURIComponent(p.slice(1));
  const full = path.normalize(path.join(__dirname, rel));
  if (!full.startsWith(__dirname) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404); return res.end("not found");
  }
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=3600" });
  fs.createReadStream(full).pipe(res);
});

function settleArenaRoom(r) {
  if (!r.stake) return;
  const pot = r.stake * 2;
  const payout = Math.floor(pot * 0.96);
  if (r.winner === "draw") {
    const hu = users.get(r.host.toLowerCase()); if (hu) hu.wallet += r.stake;
    const gu = r.guest ? users.get(r.guest.toLowerCase()) : null; if (gu) gu.wallet += r.stake;
  } else if (r.winner) {
    const wu = users.get(r.winner.toLowerCase());
    if (wu) wu.wallet += payout;
    pushChatSys(`🏆 ${r.winner} won a 1v1 ${r.game.toUpperCase()} Arena duel for $${payout.toLocaleString()}!`);
  }
}

server.listen(PORT, "0.0.0.0", () => console.log(`Donut Royale v5 on :${PORT} — owner=${OWNER}`));
