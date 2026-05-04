/**
 * WynDev Tool — Deno Server
 * Deploy at: https://dash.deno.com → Project: rich-eagle-25
 * Required files: main.ts + dictionary_data.js (in same project)
 *
 * Features:
 *  - Key management (Deno KV, 24h, 1 device/IP per key)
 *  - Noitu word suggestion API
 *  - VTV anagram solver API
 *  - Caro AI best-move API
 *  - Telegram bot (GetKey / CheckKey / DeleteKey commands)
 *  - Admin UI at /admin?token=ADMIN_TOKEN
 */

// ──────────────────────────────────────────────────────────────────────────
// CONFIG
// ──────────────────────────────────────────────────────────────────────────
const BOT_TOKEN   = Deno.env.get("BOT_TOKEN")   ?? "8778330899:AAFHLkCq0KyZ5nNaYvT0Jh-5gJQlSSmZytU";
const ADMIN_TOKEN = Deno.env.get("ADMIN_TOKEN") ?? "wyndev_admin_secret";
const TG_GROUP_ID = Deno.env.get("TG_GROUP_ID") ?? "-1001003985680850";
const KEY_TTL_MS  = 24 * 60 * 60 * 1000; // 24 hours

const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;

// ──────────────────────────────────────────────────────────────────────────
// DICTIONARY — loaded from dictionary_data.js at startup
// ──────────────────────────────────────────────────────────────────────────
// deno-lint-ignore no-explicit-any
let FIRST_MAP: Record<string, string[]>  = {};
// deno-lint-ignore no-explicit-any
let CONT_COUNT: Record<string, number>   = {};
let vtvIndex: Map<string, string[]>      = new Map();
let dictLoaded = false;

async function loadDictionary() {
  try {
    const raw = await Deno.readTextFile("./dictionary_data.js");
    // Execute as module: extract _dictData via Function constructor
    const fn = new Function("var exports={}; var module={exports:{}};\n" + raw + "\nreturn typeof _dictData!=='undefined'?_dictData:null;");
    const data = fn();
    if (data && data.FIRST_MAP && data.CONT_COUNT) {
      FIRST_MAP  = data.FIRST_MAP;
      CONT_COUNT = data.CONT_COUNT;
      dictLoaded = true;
      buildVtvIndex();
      console.log("[Dict] Loaded. Keys:", Object.keys(FIRST_MAP).length);
    } else {
      console.warn("[Dict] dictionary_data.js loaded but _dictData not found");
    }
  } catch (e) {
    console.warn("[Dict] dictionary_data.js not found — word suggestion unavailable:", e.message);
  }
}

function buildVtvIndex() {
  vtvIndex = new Map();
  for (const first of Object.keys(FIRST_MAP)) {
    const firstN = first.normalize("NFC");
    for (const second of FIRST_MAP[first]) {
      const secondN = second.normalize("NFC");
      const sig = [...(firstN + secondN)].sort().join("");
      const arr = vtvIndex.get(sig) ?? [];
      const word = firstN + " " + secondN;
      if (!arr.includes(word)) arr.push(word);
      vtvIndex.set(sig, arr);
    }
  }
  // Sort each bucket by CONT_COUNT (ascending = harder for opponent)
  for (const [sig, arr] of vtvIndex) {
    if (arr.length > 1) {
      arr.sort((a, b) => {
        const sa = a.split(" ")[1] ?? "";
        const sb = b.split(" ")[1] ?? "";
        return (CONT_COUNT[sa] ?? 999) - (CONT_COUNT[sb] ?? 999);
      });
    }
    vtvIndex.set(sig, arr);
  }
  console.log("[VTV] Index built:", vtvIndex.size, "signatures");
}

// ──────────────────────────────────────────────────────────────────────────
// KEY MANAGEMENT (Deno KV)
// ──────────────────────────────────────────────────────────────────────────
const kv = await Deno.openKv();

interface KeyRecord {
  key:       string;
  deviceId:  string | null;
  ip:        string | null;
  expiresAt: number;
  createdAt: number;
  tgUserId?: number;
}

function genKey(): string {
  const hex = () => crypto.randomUUID().replace(/-/g, "").toUpperCase().slice(0, 8);
  return `WD-${hex()}-${hex()}`;
}

async function createKey(tgUserId?: number): Promise<KeyRecord> {
  const key = genKey();
  const rec: KeyRecord = {
    key,
    deviceId:  null,
    ip:        null,
    expiresAt: Date.now() + KEY_TTL_MS,
    createdAt: Date.now(),
    tgUserId,
  };
  await kv.set(["key", key], rec);
  if (tgUserId) await kv.set(["tg_key", tgUserId], key);
  return rec;
}

async function getKey(key: string): Promise<KeyRecord | null> {
  const res = await kv.get<KeyRecord>(["key", key]);
  return res.value ?? null;
}

async function validateKey(key: string, deviceId: string, ip: string): Promise<{ valid: boolean; expiresAt?: number; error?: string }> {
  const rec = await getKey(key);
  if (!rec) return { valid: false, error: "Key không tồn tại" };
  if (rec.expiresAt < Date.now()) return { valid: false, error: "Key đã hết hạn" };

  // Bind device/IP on first use
  if (!rec.deviceId) {
    rec.deviceId = deviceId;
    rec.ip       = ip;
    await kv.set(["key", key], rec);
    return { valid: true, expiresAt: rec.expiresAt };
  }

  // Check device match
  if (rec.deviceId !== deviceId) {
    return { valid: false, error: "Key đang được dùng trên thiết bị khác" };
  }

  return { valid: true, expiresAt: rec.expiresAt };
}

async function deleteKey(key: string) {
  const rec = await getKey(key);
  if (rec?.tgUserId) await kv.delete(["tg_key", rec.tgUserId]);
  await kv.delete(["key", key]);
}

async function listKeys(): Promise<KeyRecord[]> {
  const keys: KeyRecord[] = [];
  const iter = kv.list<KeyRecord>({ prefix: ["key"] });
  for await (const entry of iter) keys.push(entry.value);
  return keys;
}

async function getKeyForTgUser(userId: number): Promise<string | null> {
  const res = await kv.get<string>(["tg_key", userId]);
  return res.value ?? null;
}

// ──────────────────────────────────────────────────────────────────────────
// NOITU WORD SUGGESTION
// ──────────────────────────────────────────────────────────────────────────
const BLOCKED_SYLLABLES = new Set([
  "ad","hoc","ion","ohm","volt","kali","oxy","axit","big","hip","linux","logic",
  "radio","video","money","credit","voice","totem","ping","pull","top","chat",
  "club","code","app","web","blog","shop","brand","fan","link","mail","file",
  "a","b","c","d","e","f","g","h","i","k","l","m","n","o","p","q","r","s","t","u","v","x","y",
]);

function nfc(s: string) { return s ? s.normalize("NFC") : s; }

function isValidSyllable(s: string): boolean {
  if (!s) return false;
  const lower = nfc(s.toLowerCase().trim());
  if (lower.length < 2) return false;
  if (BLOCKED_SYLLABLES.has(lower)) return false;
  if (/[jfwz]/.test(lower)) return false;
  if (/^(bl|br|cl|cr|dr|fl|fr|gl|gr|pl|pr|sl|sm|sn|sp|st|sw|vl|vr|tl|dl)/.test(lower)) return false;
  if (/[bdđklrsvx]$/.test(lower)) return false;
  if (lower.endsWith("h") && !lower.endsWith("ch") && !lower.endsWith("nh") && !lower.endsWith("ph") && !lower.endsWith("th") && !lower.endsWith("kh")) return false;
  if (lower.endsWith("g") && !lower.endsWith("ng")) return false;
  if (/^[a-z]+$/.test(lower) && lower.length > 5) return false;
  return true;
}

function syllableScore(second: string, stats: Record<string, {wins:number,losses:number,rejections:number,oppPlays:number}> = {}): number {
  const base = CONT_COUNT[second] !== undefined ? CONT_COUNT[second] : 500;
  const s = stats[second];
  if (!s) return base;
  return base - (s.wins || 0) * 8 + (s.rejections || 0) * 40 + (s.oppPlays || 0) * 6;
}

function suggestLocal(
  lastSyllable: string,
  usedWords: string[],
  invalidWords: string[],
  handicapMode = false,
): object | null {
  if (!dictLoaded) return null;
  const syllable = nfc(lastSyllable.trim().toLowerCase());
  if (!isValidSyllable(syllable)) return null;

  const seconds = FIRST_MAP[syllable] ?? FIRST_MAP[syllable.normalize("NFC")];
  if (!seconds || seconds.length === 0) return null;

  const usedSet    = new Set(usedWords.map(w => w.toLowerCase()));
  const invalidSet = new Set(invalidWords.map(w => w.toLowerCase()));

  const available: { word: string; second: string }[] = [];
  for (const second of seconds) {
    if (!isValidSyllable(second)) continue;
    const word = syllable + " " + second;
    if (!usedSet.has(word) && !invalidSet.has(word)) available.push({ word, second });
  }
  if (available.length === 0) return null;

  available.sort((a, b) => syllableScore(a.second) - syllableScore(b.second));

  const roll = Math.random();
  let chosen: { word: string; second: string };
  if (handicapMode) {
    chosen = roll < 0.35 ? available[0]
      : roll < 0.65 ? available[Math.floor(Math.random() * Math.min(6, available.length))]
      : available[Math.floor(Math.random() * available.length)];
  } else {
    chosen = roll < 0.65 ? available[0]
      : roll < 0.85 ? available[Math.floor(Math.random() * Math.min(4, available.length))]
      : available[Math.floor(Math.random() * Math.min(10, available.length))];
  }

  const score = CONT_COUNT[chosen.second] ?? 0;
  const isTactical = score <= 10;
  const reasoning = score === 0
    ? `"${chosen.second}" has no continuations — opponent will lose!`
    : score <= 3
    ? `"${chosen.second}" has only ${score} continuations — very hard for opponent`
    : `"${chosen.second}" has ${score} continuations`;

  return {
    suggestion:     chosen.word,
    partToType:     chosen.second,
    reasoning:      reasoning + (handicapMode ? " [handicap]" : ""),
    isTactical,
    totalAvailable: available.length,
    source:         "server",
  };
}

// ──────────────────────────────────────────────────────────────────────────
// VTV ANAGRAM SOLVER
// ──────────────────────────────────────────────────────────────────────────
function solveVtvAll(scrambled: string): string[] {
  if (!dictLoaded) return [];
  const parts = scrambled.split("/").map(c => nfc(c.trim().toLowerCase())).filter(c => c.length > 0);
  if (parts.length === 0) return [];
  const sig = [...parts].sort().join("");
  const matches = vtvIndex.get(sig);
  if (matches && matches.length > 0) return [...matches];
  const lowerSig = [...scrambled.replace(/\//g, "").toLowerCase().normalize("NFC")].sort().join("");
  if (lowerSig !== sig) {
    const m2 = vtvIndex.get(lowerSig);
    if (m2 && m2.length > 0) return [...m2];
  }
  return [];
}

// ──────────────────────────────────────────────────────────────────────────
// CARO AI ENGINE
// ──────────────────────────────────────────────────────────────────────────
const ROWS = 15, COLS = 15, WIN_LEN = 5;
const SCORES = { FIVE:100000000, OPEN_FOUR:10000000, HALF_FOUR:1000000, OPEN_THREE:100000, HALF_THREE:10000, OPEN_TWO:1000, HALF_TWO:100, ONE:10 };
const DIRS: [number,number][] = [[0,1],[1,0],[1,1],[1,-1]];

function countLine(board: (string|null)[][], r: number, c: number, dr: number, dc: number, sym: string) {
  let cnt = 1, oA = false, oB = false;
  let nr = r+dr, nc = c+dc;
  while (nr>=0&&nr<ROWS&&nc>=0&&nc<COLS&&board[nr][nc]===sym){cnt++;nr+=dr;nc+=dc;}
  if (nr>=0&&nr<ROWS&&nc>=0&&nc<COLS&&board[nr][nc]===null) oA=true;
  nr=r-dr; nc=c-dc;
  while (nr>=0&&nr<ROWS&&nc>=0&&nc<COLS&&board[nr][nc]===sym){cnt++;nr-=dr;nc-=dc;}
  if (nr>=0&&nr<ROWS&&nc>=0&&nc<COLS&&board[nr][nc]===null) oB=true;
  return { cnt, open: (oA?1:0)+(oB?1:0) };
}

function lineScore(cnt: number, open: number): number {
  if (cnt >= WIN_LEN) return SCORES.FIVE;
  if (cnt===4) return open===2?SCORES.OPEN_FOUR:open===1?SCORES.HALF_FOUR:0;
  if (cnt===3) return open===2?SCORES.OPEN_THREE:open===1?SCORES.HALF_THREE:0;
  if (cnt===2) return open===2?SCORES.OPEN_TWO:open===1?SCORES.HALF_TWO:0;
  if (cnt===1) return open>=1?SCORES.ONE:0;
  return 0;
}

function cellScore(board: (string|null)[][], r: number, c: number, sym: string): number {
  return DIRS.reduce((s,[dr,dc]) => {
    const {cnt,open} = countLine(board,r,c,dr,dc,sym);
    return s + lineScore(cnt,open);
  }, 0);
}

function isWin(board: (string|null)[][], r: number, c: number, sym: string): boolean {
  return DIRS.some(([dr,dc]) => countLine(board,r,c,dr,dc,sym).cnt >= WIN_LEN);
}

function getCandidates(board: (string|null)[][]): [number,number][] {
  const vis = new Set<string>(), res: [number,number][] = [];
  for (let r=0;r<ROWS;r++) for (let c=0;c<COLS;c++) {
    if (!board[r][c]) continue;
    for (let dr=-2;dr<=2;dr++) for (let dc=-2;dc<=2;dc++) {
      const nr=r+dr,nc=c+dc,k=`${nr},${nc}`;
      if (nr>=0&&nr<ROWS&&nc>=0&&nc<COLS&&!board[nr][nc]&&!vis.has(k)){vis.add(k);res.push([nr,nc]);}
    }
  }
  return res;
}

function caroBestMove(board: (string|null)[][], mySym: string): { row: number; col: number } | null {
  const opp = mySym==="X"?"O":"X";
  const hasAny = board.some(row => row.some(v => v));
  if (!hasAny) return { row: 7, col: 7 };

  const cands = getCandidates(board);
  if (!cands.length) return null;

  // Immediate win
  for (const [r,c] of cands) {
    board[r][c] = mySym;
    const w = isWin(board,r,c,mySym);
    board[r][c] = null;
    if (w) return { row: r, col: c };
  }
  // Block opponent win
  for (const [r,c] of cands) {
    board[r][c] = opp;
    const w = isWin(board,r,c,opp);
    board[r][c] = null;
    if (w) return { row: r, col: c };
  }
  // Scored search
  let best: { row: number; col: number } | null = null;
  let bScore = -Infinity;
  for (const [r,c] of cands) {
    board[r][c] = mySym; const atk = cellScore(board,r,c,mySym); board[r][c] = null;
    board[r][c] = opp;   const def = cellScore(board,r,c,opp);   board[r][c] = null;
    const score = atk*1.05 + def;
    if (score > bScore) { bScore = score; best = { row: r, col: c }; }
  }
  return best;
}

// ──────────────────────────────────────────────────────────────────────────
// TELEGRAM BOT
// ──────────────────────────────────────────────────────────────────────────
async function tgSend(chatId: number | string, text: string, extra?: object) {
  await fetch(`${TG_API}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", ...extra }),
  });
}

async function handleTelegram(body: Record<string, unknown>) {
  const msg = (body.message ?? body.channel_post) as Record<string, unknown> | undefined;
  if (!msg) return;

  const chatId   = (msg.chat as Record<string,unknown>)?.id as number;
  const userId   = (msg.from as Record<string,unknown>)?.id as number;
  const text     = (msg.text as string ?? "").trim();
  const username = (msg.from as Record<string,unknown>)?.username as string ?? "";

  if (!text.startsWith("/")) return;

  const [cmd, ...args] = text.split(/\s+/);
  const command = cmd.toLowerCase().split("@")[0];

  // ── /start ──────────────────────────────────────────────────────────
  if (command === "/start") {
    await tgSend(chatId,
      `👋 <b>WynDev Tool Bot</b>\n\n` +
      `Chào <b>${username || "bạn"}</b>!\n\n` +
      `Dùng các lệnh sau:\n` +
      `🔑 /getkey — Tạo key mới (24h)\n` +
      `📋 /checkkey — Kiểm tra key hiện tại\n` +
      `❌ /deletekey — Xóa key của bạn\n\n` +
      `🌐 Nhóm: <a href="https://t.me/wyndevtool">t.me/wyndevtool</a>`
    );
    return;
  }

  // ── /getkey ──────────────────────────────────────────────────────────
  if (command === "/getkey") {
    // Check if user already has an active key
    const existingKeyStr = await getKeyForTgUser(userId);
    if (existingKeyStr) {
      const existingRec = await getKey(existingKeyStr);
      if (existingRec && existingRec.expiresAt > Date.now()) {
        const expDate = new Date(existingRec.expiresAt).toLocaleString("vi-VN");
        await tgSend(chatId,
          `ℹ️ <b>Key của bạn còn hoạt động</b>\n\n` +
          `🔑 <code>${existingKeyStr}</code>\n` +
          `⏰ Hết hạn: <b>${expDate}</b>\n\n` +
          `Dùng /deletekey để xóa và tạo key mới.`
        );
        return;
      }
    }

    // Create new key
    const rec = await createKey(userId);
    const expDate = new Date(rec.expiresAt).toLocaleString("vi-VN");
    await tgSend(chatId,
      `✅ <b>Key của bạn đã được tạo!</b>\n\n` +
      `🔑 <code>${rec.key}</code>\n` +
      `⏰ Hết hạn: <b>${expDate}</b>\n\n` +
      `<b>Cách dùng:</b>\n` +
      `1. Mở tiện ích WynDev trong Chrome\n` +
      `2. Copy key ở trên\n` +
      `3. Paste vào ô nhập key → nhấn Kích hoạt\n\n` +
      `⚠️ Key chỉ hoạt động trên <b>1 thiết bị</b> và hết hạn sau <b>24 giờ</b>.`
    );
    return;
  }

  // ── /checkkey ────────────────────────────────────────────────────────
  if (command === "/checkkey") {
    const keyArg = args[0]?.toUpperCase();
    let keyToCheck: string | null = keyArg ?? await getKeyForTgUser(userId);

    if (!keyToCheck) {
      await tgSend(chatId, "❓ Bạn chưa có key. Dùng /getkey để tạo key mới.");
      return;
    }

    const rec = await getKey(keyToCheck);
    if (!rec) {
      await tgSend(chatId, `❌ Key <code>${keyToCheck}</code> không tồn tại.`);
      return;
    }

    const now = Date.now();
    const expired = rec.expiresAt < now;
    const expDate = new Date(rec.expiresAt).toLocaleString("vi-VN");
    const status  = expired ? "❌ Đã hết hạn" : "✅ Đang hoạt động";

    await tgSend(chatId,
      `📋 <b>Thông tin key</b>\n\n` +
      `🔑 <code>${rec.key}</code>\n` +
      `📊 Trạng thái: <b>${status}</b>\n` +
      `⏰ Hết hạn: <b>${expDate}</b>\n` +
      `📱 Thiết bị: ${rec.deviceId ? "Đã kích hoạt" : "Chưa dùng"}`
    );
    return;
  }

  // ── /deletekey ────────────────────────────────────────────────────────
  if (command === "/deletekey") {
    const keyToDelete = await getKeyForTgUser(userId);
    if (!keyToDelete) {
      await tgSend(chatId, "❓ Bạn không có key nào để xóa.");
      return;
    }
    await deleteKey(keyToDelete);
    await tgSend(chatId, `🗑️ Key <code>${keyToDelete}</code> đã được xóa.\n\nDùng /getkey để tạo key mới.`);
    return;
  }

  // ── /admin (admin only) ───────────────────────────────────────────────
  if (command === "/admin") {
    const adminToken = args[0];
    if (adminToken !== ADMIN_TOKEN) {
      await tgSend(chatId, "⛔ Không có quyền.");
      return;
    }
    const sub = args[1]?.toLowerCase();

    if (sub === "create") {
      const rec = await createKey();
      const expDate = new Date(rec.expiresAt).toLocaleString("vi-VN");
      await tgSend(chatId, `✅ Key tạo thủ công:\n\n🔑 <code>${rec.key}</code>\n⏰ HH: ${expDate}`);
      return;
    }
    if (sub === "list") {
      const keys = await listKeys();
      const active = keys.filter(k => k.expiresAt > Date.now());
      const lines  = active.slice(0, 20).map(k =>
        `• <code>${k.key}</code> — ${k.deviceId ? "🟢" : "⚪"} ${new Date(k.expiresAt).toLocaleString("vi-VN")}`
      ).join("\n");
      await tgSend(chatId, `📋 <b>Keys (${active.length} active / ${keys.length} total)</b>\n\n${lines || "Không có key nào."}`);
      return;
    }
    if (sub === "delete" && args[2]) {
      const k = args[2].toUpperCase();
      await deleteKey(k);
      await tgSend(chatId, `🗑️ Đã xóa key: <code>${k}</code>`);
      return;
    }

    await tgSend(chatId,
      `⚙️ <b>Admin Commands</b>\n\n` +
      `/admin <token> create — Tạo key mới\n` +
      `/admin <token> list — Danh sách keys\n` +
      `/admin <token> delete KEY — Xóa key`
    );
    return;
  }
}

// ──────────────────────────────────────────────────────────────────────────
// HTTP HELPERS
// ──────────────────────────────────────────────────────────────────────────
function cors(headers: Headers) {
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
}

function jsonResp(data: unknown, status = 200): Response {
  const h = new Headers({ "Content-Type": "application/json" });
  cors(h);
  return new Response(JSON.stringify(data), { status, headers: h });
}

function htmlResp(html: string): Response {
  return new Response(html, { headers: { "Content-Type": "text/html;charset=utf-8" } });
}

function getClientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0].trim()
    ?? req.headers.get("cf-connecting-ip")
    ?? "unknown";
}

// ──────────────────────────────────────────────────────────────────────────
// ADMIN UI
// ──────────────────────────────────────────────────────────────────────────
async function buildAdminHtml(token: string): Promise<string> {
  const keys = await listKeys();
  const now  = Date.now();
  const active  = keys.filter(k => k.expiresAt > now);
  const expired = keys.filter(k => k.expiresAt <= now);

  const rowHtml = (k: KeyRecord) => `
    <tr class="${k.expiresAt <= now ? "expired" : ""}">
      <td><code>${k.key}</code></td>
      <td>${k.expiresAt <= now ? "❌ Hết hạn" : "✅ Hoạt động"}</td>
      <td>${k.deviceId ? "🟢 Đã kích hoạt" : "⚪ Chưa dùng"}</td>
      <td>${new Date(k.expiresAt).toLocaleString("vi-VN")}</td>
      <td>${k.tgUserId ? `@tg:${k.tgUserId}` : "—"}</td>
      <td>
        <button class="del-btn" onclick="delKey('${k.key}', '${token}')">Xóa</button>
      </td>
    </tr>`;

  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WynDev Admin</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:#0e0e14;color:#f0f0f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;min-height:100vh}
  .hd{background:linear-gradient(135deg,rgba(0,229,255,.12),rgba(124,77,255,.12));padding:20px 30px;border-bottom:1px solid rgba(255,255,255,.08)}
  .hd h1{font-size:20px;font-weight:800;background:linear-gradient(90deg,#00e5ff,#7c4dff);-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text}
  .hd p{font-size:12px;color:rgba(255,255,255,.35);margin-top:3px}
  .main{padding:24px 30px;max-width:1100px}
  .stats{display:flex;gap:12px;margin-bottom:22px;flex-wrap:wrap}
  .stat{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08);border-radius:14px;padding:14px 20px;min-width:130px}
  .stat-n{font-size:26px;font-weight:800;color:#00e5ff}
  .stat-l{font-size:11px;color:rgba(255,255,255,.4);margin-top:3px}
  .actions{display:flex;gap:10px;margin-bottom:20px;align-items:center;flex-wrap:wrap}
  .btn{padding:10px 18px;border-radius:10px;font-size:13px;font-weight:700;cursor:pointer;border:none;transition:all .2s}
  .btn.primary{background:linear-gradient(135deg,#00e5ff,#7c4dff);color:#000}
  .btn.primary:hover{opacity:.85;transform:translateY(-1px)}
  .btn.danger{background:rgba(248,113,113,.12);border:1px solid rgba(248,113,113,.25);color:#f87171}
  .btn.danger:hover{background:rgba(248,113,113,.22)}
  .filter-label{font-size:12px;color:rgba(255,255,255,.4);margin-left:auto}
  table{width:100%;border-collapse:collapse;background:rgba(255,255,255,.025);border-radius:14px;overflow:hidden;border:1px solid rgba(255,255,255,.07)}
  thead{background:rgba(255,255,255,.05)}
  th{padding:10px 14px;font-size:11px;font-weight:700;color:rgba(255,255,255,.4);text-transform:uppercase;letter-spacing:.5px;text-align:left}
  td{padding:10px 14px;font-size:12px;border-top:1px solid rgba(255,255,255,.05);vertical-align:middle}
  code{background:rgba(255,255,255,.07);padding:2px 7px;border-radius:5px;font-family:monospace;font-size:11px;letter-spacing:.3px}
  tr.expired td{opacity:.45}
  tr:hover td{background:rgba(255,255,255,.03)}
  .del-btn{background:rgba(248,113,113,.1);border:1px solid rgba(248,113,113,.2);color:#f87171;padding:4px 10px;border-radius:7px;cursor:pointer;font-size:11px;font-weight:600;transition:background .2s}
  .del-btn:hover{background:rgba(248,113,113,.22)}
  .badge{display:inline-block;padding:2px 8px;border-radius:20px;font-size:10px;font-weight:700}
  .badge.active{background:rgba(0,230,118,.12);color:#00e676;border:1px solid rgba(0,230,118,.2)}
  .badge.exp{background:rgba(248,113,113,.08);color:#f87171;border:1px solid rgba(248,113,113,.15)}
  #msg{padding:8px 14px;border-radius:8px;font-size:12px;display:none;margin-bottom:12px}
  #msg.ok{background:rgba(0,230,118,.1);color:#00e676;border:1px solid rgba(0,230,118,.2)}
  #msg.err{background:rgba(248,113,113,.1);color:#f87171;border:1px solid rgba(248,113,113,.2)}
</style>
</head>
<body>
<div class="hd">
  <h1>⚙️ WynDev Admin Panel</h1>
  <p>Quản lý key kích hoạt • ${new Date().toLocaleString("vi-VN")}</p>
</div>
<div class="main">
  <div class="stats">
    <div class="stat"><div class="stat-n">${active.length}</div><div class="stat-l">Key đang hoạt động</div></div>
    <div class="stat"><div class="stat-n">${expired.length}</div><div class="stat-l">Key đã hết hạn</div></div>
    <div class="stat"><div class="stat-n">${keys.length}</div><div class="stat-l">Tổng cộng</div></div>
    <div class="stat"><div class="stat-n">${dictLoaded ? "✅" : "❌"}</div><div class="stat-l">Dictionary</div></div>
  </div>

  <div id="msg"></div>

  <div class="actions">
    <button class="btn primary" onclick="createKey('${token}')">+ Tạo Key Mới</button>
    <button class="btn danger" onclick="purgeExpired('${token}')">🗑 Xóa Key Hết Hạn</button>
    <span class="filter-label">Total: ${keys.length} keys</span>
  </div>

  <table>
    <thead>
      <tr>
        <th>Key</th>
        <th>Trạng thái</th>
        <th>Thiết bị</th>
        <th>Hết hạn</th>
        <th>Telegram</th>
        <th>Hành động</th>
      </tr>
    </thead>
    <tbody>
      ${keys.sort((a, b) => b.createdAt - a.createdAt).map(rowHtml).join("")}
    </tbody>
  </table>
</div>

<script>
const token = '${token}';
function showMsg(text, ok) {
  const el = document.getElementById('msg');
  el.textContent = text;
  el.className = ok ? 'ok' : 'err';
  el.style.display = 'block';
  setTimeout(() => el.style.display = 'none', 3000);
}

async function createKey(tok) {
  const r = await fetch('/api/admin/create-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ adminToken: tok })
  });
  const d = await r.json();
  if (d.key) { showMsg('✅ Key: ' + d.key, true); setTimeout(() => location.reload(), 1500); }
  else showMsg('❌ ' + (d.error ?? 'Error'), false);
}

async function delKey(key, tok) {
  if (!confirm('Xóa key ' + key + '?')) return;
  const r = await fetch('/api/admin/delete-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ adminToken: tok, key })
  });
  const d = await r.json();
  if (d.ok) { showMsg('🗑 Đã xóa ' + key, true); setTimeout(() => location.reload(), 800); }
  else showMsg('❌ ' + (d.error ?? 'Error'), false);
}

async function purgeExpired(tok) {
  if (!confirm('Xóa tất cả key hết hạn?')) return;
  const r = await fetch('/api/admin/purge-expired', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ adminToken: tok })
  });
  const d = await r.json();
  showMsg('🗑 Đã xóa ' + (d.count ?? 0) + ' keys hết hạn', true);
  setTimeout(() => location.reload(), 1200);
}
</script>
</body>
</html>`;
}

// Landing page
function landingHtml(): string {
  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WynDev Tool — Lấy Key</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:#0e0e14;color:#f0f0f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
  .card{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.09);border-radius:24px;padding:40px 36px;max-width:420px;width:100%;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.7);backdrop-filter:blur(20px)}
  .logo{font-size:48px;margin-bottom:12px}
  h1{font-size:22px;font-weight:800;background:linear-gradient(90deg,#00e5ff,#7c4dff);-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;margin-bottom:6px}
  .sub{font-size:13px;color:rgba(255,255,255,.4);margin-bottom:28px}
  .steps{text-align:left;margin-bottom:28px;display:flex;flex-direction:column;gap:12px}
  .step{display:flex;align-items:flex-start;gap:12px;padding:12px 14px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07);border-radius:13px}
  .step-n{width:26px;height:26px;border-radius:50%;background:linear-gradient(135deg,#00e5ff,#7c4dff);color:#000;font-weight:800;font-size:12px;display:flex;align-items:center;justify-content:center;flex-shrink:0;margin-top:1px}
  .step-t{font-size:13px;color:#e0e7ff;font-weight:600;margin-bottom:2px}
  .step-d{font-size:11px;color:rgba(255,255,255,.4)}
  .tg-btn{display:flex;align-items:center;justify-content:center;gap:10px;background:linear-gradient(135deg,rgba(0,136,204,.3),rgba(0,136,204,.15));border:1px solid rgba(0,136,204,.4);color:#29b6f6;font-size:14px;font-weight:700;text-decoration:none;padding:14px 24px;border-radius:14px;transition:all .2s;margin-bottom:12px}
  .tg-btn:hover{background:linear-gradient(135deg,rgba(0,136,204,.45),rgba(0,136,204,.25));transform:translateY(-1px)}
  .ft{font-size:10px;color:rgba(255,255,255,.18);margin-top:16px}
</style>
</head>
<body>
<div class="card">
  <div class="logo">⚡</div>
  <h1>WynDev Tool</h1>
  <p class="sub">Tiện ích AI chơi game thông minh • @wynd2k</p>

  <div class="steps">
    <div class="step">
      <div class="step-n">1</div>
      <div>
        <div class="step-t">Tham gia nhóm Telegram</div>
        <div class="step-d">Nhấn nút bên dưới để vào nhóm WynDev Tool</div>
      </div>
    </div>
    <div class="step">
      <div class="step-n">2</div>
      <div>
        <div class="step-t">Gõ lệnh /getkey cho bot</div>
        <div class="step-d">Bot sẽ tạo key 24h miễn phí cho bạn ngay lập tức</div>
      </div>
    </div>
    <div class="step">
      <div class="step-n">3</div>
      <div>
        <div class="step-t">Dán key vào tiện ích</div>
        <div class="step-d">Mở WynDev Auto trong Chrome → nhập key → Kích hoạt</div>
      </div>
    </div>
  </div>

  <a class="tg-btn" href="https://t.me/wyndevtool" target="_blank">
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 0C5.37 0 0 5.37 0 12s5.37 12 12 12 12-5.37 12-12S18.63 0 12 0zm5.89 8.22l-2 9.44c-.15.7-.54.87-1.1.54l-3.05-2.25-1.47 1.41c-.16.16-.3.3-.61.3l.22-3.1 5.65-5.1c.25-.22-.05-.34-.38-.12L7.28 13.96l-3-.94c-.65-.2-.67-.65.14-.97l11.72-4.52c.54-.2 1.02.13.75.69z"/></svg>
    Vào nhóm @wyndevtool
  </a>

  <div class="ft">WynDev Tool • Key hợp lệ 24h • 1 thiết bị/key</div>
</div>
</body>
</html>`;
}

// ──────────────────────────────────────────────────────────────────────────
// MAIN REQUEST HANDLER
// ──────────────────────────────────────────────────────────────────────────
async function handler(req: Request): Promise<Response> {
  const url    = new URL(req.url);
  const path   = url.pathname;
  const method = req.method;

  // CORS preflight
  if (method === "OPTIONS") {
    const h = new Headers();
    cors(h);
    return new Response(null, { status: 204, headers: h });
  }

  // ── Landing page ────────────────────────────────────────────────────────
  if (method === "GET" && path === "/") {
    return htmlResp(landingHtml());
  }

  // ── Admin UI ─────────────────────────────────────────────────────────────
  if (method === "GET" && path === "/admin") {
    const token = url.searchParams.get("token");
    if (token !== ADMIN_TOKEN) return new Response("Unauthorized", { status: 401 });
    return htmlResp(await buildAdminHtml(token));
  }

  // ── Telegram Webhook ────────────────────────────────────────────────────
  if (method === "POST" && path === "/telegram-webhook") {
    try {
      const body = await req.json() as Record<string, unknown>;
      await handleTelegram(body);
    } catch { /* ignore */ }
    return new Response("ok");
  }

  // ── API: Validate Key ───────────────────────────────────────────────────
  if (method === "POST" && path === "/api/validate-key") {
    const { key, deviceId } = await req.json() as { key?: string; deviceId?: string };
    if (!key || !deviceId) return jsonResp({ valid: false, error: "Missing key or deviceId" }, 400);
    const ip = getClientIp(req);
    const result = await validateKey(key.toUpperCase(), deviceId, ip);
    return jsonResp(result, result.valid ? 200 : 403);
  }

  // ── API: Noitu Suggest ──────────────────────────────────────────────────
  if (method === "POST" && path === "/api/noitu/suggest") {
    const { key, deviceId, lastSyllable, usedWords, invalidWords, handicapMode } =
      await req.json() as Record<string, unknown>;
    if (!key || !deviceId) return jsonResp({ error: "Missing key or deviceId" }, 400);

    const ip      = getClientIp(req);
    const valRes  = await validateKey((key as string).toUpperCase(), deviceId as string, ip);
    if (!valRes.valid) return jsonResp({ error: valRes.error }, 403);

    if (!dictLoaded) return jsonResp({ error: "Dictionary not loaded on server" }, 503);
    const result = suggestLocal(
      (lastSyllable as string) ?? "",
      (usedWords as string[]) ?? [],
      (invalidWords as string[]) ?? [],
      !!(handicapMode),
    );
    if (!result) return jsonResp({ error: `No word found for "${lastSyllable}"` }, 404);
    return jsonResp(result);
  }

  // ── API: VTV Solve ──────────────────────────────────────────────────────
  if (method === "POST" && path === "/api/noitu/vtv-solve") {
    const { key, deviceId, scrambled } = await req.json() as Record<string, unknown>;
    if (!key || !deviceId) return jsonResp({ error: "Missing key or deviceId" }, 400);

    const ip     = getClientIp(req);
    const valRes = await validateKey((key as string).toUpperCase(), deviceId as string, ip);
    if (!valRes.valid) return jsonResp({ error: valRes.error }, 403);

    const answers = solveVtvAll((scrambled as string) ?? "");
    if (answers.length === 0) return jsonResp({ answers: [], error: "No match found" }, 404);
    return jsonResp({ answers });
  }

  // ── API: Caro Best Move ─────────────────────────────────────────────────
  if (method === "POST" && path === "/api/caro/best-move") {
    const { key, deviceId, board, mySymbol } = await req.json() as Record<string, unknown>;
    if (!key || !deviceId) return jsonResp({ error: "Missing key or deviceId" }, 400);

    const ip     = getClientIp(req);
    const valRes = await validateKey((key as string).toUpperCase(), deviceId as string, ip);
    if (!valRes.valid) return jsonResp({ error: valRes.error }, 403);

    const move = caroBestMove(board as (string|null)[][], (mySymbol as string) ?? "X");
    if (!move) return jsonResp({ error: "No valid move" }, 404);
    return jsonResp(move);
  }

  // ── API: Admin Create Key ────────────────────────────────────────────────
  if (method === "POST" && path === "/api/admin/create-key") {
    const { adminToken } = await req.json() as { adminToken?: string };
    if (adminToken !== ADMIN_TOKEN) return jsonResp({ error: "Unauthorized" }, 401);
    const rec = await createKey();
    return jsonResp({ key: rec.key, expiresAt: rec.expiresAt });
  }

  // ── API: Admin Delete Key ────────────────────────────────────────────────
  if (method === "POST" && path === "/api/admin/delete-key") {
    const { adminToken, key } = await req.json() as { adminToken?: string; key?: string };
    if (adminToken !== ADMIN_TOKEN) return jsonResp({ error: "Unauthorized" }, 401);
    if (!key) return jsonResp({ error: "Missing key" }, 400);
    await deleteKey(key.toUpperCase());
    return jsonResp({ ok: true });
  }

  // ── API: Admin Purge Expired ────────────────────────────────────────────
  if (method === "POST" && path === "/api/admin/purge-expired") {
    const { adminToken } = await req.json() as { adminToken?: string };
    if (adminToken !== ADMIN_TOKEN) return jsonResp({ error: "Unauthorized" }, 401);
    const keys = await listKeys();
    const now  = Date.now();
    let count  = 0;
    for (const k of keys) {
      if (k.expiresAt <= now) { await deleteKey(k.key); count++; }
    }
    return jsonResp({ ok: true, count });
  }

  return jsonResp({ error: "Not found" }, 404);
}

// ──────────────────────────────────────────────────────────────────────────
// STARTUP
// ──────────────────────────────────────────────────────────────────────────
await loadDictionary();

console.log("[WynDev] Server starting...");
console.log("[WynDev] Admin URL: /admin?token=" + ADMIN_TOKEN);

Deno.serve({ port: 8000 }, handler);
