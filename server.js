/**
 * Máy chủ trung gian AccessTrade cho Dasboard Fin (Node 18+, không dùng thư viện ngoài)
 *
 * Hướng dẫn chạy nhanh:
 * 1. Khởi chạy máy chủ:
 *      node server.js
 *    (Tuỳ chọn: đặt sẵn ACCESSTRADE_KEY="khoa_cua_ban" hoặc dán trực tiếp trong mục Cài đặt trên web)
 *    (Tuỳ chọn khi chạy thật: thêm ALLOWED_ORIGIN="https://ten-mien-cua-ban.com")
 * 2. Mở trình duyệt tại http://localhost:3000
 * 3. Vào Cài đặt -> dán Access Key -> chọn "Dữ liệu thật từ AccessTrade" -> bấm "Lưu và tải lại".
 */

"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { URL } = require("node:url");

function loadLocalEnvFile() {
  try {
    const envPath = path.join(__dirname, ".env");
    if (fs.existsSync(envPath)) {
      const raw = fs.readFileSync(envPath, "utf8");
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx > 0) {
          const k = trimmed.slice(0, eqIdx).trim();
          let v = trimmed.slice(eqIdx + 1).trim();
          if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
            v = v.slice(1, -1);
          }
          if (process.env[k] === undefined) {
            process.env[k] = v;
          }
        }
      }
    }
  } catch (_e) { }
}
loadLocalEnvFile();

const SUPABASE_URL = (
  process.env.SUPABASE_URL !== undefined
    ? process.env.SUPABASE_URL
    : "https://qdsmiptuqkrnyfynnoxu.supabase.co"
).trim().replace(/\/+$/, "");
const SUPABASE_KEY = (
  process.env.SUPABASE_KEY !== undefined
    ? process.env.SUPABASE_KEY
    : "sb_publishable_NExQDC6cWPJXoxwHEm4Jug_zbYZA5rD"
).trim();
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

const ENV_ACCESSTRADE_KEY = (process.env.ACCESSTRADE_KEY || "").trim();
const ADMIN_SECRET = (process.env.ADMIN_SECRET || "").trim();
const SYNC_SECRET = (process.env.SYNC_SECRET || "").trim();
const CRON_SECRET = (process.env.CRON_SECRET || "").trim();
const SYNC_PACE_MS = process.env.SYNC_PACE_MS !== undefined ? Math.max(0, Number(process.env.SYNC_PACE_MS) || 0) : 7000;
const SYNC_RETRY_DELAYS_MS = process.env.SYNC_TEST_FAST === "1" ? [20, 40, 80] : [2000, 4000, 8000];
const ALLOWED_ORIGIN = (process.env.ALLOWED_ORIGIN || "*").trim() || "*";
const PORT = Number(process.env.PORT) || 3000;
const AT_BASE = (process.env.AT_BASE || "https://api.accesstrade.vn").trim().replace(/\/+$/, "");

const CACHE_TTL_MS = 60 * 1000;
const MAX_CACHE_ENTRIES = 50;
const PAGE_LIMIT = 100;
const MAX_PAGES = 20;
const UPSTREAM_TIMEOUT_MS = 15000;
const SHORTENER_TEST_BASE = (process.env.SHORTENER_TEST_BASE || "").trim().replace(/\/+$/, "");
const ISGD_API_BASE = (process.env.ISGD_API_BASE || "https://is.gd").trim().replace(/\/+$/, "");
const TINYURL_API_BASE = (process.env.TINYURL_API_BASE || "https://tinyurl.com").trim().replace(/\/+$/, "");
const MAX_SHORTENER_HOPS = 5;
const ALLOWED_SHORTENER_HOSTS = new Set([
  "shorten.asia",
  "www.shorten.asia",
  "rutgon.me",
  "s.isclix.com",
  "shorten.accesstrade.vn",
  "shorten.dev.accesstrade.me",
  "is.gd",
  "www.is.gd",
  "tinyurl.com",
  "www.tinyurl.com"
]);

function isAccessTradeTrackingHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase();
  return (
    host === "go.isclix.com" ||
    host.endsWith(".isclix.com") ||
    host === "click.accesstrade.vn" ||
    host === "tracking.accesstrade.vn" ||
    host.endsWith(".accesstrade.me")
  );
}

try {
  const parsedBase = new URL(AT_BASE);
  if (parsedBase.protocol !== "https:" && parsedBase.protocol !== "http:") {
    throw new Error("Protocol không hợp lệ");
  }
} catch (_err) {
  console.error("[LỖI KHỞI ĐỘNG] Biến AT_BASE không phải URL hợp lệ.");
  process.exit(1);
}

const INDEX_HTML_PATH = path.join(__dirname, "index.html");
const CTV_VIEW_HTML_PATH = path.join(__dirname, "ctv-view.html");
const TL_VIEW_HTML_PATH = path.join(__dirname, "tl-view.html");
const BRIDGE_STATE_PATH = process.env.VERCEL
  ? path.join("/tmp", ".ctv-bridge-state.json")
  : path.join(__dirname, ".ctv-bridge-state.json");
const cache = new Map();
const inFlight = new Map();
const viewRateMap = new Map();

const DEFAULT_AT_RATES = { low: 2.45, medium: 1.93, high: 1.58 };
const DEFAULT_CTV_RATES = { low: 1.8, medium: 1.28, high: 1.0 };
const DEFAULT_PROJECT_POLICIES = {
  vietcredit: {
    atRates: { ...DEFAULT_AT_RATES },
    ctvRates: { ...DEFAULT_CTV_RATES }
  },
  tnex: { atRate: 2.5, ctvRate: 2.0 },
  other: { atRate: 2.5, ctvRate: 2.0 }
};

function sanitizeProjectPoliciesServer(rawPolicies, fallbackAtRates, fallbackCtvRates) {
  const atFb = fallbackAtRates && typeof fallbackAtRates === "object" ? fallbackAtRates : DEFAULT_AT_RATES;
  const ctvFb = fallbackCtvRates && typeof fallbackCtvRates === "object" ? fallbackCtvRates : DEFAULT_CTV_RATES;
  const out = {
    vietcredit: {
      atRates: {
        low: Number(atFb.low) > 0 ? Number(atFb.low) : DEFAULT_AT_RATES.low,
        medium: Number(atFb.medium) > 0 ? Number(atFb.medium) : DEFAULT_AT_RATES.medium,
        high: Number(atFb.high) > 0 ? Number(atFb.high) : DEFAULT_AT_RATES.high
      },
      ctvRates: {
        low: Number(ctvFb.low) >= 0 ? Number(ctvFb.low) : DEFAULT_CTV_RATES.low,
        medium: Number(ctvFb.medium) >= 0 ? Number(ctvFb.medium) : DEFAULT_CTV_RATES.medium,
        high: Number(ctvFb.high) >= 0 ? Number(ctvFb.high) : DEFAULT_CTV_RATES.high
      }
    },
    tnex: { ...DEFAULT_PROJECT_POLICIES.tnex },
    other: { ...DEFAULT_PROJECT_POLICIES.other }
  };
  if (rawPolicies && typeof rawPolicies === "object") {
    if (rawPolicies.vietcredit && typeof rawPolicies.vietcredit === "object") {
      const vcAt = rawPolicies.vietcredit.atRates || {};
      const vcCtv = rawPolicies.vietcredit.ctvRates || {};
      for (const lv of ["low", "medium", "high"]) {
        if (Number(vcAt[lv]) > 0) out.vietcredit.atRates[lv] = Number(vcAt[lv]);
        if (Number(vcCtv[lv]) >= 0 && vcCtv[lv] !== "" && vcCtv[lv] != null) out.vietcredit.ctvRates[lv] = Number(vcCtv[lv]);
      }
    }
    if (rawPolicies.tnex && typeof rawPolicies.tnex === "object") {
      if (Number(rawPolicies.tnex.atRate) > 0) out.tnex.atRate = Number(rawPolicies.tnex.atRate);
      if (Number(rawPolicies.tnex.ctvRate) >= 0 && rawPolicies.tnex.ctvRate !== "" && rawPolicies.tnex.ctvRate != null) {
        out.tnex.ctvRate = Number(rawPolicies.tnex.ctvRate);
      }
    }
    if (rawPolicies.other && typeof rawPolicies.other === "object") {
      if (Number(rawPolicies.other.atRate) > 0) out.other.atRate = Number(rawPolicies.other.atRate);
      if (Number(rawPolicies.other.ctvRate) >= 0 && rawPolicies.other.ctvRate !== "" && rawPolicies.other.ctvRate != null) {
        out.other.ctvRate = Number(rawPolicies.other.ctvRate);
      }
    }
  }
  return out;
}
const DEFAULT_TL_COMMISSION_POLICY = {
  vietcredit: { low: 0, medium: 0, high: 0 },
  tnex: 0,
  other: 0
};

function sanitizeTlCommissionPolicy(rawTlComm, projectPolicies) {
  const pp = projectPolicies || sanitizeProjectPoliciesServer(null, DEFAULT_AT_RATES, DEFAULT_CTV_RATES);
  const src = rawTlComm && typeof rawTlComm === "object" ? rawTlComm : {};
  const vcSrc = src.vietcredit && typeof src.vietcredit === "object" ? src.vietcredit : {};
  const clampRate = (val, atRate, ctvRate) => {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return 0;
    const maxAllowed = Math.max(0, Number((Number(atRate || 0) - Number(ctvRate || 0)).toFixed(4)));
    return Math.min(num, maxAllowed);
  };
  return {
    vietcredit: {
      low: clampRate(vcSrc.low, pp.vietcredit.atRates.low, pp.vietcredit.ctvRates.low),
      medium: clampRate(vcSrc.medium, pp.vietcredit.atRates.medium, pp.vietcredit.ctvRates.medium),
      high: clampRate(vcSrc.high, pp.vietcredit.atRates.high, pp.vietcredit.ctvRates.high)
    },
    tnex: clampRate(src.tnex, pp.tnex.atRate, pp.tnex.ctvRate),
    other: clampRate(src.other, pp.other.atRate, pp.other.ctvRate)
  };
}

function validateTlCommissionNotExceedingBase(rawTlComm, projectPolicies) {
  if (!rawTlComm || typeof rawTlComm !== "object") return { ok: true };
  const pp = projectPolicies || sanitizeProjectPoliciesServer(null, DEFAULT_AT_RATES, DEFAULT_CTV_RATES);
  const vcSrc = rawTlComm.vietcredit && typeof rawTlComm.vietcredit === "object" ? rawTlComm.vietcredit : {};
  const checks = [
    { label: "VietCredit (Low)", ctv: pp.vietcredit.ctvRates.low, tl: Number(vcSrc.low || 0), at: pp.vietcredit.atRates.low },
    { label: "VietCredit (Medium)", ctv: pp.vietcredit.ctvRates.medium, tl: Number(vcSrc.medium || 0), at: pp.vietcredit.atRates.medium },
    { label: "VietCredit (High)", ctv: pp.vietcredit.ctvRates.high, tl: Number(vcSrc.high || 0), at: pp.vietcredit.atRates.high },
    { label: "TNEX", ctv: pp.tnex.ctvRate, tl: Number(rawTlComm.tnex || 0), at: pp.tnex.atRate },
    { label: "Dự án khác / VPBank", ctv: pp.other.ctvRate, tl: Number(rawTlComm.other || 0), at: pp.other.atRate }
  ];
  for (const c of checks) {
    if (!Number.isFinite(c.tl) || c.tl < 0) {
      return { ok: false, error: `Mức hoa hồng Team Lead cho ${c.label} không hợp lệ.` };
    }
    if (c.ctv + c.tl > c.at + 1e-6) {
      return {
        ok: false,
        error: `Tổng hoa hồng CTV (${c.ctv}%) + Team Lead (${c.tl}%) của ${c.label} vượt quá hoa hồng gốc (${c.at}%).`
      };
    }
  }
  return { ok: true };
}

function hashTlPassword(plain) {
  const pwd = String(plain || "");
  if (pwd.length < 4) return "";
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(pwd, salt, 32).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

function verifyTlPassword(plain, storedHash) {
  const pwd = String(plain || "");
  const stored = String(storedHash || "");
  if (!pwd || !stored) return false;
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  try {
    const derived = crypto.scryptSync(pwd, parts[1], 32);
    const expected = Buffer.from(parts[2], "hex");
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch (_e) {
    return false;
  }
}

function generateTeamLeadViewCode(usedSet) {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  for (let attempt = 0; attempt < 100; attempt++) {
    const bytes = crypto.randomBytes(24);
    let token = "";
    for (let i = 0; i < 24; i++) token += alphabet[bytes[i] % alphabet.length];
    if (!usedSet || !usedSet.has(token)) {
      if (usedSet) usedSet.add(token);
      return token;
    }
  }
  return crypto.randomBytes(12).toString("hex");
}

function generateServerCtvRef(usedSet) {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  for (let attempt = 0; attempt < 200; attempt++) {
    const bytes = crypto.randomBytes(8);
    let token = "";
    for (let i = 0; i < 8; i++) token += alphabet[bytes[i] % alphabet.length];
    if (!usedSet || !usedSet.has(token)) {
      if (usedSet) usedSet.add(token);
      return token;
    }
  }
  return crypto.randomBytes(4).toString("hex");
}

function sanitizeTeamLeadsList(rawList, prevList) {
  const prevById = new Map();
  const usedViewCodes = new Set();
  if (Array.isArray(prevList)) {
    for (const p of prevList) {
      if (p && p.id) prevById.set(String(p.id), p);
      if (p && p.viewCode) usedViewCodes.add(String(p.viewCode).toLowerCase());
    }
  }
  if (!Array.isArray(rawList)) {
    return Array.isArray(prevList) ? prevList : [];
  }
  const clean = [];
  const seenIds = new Set();
  for (const item of rawList.slice(0, 50)) {
    if (!item || typeof item !== "object") continue;
    const rawId = typeof item.id === "string" && item.id.trim() ? item.id.trim().slice(0, 48) : ("tl_" + crypto.randomBytes(4).toString("hex"));
    if (seenIds.has(rawId)) continue;
    seenIds.add(rawId);
    const prev = prevById.get(rawId) || null;
    const code = typeof item.code === "string" && item.code.trim()
      ? item.code.trim().toUpperCase().slice(0, 16)
      : (prev && prev.code ? prev.code : ("TL0" + (clean.length + 1)));
    const name = typeof item.name === "string" && item.name.trim()
      ? item.name.trim().slice(0, 60)
      : (prev && prev.name ? prev.name : code);
    let viewCode = typeof item.viewCode === "string" && /^[a-z0-9]{12,40}$/i.test(item.viewCode.trim())
      ? item.viewCode.trim().toLowerCase()
      : (prev && prev.viewCode ? prev.viewCode : generateTeamLeadViewCode(usedViewCodes));
    usedViewCodes.add(viewCode);

    let passwordHash = (prev && prev.passwordHash) || (typeof item.passwordHash === "string" && item.passwordHash.startsWith("scrypt$") ? item.passwordHash : "");
    if (typeof item.password === "string" && item.password.trim().length >= 4) {
      passwordHash = hashTlPassword(item.password.trim());
    }

    const maxCtvNum = Number(item.maxCtv);
    const maxCtv = Number.isFinite(maxCtvNum) && maxCtvNum >= 1 && maxCtvNum <= 100 ? Math.round(maxCtvNum) : 15;

    clean.push({
      id: rawId,
      code,
      name,
      viewCode,
      passwordHash,
      active: item.active !== false,
      canCreateCtv: item.canCreateCtv === true,
      maxCtv,
      createdAt: (prev && prev.createdAt) || (typeof item.createdAt === "string" && item.createdAt ? item.createdAt : new Date().toISOString())
    });
  }
  return clean;
}

function stripTeamLeadSecretsForAdmin(list) {
  if (!Array.isArray(list)) return [];
  return list.map((tl) => ({
    id: tl.id,
    code: tl.code,
    name: tl.name,
    viewCode: tl.viewCode,
    hasPassword: Boolean(tl.passwordHash),
    active: tl.active !== false,
    canCreateCtv: tl.canCreateCtv === true,
    maxCtv: Number(tl.maxCtv) > 0 ? Number(tl.maxCtv) : 15,
    createdAt: tl.createdAt || ""
  }));
}

function computeNextSuggestedAaCode(ctvList) {
  const usedNums = new Set();
  let maxNum = 0;
  if (Array.isArray(ctvList)) {
    for (const c of ctvList) {
      if (!c || !c.name) continue;
      const m = String(c.name).trim().toUpperCase().match(/^AA(\d{3})$/);
      if (m) {
        const n = Number(m[1]);
        usedNums.add(n);
        if (n > maxNum) maxNum = n;
      }
    }
  }
  let candidate = maxNum + 1;
  if (candidate > 999) {
    candidate = 1;
    while (candidate <= 999 && usedNums.has(candidate)) candidate++;
  } else {
    while (candidate <= 999 && usedNums.has(candidate)) candidate++;
  }
  if (candidate > 999) return "";
  return "AA" + String(candidate).padStart(3, "0");
}

function computeOrderCommissionsWithTlCap(
  lead,
  status,
  leadProjectKey,
  projectPolicies,
  tlCommission,
  leadRisks,
  defaultRisk,
  hasExplicitProjectPolicies
) {
  let ctvComm = 0;
  let tlComm = 0;
  let effectiveRiskKey = "";
  const manualOrApiRisk =
    normalizeRiskTier(leadRisks[lead.conversionId]) ||
    normalizeRiskTier(lead.apiRiskLevel);

  let atRate = 0;
  let ctvRate = 0;
  let tlRate = 0;

  if (leadProjectKey === "tnex") {
    atRate = Number(projectPolicies.tnex.atRate) > 0 ? Number(projectPolicies.tnex.atRate) : DEFAULT_PROJECT_POLICIES.tnex.atRate;
    ctvRate = Number(projectPolicies.tnex.ctvRate) >= 0 ? Number(projectPolicies.tnex.ctvRate) : DEFAULT_PROJECT_POLICIES.tnex.ctvRate;
    tlRate = Number(tlCommission && tlCommission.tnex) > 0 ? Number(tlCommission.tnex) : 0;
  } else if (leadProjectKey === "vpbank" || (!leadProjectKey && hasExplicitProjectPolicies && !manualOrApiRisk)) {
    atRate = Number(projectPolicies.other.atRate) > 0 ? Number(projectPolicies.other.atRate) : DEFAULT_PROJECT_POLICIES.other.atRate;
    ctvRate = Number(projectPolicies.other.ctvRate) >= 0 ? Number(projectPolicies.other.ctvRate) : DEFAULT_PROJECT_POLICIES.other.ctvRate;
    tlRate = Number(tlCommission && tlCommission.other) > 0 ? Number(tlCommission.other) : 0;
  } else {
    effectiveRiskKey =
      manualOrApiRisk ||
      normalizeRiskTier(lead.categoryId) ||
      defaultRisk;
    atRate = Number(projectPolicies.vietcredit.atRates[effectiveRiskKey]) > 0
      ? Number(projectPolicies.vietcredit.atRates[effectiveRiskKey])
      : DEFAULT_AT_RATES[effectiveRiskKey];
    ctvRate = Number(projectPolicies.vietcredit.ctvRates[effectiveRiskKey]) >= 0
      ? Number(projectPolicies.vietcredit.ctvRates[effectiveRiskKey])
      : DEFAULT_CTV_RATES[effectiveRiskKey];
    tlRate = Number(tlCommission && tlCommission.vietcredit && tlCommission.vietcredit[effectiveRiskKey]) > 0
      ? Number(tlCommission.vietcredit[effectiveRiskKey])
      : 0;
  }

  if (status !== "cancelled") {
    const orderValNum = Number(lead.orderValue);
    const rawPubComm = Math.max(0, Math.round(Number(lead.commission) || 0));
    const hasOrderVal = Number.isFinite(orderValNum) && orderValNum > 0;

    const rawCtvCalc = hasOrderVal
      ? Math.round(orderValNum * (ctvRate / 100))
      : Math.round(rawPubComm * (ctvRate / (atRate || 1)));
    const rawTlCalc = tlRate > 0
      ? (hasOrderVal
        ? Math.round(orderValNum * (tlRate / 100))
        : Math.round(rawPubComm * (tlRate / (atRate || 1))))
      : 0;

    // Hoa hồng gốc tối đa G của đơn để khóa cứng: ctvComm + tlComm <= G
    const baseCapG = rawPubComm > 0
      ? rawPubComm
      : (hasOrderVal ? Math.round(orderValNum * (atRate / 100)) : 0);

    ctvComm = baseCapG > 0 ? Math.min(Math.max(0, rawCtvCalc), baseCapG) : Math.max(0, rawCtvCalc);
    const remainingForTl = Math.max(0, baseCapG - ctvComm);
    tlComm = Math.min(Math.max(0, rawTlCalc), remainingForTl);
  }

  return { ctvComm, tlComm, effectiveRiskKey };
}

function sanitizeCtvRateOverridesServer(rawMap, projectPolicies) {
  const clean = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return clean;
  const pp = projectPolicies || sanitizeProjectPoliciesServer(null, DEFAULT_AT_RATES, DEFAULT_CTV_RATES);
  const parseOptRate = (val, maxAt) => {
    if (val === "" || val === null || val === undefined) return null;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.min(n, Math.max(0, Number(maxAt || 0)));
  };
  for (const rawRef of Object.keys(rawMap)) {
    const refKey = String(rawRef || "").trim().toLowerCase();
    if (!/^[a-z0-9]{4,20}$/.test(refKey)) continue;
    const entry = rawMap[rawRef];
    if (!entry || typeof entry !== "object" || entry.enabled !== true) continue;
    const vc = entry.vietcredit && typeof entry.vietcredit === "object" ? entry.vietcredit : {};
    const low = parseOptRate(vc.low, pp.vietcredit.atRates.low);
    const medium = parseOptRate(vc.medium, pp.vietcredit.atRates.medium);
    const high = parseOptRate(vc.high, pp.vietcredit.atRates.high);
    const tnex = parseOptRate(entry.tnex, pp.tnex.atRate);
    const other = parseOptRate(entry.other, pp.other.atRate);
    if (low === null && medium === null && high === null && tnex === null && other === null) continue;
    clean[refKey] = {
      enabled: true,
      vietcredit: { low, medium, high },
      tnex,
      other
    };
  }
  return clean;
}

function validateCtvRateOverridesNotExceedingBase(rawMap, projectPolicies) {
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return { ok: true };
  const pp = projectPolicies || sanitizeProjectPoliciesServer(null, DEFAULT_AT_RATES, DEFAULT_CTV_RATES);
  for (const rawRef of Object.keys(rawMap)) {
    const entry = rawMap[rawRef];
    if (!entry || typeof entry !== "object" || entry.enabled !== true) continue;
    const vc = entry.vietcredit && typeof entry.vietcredit === "object" ? entry.vietcredit : {};
    const checks = [
      { label: "VietCredit (Low)", val: vc.low, at: pp.vietcredit.atRates.low },
      { label: "VietCredit (Medium)", val: vc.medium, at: pp.vietcredit.atRates.medium },
      { label: "VietCredit (High)", val: vc.high, at: pp.vietcredit.atRates.high },
      { label: "TNEX", val: entry.tnex, at: pp.tnex.atRate },
      { label: "Dự án khác / VPBank", val: entry.other, at: pp.other.atRate }
    ];
    for (const c of checks) {
      if (c.val === "" || c.val === null || c.val === undefined) continue;
      const num = Number(c.val);
      if (!Number.isFinite(num) || num < 0) {
        return { ok: false, error: `Tỷ lệ riêng của CTV (${rawRef}) cho ${c.label} không hợp lệ.` };
      }
      if (num > c.at + 1e-6) {
        return {
          ok: false,
          error: `Tỷ lệ riêng của CTV (${rawRef}) cho ${c.label} (${num}%) vượt quá hoa hồng gốc (${c.at}%).`
        };
      }
    }
  }
  return { ok: true };
}

function resolveEffectiveProjectPoliciesForCtv(projectPolicies, ctvRateOverrides, ctvRef) {
  const base = projectPolicies || sanitizeProjectPoliciesServer(null, DEFAULT_AT_RATES, DEFAULT_CTV_RATES);
  const refKey = String(ctvRef || "").trim().toLowerCase();
  const ov = refKey && ctvRateOverrides && typeof ctvRateOverrides === "object" ? ctvRateOverrides[refKey] : null;
  if (!ov || ov.enabled !== true) return base;
  const vcOv = ov.vietcredit && typeof ov.vietcredit === "object" ? ov.vietcredit : {};
  const pick = (v, fb) => (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : fb);
  return {
    vietcredit: {
      atRates: { ...base.vietcredit.atRates },
      ctvRates: {
        low: pick(vcOv.low, base.vietcredit.ctvRates.low),
        medium: pick(vcOv.medium, base.vietcredit.ctvRates.medium),
        high: pick(vcOv.high, base.vietcredit.ctvRates.high)
      }
    },
    tnex: {
      atRate: base.tnex.atRate,
      ctvRate: pick(ov.tnex, base.tnex.ctvRate)
    },
    other: {
      atRate: base.other.atRate,
      ctvRate: pick(ov.other, base.other.ctvRate)
    }
  };
}

const DEFAULT_PROJECT_NOTE =
  "Đối soát và thanh toán vào ngày 18 và 25 hằng tháng, mốc có thể khác theo chiến dịch";

let bridgeRuntimeKey = "";
let bridgeState = {
  mode: "real",
  ctvList: [],
  teamLeads: [],
  ctvLinkConfig: {
    publisher: "",
    campaign: "",
    targetUrl: "",
    baseSalesLink: "",
    viewBase: "",
    salesLinkMode: "short_auto",
    trackClicks: true,
    defaultProject: "vietcredit",
    projects: {}
  },
  ctvShortLinks: {},
  legacyViews: {},
  clickStats: {},
  policy: {
    ownerName: "Dasboard Fin",
    ctvField: "sub2",
    defaultRisk: "high",
    atRates: { ...DEFAULT_AT_RATES },
    ctvRates: { ...DEFAULT_CTV_RATES },
    projectPolicies: sanitizeProjectPoliciesServer(null, DEFAULT_AT_RATES, DEFAULT_CTV_RATES),
    tlCommission: { ...DEFAULT_TL_COMMISSION_POLICY, vietcredit: { ...DEFAULT_TL_COMMISSION_POLICY.vietcredit } },
    ctvRateOverrides: {},
    leadRisks: {},
    leadCtvMap: {}
  },
  syncedLeads: []
};

function sanitizeCampaignHistoryServer(rawHistory, currentCampaign) {
  const seen = new Set();
  const list = [];
  const pushVal = (v) => {
    const s = typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
    if (!s || s.length > 60 || seen.has(s)) return;
    seen.add(s);
    list.push(s);
  };
  if (Array.isArray(rawHistory)) {
    for (const h of rawHistory) pushVal(h);
  }
  pushVal(currentCampaign);
  return list.slice(-20);
}

function sanitizeProjectsMap(raw) {
  const clean = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean;
  for (const k of Object.keys(raw)) {
    const key = String(k || "").trim().toLowerCase();
    if (!/^[a-z0-9_-]{2,30}$/.test(key)) continue;
    const item = raw[k];
    if (!item || typeof item !== "object") continue;
    const camp = typeof item.campaign === "string" ? item.campaign.trim() : "";
    clean[key] = {
      id: key,
      name: String(item.name || "").slice(0, 80),
      tag: String(item.tag || "").slice(0, 40),
      desc: String(item.desc || "").slice(0, 200),
      baseSalesLink: typeof item.baseSalesLink === "string" ? item.baseSalesLink.trim() : "",
      sampleLink: typeof item.sampleLink === "string" ? item.sampleLink.trim() : "",
      publisher: typeof item.publisher === "string" ? item.publisher.trim() : "",
      campaign: camp,
      campaignHistory: sanitizeCampaignHistoryServer(item.campaignHistory, camp),
      targetUrl: typeof item.targetUrl === "string" ? item.targetUrl.trim() : "",
      enabled: item.enabled !== false
    };
  }
  return clean;
}

function hasProjectConfigData(proj) {
  if (!proj || typeof proj !== "object") return false;
  return Boolean(
    (typeof proj.baseSalesLink === "string" && proj.baseSalesLink.trim()) ||
    (typeof proj.publisher === "string" && proj.publisher.trim()) ||
    (typeof proj.campaign === "string" && proj.campaign.trim()) ||
    (typeof proj.targetUrl === "string" && proj.targetUrl.trim()) ||
    (typeof proj.sampleLink === "string" && proj.sampleLink.trim())
  );
}

function mergeCtvLinkConfigs(baseCfg, incomingCfg, preserveExistingProjects = true) {
  const base = baseCfg && typeof baseCfg === "object" ? baseCfg : {};
  const inc = incomingCfg && typeof incomingCfg === "object" ? incomingCfg : {};
  const baseProjects = sanitizeProjectsMap(base.projects);
  const incProjects = sanitizeProjectsMap(inc.projects);
  const mergedProjects = { ...baseProjects };
  for (const key of Object.keys(incProjects)) {
    const incProj = incProjects[key];
    const baseProj = mergedProjects[key];
    if (preserveExistingProjects && baseProj && hasProjectConfigData(baseProj) && !hasProjectConfigData(incProj)) {
      continue;
    }
    const combinedHistory = sanitizeCampaignHistoryServer(
      [
        ...(Array.isArray(baseProj && baseProj.campaignHistory) ? baseProj.campaignHistory : []),
        ...(baseProj && baseProj.campaign ? [baseProj.campaign] : []),
        ...(Array.isArray(incProj.campaignHistory) ? incProj.campaignHistory : [])
      ],
      incProj.campaign
    );
    mergedProjects[key] = { ...incProj, campaignHistory: combinedHistory };
  }
  return {
    publisher: typeof inc.publisher === "string" ? inc.publisher.trim() : (typeof base.publisher === "string" ? base.publisher.trim() : ""),
    campaign: typeof inc.campaign === "string" ? inc.campaign.trim() : (typeof base.campaign === "string" ? base.campaign.trim() : ""),
    targetUrl: typeof inc.targetUrl === "string" ? inc.targetUrl.trim() : (typeof base.targetUrl === "string" ? base.targetUrl.trim() : ""),
    baseSalesLink: typeof inc.baseSalesLink === "string" ? inc.baseSalesLink.trim() : (typeof base.baseSalesLink === "string" ? base.baseSalesLink.trim() : ""),
    viewBase: typeof inc.viewBase === "string" ? inc.viewBase.trim().replace(/\/+$/, "") : (typeof base.viewBase === "string" ? base.viewBase.trim().replace(/\/+$/, "") : ""),
    salesLinkMode: typeof inc.salesLinkMode === "string" && inc.salesLinkMode.trim() ? inc.salesLinkMode.trim() : (base.salesLinkMode || "short_auto"),
    trackClicks: typeof inc.trackClicks === "boolean" ? inc.trackClicks : base.trackClicks !== false,
    defaultProject: typeof inc.defaultProject === "string" && inc.defaultProject.trim() ? inc.defaultProject.trim() : (base.defaultProject || "vietcredit"),
    projects: mergedProjects
  };
}

function sanitizeLegacyViewsMap(rawMap) {
  const clean = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return clean;
  for (const rawRef of Object.keys(rawMap)) {
    const refKey = String(rawRef || "").trim().toLowerCase();
    if (!/^[a-z0-9]{4,20}$/.test(refKey)) continue;
    const rawList = Array.isArray(rawMap[rawRef]) ? rawMap[rawRef] : [];
    const seen = new Set();
    const cleanCodes = [];
    for (const rawCode of rawList) {
      const code = String(rawCode || "").trim().toLowerCase();
      if (!/^[a-z0-9]{10,40}$/.test(code) || seen.has(code)) continue;
      seen.add(code);
      cleanCodes.push(code);
      if (cleanCodes.length >= 20) break;
    }
    if (cleanCodes.length > 0) {
      clean[refKey] = cleanCodes;
    }
  }
  return clean;
}

function mergeLegacyViewsMaps(baseMap, incomingMap) {
  const base = sanitizeLegacyViewsMap(baseMap);
  const inc = sanitizeLegacyViewsMap(incomingMap);
  const merged = {};
  const allRefs = new Set([...Object.keys(base), ...Object.keys(inc)]);
  for (const refKey of allRefs) {
    const combined = [];
    const seen = new Set();
    for (const code of [...(base[refKey] || []), ...(inc[refKey] || [])]) {
      if (!seen.has(code)) {
        seen.add(code);
        combined.push(code);
        if (combined.length >= 20) break;
      }
    }
    if (combined.length > 0) merged[refKey] = combined;
  }
  return merged;
}

function addLegacyViewCode(legacyMap, ref, viewCode) {
  const clean = sanitizeLegacyViewsMap(legacyMap);
  const refKey = String(ref || "").trim().toLowerCase();
  const code = String(viewCode || "").trim().toLowerCase();
  if (!/^[a-z0-9]{4,20}$/.test(refKey) || !/^[a-z0-9]{10,40}$/.test(code)) return clean;
  const existing = Array.isArray(clean[refKey]) ? clean[refKey] : [];
  if (!existing.includes(code)) {
    clean[refKey] = [code, ...existing].slice(0, 20);
  }
  return clean;
}

function isCodeInLegacyViews(ref, viewCodeLower, legacyMap) {
  if (!ref || !viewCodeLower || !legacyMap || typeof legacyMap !== "object") return false;
  const list = legacyMap[String(ref).trim().toLowerCase()];
  return Array.isArray(list) && list.includes(String(viewCodeLower).trim().toLowerCase());
}

function sanitizeShortLinksMap(rawMap) {
  const clean = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return clean;
  for (const k of Object.keys(rawMap)) {
    const key = String(k || "").trim();
    if (!key) continue;
    const item = rawMap[k];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const shortUrl = typeof item.shortUrl === "string" ? item.shortUrl.trim() : "";
    if (!/^https?:\/\/\S+/i.test(shortUrl)) continue;
    clean[key] = {
      shortUrl,
      fullUrl: typeof item.fullUrl === "string" ? item.fullUrl.trim() : "",
      provider: typeof item.provider === "string" ? item.provider.trim() : "",
      providerLabel: typeof item.providerLabel === "string" ? item.providerLabel.trim() : "Link rút gọn",
      createdAt: typeof item.createdAt === "string" ? item.createdAt : ""
    };
    if (item.forceUpdated === true) {
      clean[key].forceUpdated = true;
    }
  }
  return clean;
}

function stripForceFlagsFromShortLinks(rawMap) {
  const clean = sanitizeShortLinksMap(rawMap);
  for (const k of Object.keys(clean)) {
    delete clean[k].forceUpdated;
  }
  return clean;
}

function mergeShortLinksImmutable(baseMap, incomingMap) {
  const merged = sanitizeShortLinksMap(baseMap);
  const inc = sanitizeShortLinksMap(incomingMap);
  for (const k of Object.keys(inc)) {
    const cur = merged[k];
    const next = inc[k];
    if (!cur || !cur.shortUrl || next.forceUpdated === true) {
      merged[k] = { ...next };
      delete merged[k].forceUpdated;
    } else {
      merged[k] = {
        ...next,
        shortUrl: cur.shortUrl,
        provider: cur.provider || next.provider || "",
        providerLabel: cur.providerLabel || next.providerLabel || "Link rút gọn",
        createdAt: cur.createdAt || next.createdAt || ""
      };
      delete merged[k].forceUpdated;
    }
  }
  return stripForceFlagsFromShortLinks(merged);
}

function normalizeComparableShortTargetUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase();
    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    parsed.hash = "";
    return parsed.toString();
  } catch (_e) {
    return String(rawUrl || "").trim();
  }
}

function normalizeComparableShortUrlOnly(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    return (parsed.hostname.toLowerCase().replace(/^www\./, "") + parsed.pathname.replace(/\/+$/, "") + parsed.search);
  } catch (_e) {
    return String(rawUrl || "").trim().toLowerCase().replace(/\/+$/, "");
  }
}

function sanitizeClickStatsMap(rawMap) {
  const clean = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return clean;
  for (const ref of Object.keys(rawMap)) {
    if (!/^[a-z0-9]{4,20}$/i.test(ref)) continue;
    const entry = rawMap[ref];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const total = Math.max(0, Math.round(Number(entry.total) || 0));
    const byDay = {};
    if (entry.byDay && typeof entry.byDay === "object" && !Array.isArray(entry.byDay)) {
      const dayKeys = Object.keys(entry.byDay)
        .filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k))
        .sort()
        .slice(-45);
      for (const dk of dayKeys) {
        const cnt = Math.max(0, Math.round(Number(entry.byDay[dk]) || 0));
        if (cnt > 0) byDay[dk] = cnt;
      }
    }
    const lastClickAt = typeof entry.lastClickAt === "string" ? entry.lastClickAt : "";
    clean[ref] = { total, byDay, lastClickAt };
  }
  return clean;
}

function loadBridgeStateFromDisk() {
  try {
    if (!fs.existsSync(BRIDGE_STATE_PATH)) return;
    const raw = fs.readFileSync(BRIDGE_STATE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const parsedCfg =
        parsed.ctvLinkConfig && typeof parsed.ctvLinkConfig === "object"
          ? parsed.ctvLinkConfig
          : {};
      bridgeState = {
        ...bridgeState,
        ...parsed,
        ctvList: Array.isArray(parsed.ctvList) ? parsed.ctvList : [],
        teamLeads: sanitizeTeamLeadsList(parsed.teamLeads, bridgeState.teamLeads),
        ctvLinkConfig: {
          publisher: typeof parsedCfg.publisher === "string" ? parsedCfg.publisher.trim() : "",
          campaign: typeof parsedCfg.campaign === "string" ? parsedCfg.campaign.trim() : "",
          targetUrl: typeof parsedCfg.targetUrl === "string" ? parsedCfg.targetUrl.trim() : "",
          baseSalesLink:
            typeof parsedCfg.baseSalesLink === "string" ? parsedCfg.baseSalesLink.trim() : "",
          viewBase: typeof parsedCfg.viewBase === "string" ? parsedCfg.viewBase.trim() : "",
          salesLinkMode:
            typeof parsedCfg.salesLinkMode === "string" && parsedCfg.salesLinkMode.trim()
              ? parsedCfg.salesLinkMode.trim()
              : "short_auto",
          trackClicks: parsedCfg.trackClicks !== false,
          defaultProject:
            typeof parsedCfg.defaultProject === "string" && parsedCfg.defaultProject.trim()
              ? parsedCfg.defaultProject.trim()
              : "vietcredit",
          projects: sanitizeProjectsMap(parsedCfg.projects)
        },
        ctvShortLinks: stripForceFlagsFromShortLinks(parsed.ctvShortLinks),
        legacyViews: sanitizeLegacyViewsMap(parsed.legacyViews),
        clickStats: sanitizeClickStatsMap(parsed.clickStats),
        syncedLeads: Array.isArray(parsed.syncedLeads) ? parsed.syncedLeads : [],
        accessKey: typeof parsed.accessKey === "string" ? parsed.accessKey.trim() : ""
      };
      if (parsed.accessKey && !bridgeRuntimeKey) { bridgeRuntimeKey = parsed.accessKey.trim(); }
    }
  } catch (_err) {
    // Bỏ qua nếu file trạng thái cầu nối chưa tồn tại hoặc hỏng
  }
}

function saveBridgeStateToDisk() {
  try {
    const safeCopy = {
      mode: bridgeState.mode,
      ctvList: bridgeState.ctvList,
      teamLeads: bridgeState.teamLeads,
      ctvLinkConfig: bridgeState.ctvLinkConfig,
      ctvShortLinks: stripForceFlagsFromShortLinks(bridgeState.ctvShortLinks),
      legacyViews: sanitizeLegacyViewsMap(bridgeState.legacyViews),
      clickStats: sanitizeClickStatsMap(bridgeState.clickStats),
      policy: bridgeState.policy,
      accessKey: bridgeRuntimeKey || bridgeState.accessKey || "",
      syncedLeads: bridgeState.syncedLeads
    };
    fs.writeFileSync(BRIDGE_STATE_PATH, JSON.stringify(safeCopy), "utf8");
  } catch (_err) {
    // Bỏ qua nếu hệ thống file chỉ đọc
  }
}

loadBridgeStateFromDisk();

async function supabaseFetch(subPath, options = {}) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return null;
  const targetUrl = `${SUPABASE_URL}/rest/v1/${subPath.replace(/^\/+/, "")}`;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 4000) : null;
  try {
    const headers = {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    };
    const res = await fetch(targetUrl, {
      ...options,
      headers,
      signal: controller ? controller.signal : undefined
    });
    if (timer) clearTimeout(timer);
    return res;
  } catch (_e) {
    if (timer) clearTimeout(timer);
    return null;
  }
}

async function getCtvsFromSupabase() {
  try {
    const res = await supabaseFetch("ctvs?select=*");
    if (!res || !res.ok) return null;
    const rows = await res.json();
    if (!Array.isArray(rows)) return null;
    return rows.map((r) => ({
      id: String(r.id || r.ref),
      name: String(r.name || "").slice(0, 40),
      ref: String(r.ref || "").toLowerCase(),
      view: String(r.view_code || ""),
      active: r.active !== false
    }));
  } catch (_e) {
    return null;
  }
}

async function getCtvByViewCodeFromSupabase(viewCode) {
  try {
    const res = await supabaseFetch(`ctvs?view_code=eq.${encodeURIComponent(viewCode)}&select=*`);
    if (!res || !res.ok) return null;
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const r = rows[0];
    return {
      id: String(r.id || r.ref),
      name: String(r.name || "").slice(0, 40),
      ref: String(r.ref || "").toLowerCase(),
      view: String(r.view_code || ""),
      active: r.active !== false
    };
  } catch (_e) {
    return null;
  }
}

async function getCtvByRefFromSupabase(ref) {
  try {
    const res = await supabaseFetch(`ctvs?ref=eq.${encodeURIComponent(ref)}&select=*`);
    if (!res || !res.ok) return null;
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const r = rows[0];
    return {
      id: String(r.id || r.ref),
      name: String(r.name || "").slice(0, 40),
      ref: String(r.ref || "").toLowerCase(),
      view: String(r.view_code || ""),
      active: r.active !== false
    };
  } catch (_e) {
    return null;
  }
}

async function saveCtvsToSupabase(ctvList, replaceAll = false) {
  if (!Array.isArray(ctvList)) return false;
  try {
    if (replaceAll) {
      const existing = await getCtvsFromSupabase();
      if (Array.isArray(existing) && existing.length > 0) {
        const keepRefs = new Set(ctvList.map((c) => String(c && c.ref || "").toLowerCase()).filter(Boolean));
        const toDelete = existing.filter((ex) => ex && ex.ref && !keepRefs.has(String(ex.ref).toLowerCase()));
        await Promise.all(
          toDelete.map((ex) =>
            Promise.all([
              supabaseFetch(`ctvs?ref=eq.${encodeURIComponent(ex.ref)}`, { method: "DELETE" }),
              supabaseFetch(`ctv_clicks?ref=eq.${encodeURIComponent(ex.ref)}`, { method: "DELETE" })
            ])
          )
        );
      }
    }
    if (ctvList.length === 0) return true;
    const rows = ctvList.map((c) => ({
      id: String(c.id || c.ref),
      name: String(c.name || "").slice(0, 40),
      ref: String(c.ref || "").toLowerCase(),
      view_code: String(c.view || ""),
      active: c.active !== false,
      updated_at: new Date().toISOString()
    }));
    const res = await supabaseFetch("ctvs", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify(rows)
    });
    return res && res.ok;
  } catch (_e) {
    return false;
  }
}

async function getSettingsFromSupabase() {
  try {
    const res = await supabaseFetch("app_settings?key=eq.ctv_config&select=*");
    if (!res || !res.ok) return null;
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return rows[0].value;
  } catch (_e) {
    return null;
  }
}

async function saveSettingsToSupabase(val, key = "ctv_config") {
  try {
    const res = await supabaseFetch("app_settings", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({
        key,
        value: val,
        updated_at: new Date().toISOString()
      })
    });
    return res && res.ok;
  } catch (_e) {
    return false;
  }
}

async function getLeadsSnapshotFromSupabase() {
  try {
    const res = await supabaseFetch("app_settings?key=eq.at_leads_cache&select=*");
    if (!res || !res.ok) return null;
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return rows[0].value;
  } catch (_e) {
    return null;
  }
}

function sanitizeLeadCtvMapServer(rawMap) {
  const clean = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return clean;
  for (const k of Object.keys(rawMap)) {
    const cid = normalizeStringField(k, 80);
    const refVal = normalizeStringField(rawMap[k], 40).toLowerCase();
    if (cid && /^[a-z0-9_]{3,40}$/i.test(refVal)) {
      clean[cid] = refVal;
    }
  }
  return clean;
}

function resolveLeadRefWithFallbackServer(lead, ctvField, ctvRefsSet, leadCtvMap) {
  if (!lead || typeof lead !== "object") return "";
  const cid = lead.conversionId != null ? String(lead.conversionId).trim() : "";
  if (cid && leadCtvMap && typeof leadCtvMap[cid] === "string" && leadCtvMap[cid].trim()) {
    return leadCtvMap[cid].trim().toLowerCase();
  }
  const subs = lead.subs && typeof lead.subs === "object" ? lead.subs : {};
  const primaryFieldVal = subs[ctvField] ? String(subs[ctvField]).trim().toLowerCase() : "";
  if (primaryFieldVal) return primaryFieldVal;
  const explicitRef = lead.ctvRef ? String(lead.ctvRef).trim().toLowerCase() : "";
  if (explicitRef) return explicitRef;
  const sub2Val = subs.sub2 ? String(subs.sub2).trim().toLowerCase() : "";
  if (sub2Val) return sub2Val;
  const utmCampVal = subs.utm_campaign ? String(subs.utm_campaign).trim().toLowerCase() : "";
  if (utmCampVal) return utmCampVal;

  if (ctvRefsSet && ctvRefsSet.size > 0) {
    const candidates = [subs.utm_source, subs.utm_medium, subs.utm_content, subs.aff_sub, subs.sub1, subs.sub3, subs.sub4];
    for (const cand of candidates) {
      const norm = cand ? String(cand).trim().toLowerCase() : "";
      if (norm && ctvRefsSet.has(norm)) return norm;
    }
  }
  return "";
}

const BUILTIN_CTV_ALIAS_REFS = {
  r8vjezsk: ["bg84h432"]
};
const RETIRED_DUPLICATE_ALIAS_TO_PRIMARY = {
  bg84h432: "r8vjezsk"
};
const RETIRED_VIEW_CODES = new Set([
  "6as7acnjq8cqs42ygg3y9bqm"
]);

function normalizeCtvNameKey(name) {
  return String(name == null ? "" : name).trim().toLowerCase().replace(/\s+/g, " ");
}

function getCtvAllRefs(ctv) {
  if (!ctv || typeof ctv !== "object") return [];
  const out = [];
  const seen = new Set();
  const addRef = (r) => {
    const clean = typeof r === "string" ? r.trim().toLowerCase() : "";
    if (clean && /^[a-z0-9_]{3,40}$/i.test(clean) && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };
  addRef(ctv.ref);
  if (Array.isArray(ctv.aliasRefs)) {
    for (const a of ctv.aliasRefs) addRef(a);
  }
  const primaryLower = typeof ctv.ref === "string" ? ctv.ref.trim().toLowerCase() : "";
  if (primaryLower && Array.isArray(BUILTIN_CTV_ALIAS_REFS[primaryLower])) {
    for (const a of BUILTIN_CTV_ALIAS_REFS[primaryLower]) addRef(a);
  }
  return out;
}

function sanitizeSnapshotLead(l) {
  const item = l && typeof l === "object" ? l : {};
  const subs = item.subs && typeof item.subs === "object" ? item.subs : {};
  const rawOrderId = item.orderId != null && String(item.orderId).trim() !== ""
    ? String(item.orderId).trim()
    : (item.order_id != null && String(item.order_id).trim() !== "" ? String(item.order_id).trim() : "");
  const parsedTx = parseAccessTradeTransactionString(rawOrderId);
  const cleanOrderRaw = parsedTx.orderIdToken || rawOrderId;
  const sub2 = typeof subs.sub2 === "string" ? subs.sub2.trim() : "";
  const utmCamp = typeof subs.utm_campaign === "string" ? subs.utm_campaign.trim() : "";
  const ctvRef = typeof item.ctvRef === "string" && item.ctvRef.trim()
    ? item.ctvRef.trim().toLowerCase()
    : (sub2 || utmCamp).toLowerCase();
  const categoryId = normalizeCategoryLabel(item.categoryId != null ? item.categoryId : item.category_id);
  const apiRiskLevel =
    normalizeRiskTier(item.apiRiskLevel) ||
    normalizeRiskTier(categoryId);
  const rawStatusKey = String(item.statusKey || "pending");
  const isConfirmedInt =
    item.isConfirmed === 1 ||
      item.isConfirmed === true ||
      item.is_confirmed === 1 ||
      item.is_confirmed === true ||
      rawStatusKey === "confirmed" ||
      rawStatusKey === "reconciled"
      ? 1
      : 0;
  return {
    conversionId: String(item.conversionId || item.conversion_id || ""),
    orderId: cleanOrderRaw ? maskOrderId(cleanOrderRaw) : "",
    orderValue: Number.isFinite(Number(item.orderValue != null ? item.orderValue : item.order_value))
      ? Math.round(Number(item.orderValue != null ? item.orderValue : item.order_value))
      : 0,
    campaignName: String(item.campaignName || item.advertiser || "Sản phẩm tài chính"),
    timeRaw: String(item.timeRaw || item.sales_time || ""),
    updateTime: ensureGmt7Iso(item.updateTime || item.update_time || item.timeRaw || item.sales_time) || "",
    isConfirmed: isConfirmedInt,
    commission: Number.isFinite(Number(item.commission)) ? Math.round(Number(item.commission)) : 0,
    statusKey: isConfirmedInt === 1 && rawStatusKey !== "cancelled" ? "confirmed" : rawStatusKey,
    ctvRef,
    subs: {
      sub1: typeof subs.sub1 === "string" ? subs.sub1.trim() : "",
      sub2,
      sub3: typeof subs.sub3 === "string" ? subs.sub3.trim() : "",
      sub4: typeof subs.sub4 === "string" ? subs.sub4.trim() : "",
      utm_source: typeof subs.utm_source === "string" ? subs.utm_source.trim() : "",
      utm_medium: typeof subs.utm_medium === "string" ? subs.utm_medium.trim() : "",
      utm_campaign: utmCamp,
      utm_content: typeof subs.utm_content === "string" ? subs.utm_content.trim() : ""
    },
    apiRiskLevel,
    categoryId,
    statusDetail: normalizeStringField(item.statusDetail != null ? item.statusDetail : item.status_detail, 120),
    statusDetailKey: normalizeStringField(item.statusDetailKey != null ? item.statusDetailKey : item.status_detail_key, 40)
  };
}

function mergeSnapshotLeadsServer(incomingLeads, existingLeads) {
  const out = [];
  const indexByKey = new Map();
  const pushLead = (lead, preferIncoming) => {
    if (!lead || typeof lead !== "object") return;
    const clean = sanitizeSnapshotLead(lead);
    const cid = clean.conversionId ? String(clean.conversionId).trim() : "";
    const key = cid || `${clean.orderId || ""}|${clean.timeRaw || ""}|${clean.campaignName || ""}`;
    if (!key) {
      out.push(clean);
      return;
    }
    if (!indexByKey.has(key)) {
      indexByKey.set(key, out.length);
      out.push(clean);
    } else if (preferIncoming) {
      const idx = indexByKey.get(key);
      const prev = out[idx];
      const mergedSubs = { ...(prev.subs || {}), ...(clean.subs || {}) };
      for (const sk of ["sub1", "sub2", "sub3", "sub4", "utm_source", "utm_medium", "utm_campaign", "utm_content"]) {
        if (!clean.subs?.[sk] && prev.subs?.[sk]) mergedSubs[sk] = prev.subs[sk];
      }
      out[idx] = {
        ...prev,
        ...clean,
        ctvRef: clean.ctvRef || prev.ctvRef || "",
        subs: mergedSubs
      };
    }
  };
  if (Array.isArray(incomingLeads)) {
    for (const item of incomingLeads) pushLead(item, true);
  }
  if (Array.isArray(existingLeads)) {
    for (const item of existingLeads) pushLead(item, false);
  }
  out.sort((a, b) => {
    const ta = Date.parse(a.timeRaw || "") || 0;
    const tb = Date.parse(b.timeRaw || "") || 0;
    return tb - ta;
  });
  return out.slice(0, 2000);
}

async function saveLeadsSnapshotToSupabase(leadsList) {
  if (!Array.isArray(leadsList) || leadsList.length === 0) return false;
  try {
    const clean = leadsList.slice(0, 2000).map(sanitizeSnapshotLead);
    const now = new Date();
    // Snapshot TTL: 3 phút (giảm tải AccessTrade nhờ 60s in-memory cache + vẫn tự làm mới nhanh cho CTV)
    const expires = new Date(now.getTime() + 3 * 60000);
    return await saveSettingsToSupabase({
      cached_at: now.toISOString(),
      expires_at: expires.toISOString(),
      total_leads: clean.length,
      leads: clean
    }, "at_leads_cache");
  } catch (_e) {
    return false;
  }
}

const CTV_VIEW_CHARSET = "abcdefghjkmnpqrstuvwxyz23456789";

function generateServerViewCode(usedSet) {
  const used = usedSet || new Set();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const bytes = crypto.randomBytes(24);
    let out = "";
    for (let i = 0; i < 24; i += 1) {
      out += CTV_VIEW_CHARSET[bytes[i] % CTV_VIEW_CHARSET.length];
    }
    if (!used.has(out)) {
      used.add(out);
      return out;
    }
  }
  return crypto.randomBytes(12).toString("hex");
}

async function healAndPreserveCtvViews(incomingList, { targetMode = "real" } = {}) {
  const existingViewByRef = new Map();
  const existingAliasesByRef = new Map();
  const existingTeamLeadByRef = new Map();
  const usedTokens = new Set();

  const collectFromList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || !item.ref) continue;
      const r = String(item.ref).trim().toLowerCase();
      const v = typeof item.view === "string" ? item.view.trim() : "";
      if (r) usedTokens.add(r);
      if (typeof item.teamLeadId === "string" && item.teamLeadId.trim() && r && !existingTeamLeadByRef.has(r)) {
        existingTeamLeadByRef.set(r, item.teamLeadId.trim());
      }
      if (Array.isArray(item.aliasRefs) && item.aliasRefs.length > 0 && r) {
        const mergedA = new Set([...(existingAliasesByRef.get(r) || []), ...item.aliasRefs.map((x) => String(x || "").trim().toLowerCase()).filter(Boolean)]);
        existingAliasesByRef.set(r, Array.from(mergedA));
      }
      if (v && /^[a-z0-9]{10,40}$/i.test(v)) {
        usedTokens.add(v.toLowerCase());
        if (!existingViewByRef.has(r) && !RETIRED_VIEW_CODES.has(v.toLowerCase())) {
          existingViewByRef.set(r, v);
        }
      }
    }
  };

  collectFromList(bridgeState.ctvList);

  if (targetMode !== "demo" && SUPABASE_URL && SUPABASE_KEY) {
    try {
      const [dbCtvs, dbSettings] = await Promise.all([
        getCtvsFromSupabase().catch(() => null),
        getSettingsFromSupabase().catch(() => null)
      ]);
      collectFromList(dbCtvs);
      if (dbSettings && Array.isArray(dbSettings.ctvList)) {
        collectFromList(dbSettings.ctvList);
      }
    } catch (_e) { }
  }

  let healedAny = false;
  const result = (Array.isArray(incomingList) ? incomingList : []).map((c) => {
    if (!c) return c;
    const refLower = String(c.ref || "").trim().toLowerCase();
    const isActive = c.active !== false;
    let finalView = typeof c.view === "string" ? c.view.trim() : "";
    if (!isActive || RETIRED_VIEW_CODES.has(finalView.toLowerCase())) {
      finalView = "";
    }
    if (isActive && !/^[a-z0-9]{10,40}$/i.test(finalView)) {
      const preserved = existingViewByRef.get(refLower) || "";
      if (preserved && /^[a-z0-9]{10,40}$/i.test(preserved)) {
        finalView = preserved;
      } else {
        finalView = generateServerViewCode(usedTokens);
        healedAny = true;
      }
    }
    const mergedAliases = new Set([
      ...(Array.isArray(c.aliasRefs) ? c.aliasRefs : []),
      ...(existingAliasesByRef.get(refLower) || []),
      ...(BUILTIN_CTV_ALIAS_REFS[refLower] || [])
    ].map((x) => String(x || "").trim().toLowerCase()).filter((x) => x && x !== refLower));
    const nextItem = {
      ...c,
      view: finalView,
      active: isActive
    };
    if (c.teamLeadId === null || c.teamLeadId === "") {
      delete nextItem.teamLeadId;
    } else if (typeof c.teamLeadId === "string" && c.teamLeadId.trim()) {
      nextItem.teamLeadId = c.teamLeadId.trim();
    } else if (existingTeamLeadByRef.has(refLower)) {
      nextItem.teamLeadId = existingTeamLeadByRef.get(refLower);
    }
    if (mergedAliases.size > 0) {
      nextItem.aliasRefs = Array.from(mergedAliases);
    } else {
      delete nextItem.aliasRefs;
    }
    return nextItem;
  });

  return { list: result, healedAny };
}

async function getClickForRefFromSupabase(ref) {
  try {
    if (!SUPABASE_URL || !SUPABASE_KEY || !ref) return null;
    const res = await supabaseFetch(`ctv_clicks?ref=eq.${encodeURIComponent(String(ref).toLowerCase())}&select=*`);
    if (!res || !res.ok) return null;
    const rows = await res.json().catch(() => null);
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const r = rows[0];
    return {
      total: Number(r.total) || 0,
      byDay: r.by_day && typeof r.by_day === "object" ? r.by_day : {},
      lastClickAt: r.last_click_at || ""
    };
  } catch (_e) {
    return null;
  }
}

async function getClicksFromSupabase() {
  try {
    const res = await supabaseFetch("ctv_clicks?select=*");
    if (!res || !res.ok) return null;
    const rows = await res.json();
    if (!Array.isArray(rows)) return null;
    const map = {};
    for (const r of rows) {
      if (!r || !r.ref) continue;
      map[r.ref] = {
        total: Number(r.total) || 0,
        byDay: r.by_day && typeof r.by_day === "object" ? r.by_day : {},
        lastClickAt: r.last_click_at || ""
      };
    }
    return map;
  } catch (_e) {
    return null;
  }
}

async function recordClickInSupabase(ref) {
  try {
    const today = formatServerYmdGmt7(new Date());
    const nowIso = new Date().toISOString();
    const res = await supabaseFetch(`ctv_clicks?ref=eq.${encodeURIComponent(ref)}&select=*`);
    let currentTotal = 0;
    let currentByDay = {};
    if (res && res.ok) {
      const rows = await res.json();
      if (Array.isArray(rows) && rows.length > 0) {
        currentTotal = Number(rows[0].total) || 0;
        currentByDay = rows[0].by_day && typeof rows[0].by_day === "object" ? rows[0].by_day : {};
      }
    }
    const newTotal = currentTotal + 1;
    currentByDay[today] = (Number(currentByDay[today]) || 0) + 1;
    await supabaseFetch("ctv_clicks", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({
        ref,
        total: newTotal,
        by_day: currentByDay,
        last_click_at: nowIso,
        updated_at: nowIso
      })
    });
  } catch (_e) {
    // ignore
  }
}

function isValidDateYmd(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, X-AccessTrade-Key, X-Sync-Secret, X-Cron-Secret, X-Admin-Secret, Authorization"
  );
  res.setHeader("Access-Control-Expose-Headers", "X-CTV-Bridge");
  if (ALLOWED_ORIGIN !== "*") {
    res.setHeader("Vary", "Origin");
  }
}

const SYNC_STATE_KEY = "conversions_sync";
const SYNC_LOCK_TTL_MS = 90 * 1000;
const SYNC_AUTH_FAIL_WINDOW_MS = 15 * 60 * 1000;
const SYNC_AUTH_MAX_FAILURES = 5;
const syncAuthFailByIp = new Map();
const adminAuthFailByIp = new Map();

function sleepMs(ms) {
  const duration = Math.max(0, Number(ms) || 0);
  if (duration <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, duration));
}

function timingSafeSecretMatch(provided, expected) {
  const a = typeof provided === "string" ? provided : "";
  const b = typeof expected === "string" ? expected : "";
  if (!a || !b) return false;
  const ha = crypto.createHash("sha256").update(a, "utf8").digest();
  const hb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

function extractSecretFromHeaders(req, candidateHeaders) {
  for (const hName of candidateHeaders) {
    const raw = req.headers[hName];
    if (typeof raw === "string" && raw.trim()) {
      const val = raw.trim();
      if (hName === "authorization" && /^bearer\s+/i.test(val)) {
        const bearerVal = val.replace(/^bearer\s+/i, "").trim();
        if (bearerVal) return bearerVal;
      } else if (hName !== "authorization") {
        return val;
      }
    }
  }
  return "";
}

function verifySecretWithRateLimit(req, expectedSecret, candidateHeaders, options = {}) {
  const failMap = options.failMap || syncAuthFailByIp;
  const required = options.required !== false;
  const missingMsg = options.missingMsg || "Chưa cấu hình biến môi trường mã bí mật trên máy chủ.";
  const invalidMsg = options.invalidMsg || "Mã bí mật không hợp lệ.";

  if (!expectedSecret) {
    if (!required) {
      return { ok: true, authDisabled: true };
    }
    return { ok: false, status: 503, error: missingMsg };
  }

  const ip = getClientIp(req);
  const now = Date.now();
  const rec = failMap.get(ip);
  if (rec && rec.lockedUntil && now < rec.lockedUntil) {
    return { ok: false, status: 429, error: "Quá nhiều lần nhập sai mã bí mật. Vui lòng thử lại sau 15 phút." };
  }

  const provided = extractSecretFromHeaders(req, candidateHeaders);
  if (timingSafeSecretMatch(provided, expectedSecret)) {
    failMap.delete(ip);
    return { ok: true };
  }

  // Only count failed attempts when caller attempted authentication or wrong guess was provided
  const shouldCountFail = Boolean(provided) || options.countMissingAsFail === true;
  if (shouldCountFail) {
    const prevCount = rec && now - rec.firstFailAt <= SYNC_AUTH_FAIL_WINDOW_MS ? rec.count : 0;
    const nextCount = prevCount + 1;
    const lockedUntil = nextCount >= SYNC_AUTH_MAX_FAILURES ? now + SYNC_AUTH_FAIL_WINDOW_MS : 0;
    failMap.set(ip, {
      count: nextCount,
      firstFailAt: prevCount > 0 && rec ? rec.firstFailAt : now,
      lockedUntil
    });
    if (lockedUntil) {
      return { ok: false, status: 429, error: "Nhập sai mã bí mật quá số lần cho phép. Vui lòng thử lại sau 15 phút." };
    }
  }

  return { ok: false, status: 401, error: invalidMsg };
}

function verifySyncSecretAuth(req, expectedSecret, candidateHeaders) {
  return verifySecretWithRateLimit(req, expectedSecret, candidateHeaders, {
    failMap: syncAuthFailByIp,
    required: true,
    countMissingAsFail: true,
    missingMsg: "Chưa cấu hình biến môi trường mã bí mật trên máy chủ.",
    invalidMsg: "Mã bí mật đồng bộ không hợp lệ."
  });
}

function verifyAdminAuth(req) {
  return verifySecretWithRateLimit(req, ADMIN_SECRET, ["x-admin-secret", "authorization"], {
    failMap: adminAuthFailByIp,
    required: false,
    countMissingAsFail: false,
    invalidMsg: "Cần đăng nhập để truy cập trang quản trị."
  });
}

function requireAdminAuth(req, res) {
  const auth = verifyAdminAuth(req);
  if (auth.ok) return true;
  sendJson(res, auth.status, {
    error: auth.error,
    requiresAdminAuth: true
  });
  return false;
}

async function supabaseServiceFetch(subPath, options = {}) {
  const keyToUse = SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPABASE_URL || !keyToUse) return null;
  const targetUrl = `${SUPABASE_URL}/rest/v1/${subPath.replace(/^\/+/, "")}`;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 12000) : null;
  try {
    const headers = {
      apikey: keyToUse,
      Authorization: `Bearer ${keyToUse}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    };
    const res = await fetch(targetUrl, {
      ...options,
      headers,
      signal: controller ? controller.signal : undefined
    });
    if (timer) clearTimeout(timer);
    return res;
  } catch (_e) {
    if (timer) clearTimeout(timer);
    return null;
  }
}

async function getSyncStateRow(key = SYNC_STATE_KEY) {
  const res = await supabaseServiceFetch(`sync_state?key=eq.${encodeURIComponent(key)}&select=*`);
  if (!res || !res.ok) return null;
  const rows = await res.json().catch(() => null);
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const val = rows[0].value;
  return val && typeof val === "object" && !Array.isArray(val) ? val : {};
}

async function saveSyncStateRow(val, key = SYNC_STATE_KEY) {
  const res = await supabaseServiceFetch("sync_state?on_conflict=key", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates" },
    body: JSON.stringify({
      key,
      value: val && typeof val === "object" ? val : {},
      updated_at: new Date().toISOString()
    })
  });
  return Boolean(res && res.ok);
}

function ensureGmt7Iso(rawVal) {
  if (rawVal == null) return null;
  const s = String(rawVal).trim();
  if (!s) return null;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const dt = new Date(s);
    return Number.isNaN(dt.getTime()) ? null : s;
  }
  const normalized = s.includes("T") ? s : s.replace(" ", "T");
  const withOffset = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(normalized)
    ? normalized + (normalized.length === 16 ? ":00+07:00" : "+07:00")
    : normalized + "+07:00";
  const dt = new Date(withOffset);
  return Number.isNaN(dt.getTime()) ? null : withOffset;
}

const AT_TRACKING_KEY_ALIASES = {
  sub1: ["sub1", "pub_sub1", "aff_sub1", "sub_id1", "subid1"],
  sub2: ["sub2", "pub_sub2", "aff_sub2", "sub_id2", "subid2", "aff_sub"],
  sub3: ["sub3", "pub_sub3", "aff_sub3", "sub_id3", "subid3"],
  sub4: ["sub4", "pub_sub4", "aff_sub4", "sub_id4", "subid4"],
  utm_source: ["utm_source", "utmsource", "utmSource"],
  utm_medium: ["utm_medium", "utmmedium", "utmMedium"],
  utm_campaign: ["utm_campaign", "utmcampaign", "utmCampaign"],
  utm_content: ["utm_content", "utmcontent", "utmContent"]
};

function parseAtTrackingContainer(val) {
  if (!val) return null;
  if (typeof val === "object" && !Array.isArray(val)) return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      } catch (_e) { }
    }
  }
  return null;
}

function readTrackingAliasFromContainer(container, aliases) {
  if (!container || typeof container !== "object") return "";
  for (const alias of aliases) {
    const val = container[alias];
    if (val != null) {
      const s = String(val).trim();
      if (s && s.toLowerCase() !== "(not set)") return s;
    }
  }
  const lowerAliases = aliases.map((a) => a.toLowerCase());
  for (const k of Object.keys(container)) {
    if (lowerAliases.includes(k.toLowerCase())) {
      const val = container[k];
      if (val != null) {
        const s = String(val).trim();
        if (s && s.toLowerCase() !== "(not set)") return s;
      }
    }
  }
  return "";
}

function pickAtTrackingField(item, keyName) {
  if (!item || typeof item !== "object") return "";
  const aliases = AT_TRACKING_KEY_ALIASES[keyName] || [keyName];
  const parsedExtra = parseAtTrackingContainer(item._extra);
  const parsedAltExtra = parseAtTrackingContainer(item.extra);
  const containers = [
    item,
    parsedExtra,
    parsedExtra && parseAtTrackingContainer(parsedExtra.parameters),
    parsedExtra && parseAtTrackingContainer(parsedExtra.tracking),
    parsedExtra && parseAtTrackingContainer(parsedExtra.extra),
    parsedAltExtra,
    parsedAltExtra && parseAtTrackingContainer(parsedAltExtra.parameters),
    parseAtTrackingContainer(item.parameters),
    parseAtTrackingContainer(item.tracking)
  ];
  for (const container of containers) {
    const found = readTrackingAliasFromContainer(container, aliases);
    if (found) return found;
  }
  return "";
}

/**
 * Khử nhận dạng thông minh cho order_id:
 * - Mã thuần số (VD: VietCredit 494045787): giữ nguyên 100%, không đổi.
 * - Mã chứa chữ cái + cụm sao cuối (VD: TNEX nguyenminhhieu034*******): giữ 2 ký tự đầu + ***** + tối đa 7 ký tự cuối phần lõi + giữ nguyên toàn bộ cụm sao gốc -> ng*****hieu034*******.
 * - Mã chứa chữ cái không có cụm sao cuối (VD: ORD1234567890): giữ 2 ký tự đầu + ***** + 4 ký tự cuối -> OR*****7890.
 */
function maskPhoneIfNeeded(rawVal) {
  const raw = String(rawVal == null ? "" : rawVal).trim();
  if (!raw) return "";
  if (/^0\d{9,10}$/.test(raw)) {
    return raw.slice(0, 2) + "****" + raw.slice(-3);
  }
  return raw;
}

function maskOrderId(rawOrderId) {
  const raw = String(rawOrderId == null ? "" : rawOrderId).trim();
  if (!raw) return "";
  if (/^0\d{9,10}$/.test(raw)) return maskPhoneIfNeeded(raw);
  if (/^\d+$/.test(raw)) return raw;

  const starMatch = raw.match(/(\*+)$/);
  const trailingStars = starMatch ? starMatch[1] : "";
  const core = raw.replace(/\*+$/, "").trim();
  if (!core) return "*****";
  // Nếu phần lõi đã được che theo mẫu (**** ở giữa), giữ nguyên để đảm bảo idempotent
  if (core.includes("****")) return raw;
  if (core.length <= 2) return core.charAt(0) + "*****" + trailingStars;

  if (trailingStars) {
    const tailLen = Math.min(7, Math.max(0, core.length - 2));
    const tail = tailLen > 0 ? core.slice(-tailLen) : "";
    return core.slice(0, 2) + "*****" + tail + trailingStars;
  }

  if (core.length <= 6) {
    return core.slice(0, 2) + "*****";
  }
  return core.slice(0, 2) + "*****" + core.slice(-4);
}

function normalizeStringField(val, maxLen = 180) {
  if (val == null) return "";
  const s = String(val).replace(/[\r\n\t]+/g, " ").trim();
  if (!s) return "";
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function stripVietnameseDiacritics(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D");
}

/**
 * Tách chuỗi transaction_id ghép của AccessTrade dạng:
 * - tnex_vay_496157095_nguyenthikimphuong039*******_khoan vay bi tu choi (rejected)
 * - tnex_vay_495124535_nguyenvananh094*******_da dien form
 * - vcredit2026_495080793_130113733F3_MQp6Ds...@vcredit2026@loan
 * Không làm biến đổi các mã đứng độc lập như 494045787, nguyenminhhieu034*******, ORD1234567890.
 */
function parseAccessTradeTransactionString(rawTxId) {
  const raw = normalizeStringField(rawTxId, 320);
  if (!raw) return { advertiserToken: "", seqId: "", orderIdToken: "", suffixToken: "" };
  const m = raw.match(/^([a-z0-9-]+(?:_[a-z0-9-]+)*)_(\d{6,})_([^_]+)(?:_(.+))?$/i);
  if (!m) {
    return { advertiserToken: "", seqId: "", orderIdToken: "", suffixToken: "" };
  }
  return {
    advertiserToken: (m[1] || "").trim(),
    seqId: (m[2] || "").trim(),
    orderIdToken: (m[3] || "").trim(),
    suffixToken: (m[4] || "").trim()
  };
}

function isOpaqueInternalProductToken(rawProductId) {
  const s = normalizeStringField(rawProductId, 200);
  if (!s) return false;
  if (s.includes("@") && !/\s/.test(s)) return true;
  if (s.length >= 28 && !/\s/.test(s) && /[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s)) return true;
  return false;
}

function resolveFriendlyProductStatus(rawProductId, statusKey, rejectionReason) {
  const raw = normalizeStringField(rawProductId, 160);
  const opaque = isOpaqueInternalProductToken(raw);
  const normalized = stripVietnameseDiacritics(raw).toLowerCase();
  const rejectNorm = stripVietnameseDiacritics(rejectionReason).toLowerCase();

  if (normalized) {
    if (
      statusKey !== "cancelled" &&
      (normalized.includes("temp_reject") || normalized.includes("cho dang ky lai"))
    ) {
      return {
        rawProductId: opaque ? "" : raw,
        statusDetailKey: "temp_rejected",
        statusDetailLabel: "⏳ Tạm từ chối (chờ đăng ký lại)"
      };
    }
    if (
      normalized.includes("tu choi") ||
      normalized.includes("rejected") ||
      normalized.includes("reject") ||
      normalized.includes("huy") ||
      normalized.includes("cancel") ||
      normalized.includes("fail")
    ) {
      return {
        rawProductId: opaque ? "" : raw,
        statusDetailKey: "rejected",
        statusDetailLabel: "❌ Hồ sơ bị từ chối"
      };
    }
    if (
      normalized.includes("da dien form") ||
      normalized.includes("dien form") ||
      normalized.includes("submit") ||
      normalized.includes("ekyc") ||
      normalized.includes("hoan thanh form")
    ) {
      return {
        rawProductId: opaque ? "" : raw,
        statusDetailKey: "form_filled",
        statusDetailLabel: "📝 Đã điền form"
      };
    }
    if (
      normalized.includes("giai ngan") ||
      normalized.includes("disburs") ||
      normalized.includes("da duyet") ||
      normalized.includes("approved") ||
      normalized.includes("thanh cong")
    ) {
      return {
        rawProductId: opaque ? "" : raw,
        statusDetailKey: "approved",
        statusDetailLabel: "✅ Đã duyệt / Giải ngân"
      };
    }
    if (!opaque && raw.length <= 80 && !/\b0\d{8,10}\b/.test(raw)) {
      return {
        rawProductId: raw,
        statusDetailKey: statusKey || "pending",
        statusDetailLabel: raw
      };
    }
  }

  if (rejectNorm || statusKey === "cancelled") {
    return {
      rawProductId: opaque ? "" : raw,
      statusDetailKey: "rejected",
      statusDetailLabel: "❌ Hồ sơ bị từ chối"
    };
  }
  if (statusKey === "confirmed" || statusKey === "reconciled") {
    return {
      rawProductId: opaque ? "" : raw,
      statusDetailKey: "reconciled",
      statusDetailLabel: "✔✔ Đã đối soát"
    };
  }
  if (statusKey === "approved") {
    return {
      rawProductId: opaque ? "" : raw,
      statusDetailKey: "approved",
      statusDetailLabel: "✅ Đã duyệt"
    };
  }
  return {
    rawProductId: opaque ? "" : raw,
    statusDetailKey: "pending",
    statusDetailLabel: "⏳ Đang chờ duyệt"
  };
}

function normalizeCategoryLabel(rawVal) {
  const s = normalizeStringField(rawVal, 60);
  if (!s) return "";
  const lower = s.toLowerCase();
  if (lower === "high" || lower === "cao" || lower === "rủi ro cao") return "High";
  if (lower === "medium" || lower === "med" || lower === "trung bình") return "Medium";
  if (lower === "low" || lower === "thấp" || lower === "rủi ro thấp") return "Low";
  if (lower === "none" || lower === "null" || lower === "n/a") return "None";
  return maskPhoneIfNeeded(s);
}

function extractOrderDetailMeta(item, existingTracking) {
  const src = item && typeof item === "object" ? item : {};
  const extra = src._extra && typeof src._extra === "object" ? src._extra : {};
  const tracking = existingTracking && typeof existingTracking === "object" ? existingTracking : {};
  const products = Array.isArray(src.products) ? src.products : [];
  const firstProd = products[0] && typeof products[0] === "object" ? products[0] : {};
  const parsedTx = parseAccessTradeTransactionString(src.transaction_id);

  const rawCategory =
    src.category_id ||
    firstProd.category_id ||
    src.category_name ||
    src.product_category ||
    tracking.category_id ||
    "";
  const categoryId = normalizeCategoryLabel(rawCategory);
  const apiRiskLevel =
    normalizeRiskTier(src.risk_level) ||
    normalizeRiskTier(src.risk) ||
    normalizeRiskTier(src.risk_tier) ||
    normalizeRiskTier(categoryId) ||
    normalizeRiskTier(tracking.api_risk_level);

  const statusKey = mapServerLeadStatus(src.status, src.is_confirmed);
  const rejectionReason = normalizeStringField(
    src.rejection_reason ||
    src.reason_rejected ||
    src.reason_reject ||
    firstProd.rejection_reason ||
    firstProd.reason_rejected ||
    tracking.rejection_reason,
    180
  );

  const candidateProductId =
    src.product_id ||
    firstProd.product_id ||
    (!isOpaqueInternalProductToken(parsedTx.suffixToken) ? parsedTx.suffixToken : "") ||
    tracking.product_id ||
    "";
  const stepMeta = resolveFriendlyProductStatus(candidateProductId, statusKey, rejectionReason);

  const productName = normalizeStringField(
    src.product_name || firstProd.product_name || tracking.product_name,
    120
  );
  const rawQty = Number(
    src.product_quantity != null ? src.product_quantity : (firstProd.qty != null ? firstProd.qty : (firstProd.quantity != null ? firstProd.quantity : tracking.product_qty))
  );
  const rawOrderVal = Number(
    src.order_value != null ? src.order_value : (src.transaction_value != null ? src.transaction_value : src.billing)
  );
  const productQty = Number.isFinite(rawQty) && rawQty > 0
    ? Math.trunc(rawQty)
    : (stepMeta.rawProductId || (Number.isFinite(rawOrderVal) && rawOrderVal > 0) ? 1 : 0);

  const clickTime = ensureGmt7Iso(src.click_time || tracking.click_time) || "";
  const estApprovedDate = normalizeStringField(
    src.estimation_approved_date || src.confirmed_time || tracking.est_approved_date,
    40
  );
  const deviceType = normalizeStringField(
    src.device_type || src.device || src.top_device || extra.device_type || extra.device || tracking.device_type,
    40
  );
  const browser = normalizeStringField(
    src.browser || src.browsers || extra.browser || tracking.browser,
    40
  );

  return {
    parsedTx,
    categoryId,
    apiRiskLevel,
    clickTime,
    estApprovedDate,
    productId: stepMeta.rawProductId,
    productName,
    productQty,
    statusDetailKey: stepMeta.statusDetailKey,
    statusDetailLabel: stepMeta.statusDetailLabel,
    rejectionReason,
    deviceType,
    browser
  };
}

function sanitizeTrackingForStorage(rawTracking) {
  const t = rawTracking && typeof rawTracking === "object" ? rawTracking : {};
  const str = (v, maxLen = 180) => normalizeStringField(v, maxLen);
  const clean = {
    sub1: str(t.sub1, 80),
    sub2: str(t.sub2, 80),
    sub3: str(t.sub3, 80),
    sub4: str(t.sub4, 80),
    utm_source: str(t.utm_source, 80),
    utm_medium: str(t.utm_medium, 80),
    utm_campaign: str(t.utm_campaign, 80),
    utm_content: str(t.utm_content, 80)
  };
  const cat = normalizeCategoryLabel(t.category_id);
  const risk = normalizeRiskTier(t.api_risk_level) || normalizeRiskTier(cat);
  const clickTime = ensureGmt7Iso(t.click_time) || "";
  const estApproved = str(t.est_approved_date, 40);
  const prodId = isOpaqueInternalProductToken(t.product_id) ? "" : str(t.product_id, 120);
  const prodName = str(t.product_name, 120);
  const prodQty = Number.isFinite(Number(t.product_qty)) && Number(t.product_qty) > 0 ? Math.trunc(Number(t.product_qty)) : 0;
  const detailKey = str(t.status_detail_key, 40);
  const detailLabel = str(t.status_detail, 120);
  const rejectReason = str(t.rejection_reason, 180);
  const deviceType = str(t.device_type, 40);
  const browser = str(t.browser, 40);

  if (cat) clean.category_id = cat;
  if (risk) clean.api_risk_level = risk;
  if (clickTime) clean.click_time = clickTime;
  if (estApproved) clean.est_approved_date = estApproved;
  if (prodId) clean.product_id = prodId;
  if (prodName) clean.product_name = prodName;
  if (prodQty > 0) clean.product_qty = prodQty;
  if (detailKey) clean.status_detail_key = detailKey;
  if (detailLabel) clean.status_detail = detailLabel;
  if (rejectReason) clean.rejection_reason = rejectReason;
  if (deviceType) clean.device_type = deviceType;
  if (browser) clean.browser = browser;
  return clean;
}

function sanitizeStoredConversionRow(row) {
  if (!row || typeof row !== "object") return row;
  const rawOrderOrTx = row.order_id != null && row.order_id !== "" ? String(row.order_id) : "";
  const parsedTx = parseAccessTradeTransactionString(rawOrderOrTx);
  const cleanOrderRaw = parsedTx.orderIdToken || rawOrderOrTx;
  const trackingInput = {
    ...(row.tracking && typeof row.tracking === "object" ? row.tracking : {})
  };
  if (parsedTx.suffixToken && !isOpaqueInternalProductToken(parsedTx.suffixToken) && !trackingInput.product_id) {
    const step = resolveFriendlyProductStatus(
      parsedTx.suffixToken,
      mapServerLeadStatus(row.status, row.is_confirmed),
      trackingInput.rejection_reason
    );
    if (step.rawProductId) trackingInput.product_id = step.rawProductId;
    if (step.statusDetailKey) trackingInput.status_detail_key = step.statusDetailKey;
    if (step.statusDetailLabel) trackingInput.status_detail = step.statusDetailLabel;
  }
  return {
    ...row,
    order_id: cleanOrderRaw ? maskOrderId(cleanOrderRaw) : "",
    tracking: sanitizeTrackingForStorage(trackingInput)
  };
}

function sanitizeTransactionItemForClient(rawItem) {
  if (!rawItem || typeof rawItem !== "object") return rawItem;
  const copy = { ...rawItem };
  const detail = extractOrderDetailMeta(rawItem, rawItem.tracking);

  const explicitOrderRaw = copy.order_id != null && String(copy.order_id).trim() !== "" ? String(copy.order_id).trim() : "";
  const explicitTxRaw = copy.transaction_id != null && String(copy.transaction_id).trim() !== "" ? String(copy.transaction_id).trim() : "";
  const cleanOrderSource = explicitOrderRaw || detail.parsedTx.orderIdToken || explicitTxRaw;

  if (cleanOrderSource) {
    copy.order_id = maskOrderId(cleanOrderSource);
  }
  if (explicitTxRaw) {
    copy.transaction_id = detail.parsedTx.orderIdToken
      ? maskOrderId(detail.parsedTx.orderIdToken)
      : maskOrderId(explicitTxRaw);
  }
  if (detail.categoryId) copy.category_id = detail.categoryId;
  if (detail.apiRiskLevel) copy.risk_level = detail.apiRiskLevel;
  if (detail.clickTime) copy.click_time = detail.clickTime;
  if (detail.estApprovedDate) copy.estimation_approved_date = detail.estApprovedDate;
  if (detail.productId) copy.product_id = detail.productId;
  if (detail.productName) copy.product_name = detail.productName;
  if (detail.productQty > 0) copy.product_quantity = detail.productQty;
  if (detail.statusDetailKey) copy.status_detail_key = detail.statusDetailKey;
  if (detail.statusDetailLabel) copy.status_detail = detail.statusDetailLabel;
  if (detail.rejectionReason) copy.rejection_reason = detail.rejectionReason;
  if (detail.deviceType) copy.device_type = detail.deviceType;
  if (detail.browser) copy.browser = detail.browser;

  const normalizedTracking = sanitizeTrackingForStorage({
    sub1: pickAtTrackingField(rawItem, "sub1"),
    sub2: pickAtTrackingField(rawItem, "sub2"),
    sub3: pickAtTrackingField(rawItem, "sub3"),
    sub4: pickAtTrackingField(rawItem, "sub4"),
    utm_source: pickAtTrackingField(rawItem, "utm_source"),
    utm_medium: pickAtTrackingField(rawItem, "utm_medium"),
    utm_campaign: pickAtTrackingField(rawItem, "utm_campaign"),
    utm_content: pickAtTrackingField(rawItem, "utm_content"),
    device_type: detail.deviceType,
    browser: detail.browser
  });
  for (const sk of ["sub1", "sub2", "sub3", "sub4", "utm_source", "utm_medium", "utm_campaign", "utm_content"]) {
    if (!copy[sk] && normalizedTracking[sk]) {
      copy[sk] = normalizedTracking[sk];
    }
  }
  if (copy._extra) {
    copy._extra = normalizedTracking;
  }
  return copy;
}

function mergeOrderListIntoTransactionItems(txItems, orderListItems) {
  if (!Array.isArray(txItems) || txItems.length === 0) return Array.isArray(txItems) ? txItems : [];
  if (!Array.isArray(orderListItems) || orderListItems.length === 0) return txItems;

  const byOrderAndMerchant = new Map();
  const byMaskedAndMerchant = new Map();
  const byOrderOnly = new Map();

  for (const ord of orderListItems) {
    if (!ord || typeof ord !== "object") continue;
    const rawOid = normalizeStringField(ord.order_id, 120).toLowerCase();
    if (!rawOid) continue;
    const maskedOid = maskOrderId(rawOid).toLowerCase();
    const merch = normalizeStringField(ord.merchant || ord.advertiser || ord.campaign_name, 80).toLowerCase();
    if (merch) {
      if (!byOrderAndMerchant.has(rawOid + "|" + merch)) byOrderAndMerchant.set(rawOid + "|" + merch, ord);
      if (!byMaskedAndMerchant.has(maskedOid + "|" + merch)) byMaskedAndMerchant.set(maskedOid + "|" + merch, ord);
    }
    if (!byOrderOnly.has(rawOid)) byOrderOnly.set(rawOid, ord);
  }

  return txItems.map((tx) => {
    if (!tx || typeof tx !== "object") return tx;
    const parsedTx = parseAccessTradeTransactionString(tx.transaction_id);
    const txOrderRaw = normalizeStringField(tx.order_id || parsedTx.orderIdToken || tx.transaction_id, 120).toLowerCase();
    const txMasked = maskOrderId(txOrderRaw).toLowerCase();
    const txMerch = normalizeStringField(tx.merchant || tx.advertiser || tx.campaign_name, 80).toLowerCase();

    const match =
      (txMerch && byOrderAndMerchant.get(txOrderRaw + "|" + txMerch)) ||
      (txMerch && byMaskedAndMerchant.get(txMasked + "|" + txMerch)) ||
      byOrderOnly.get(txOrderRaw);

    if (!match) return tx;

    const merged = { ...tx };
    if (!merged.category_id && match.category_id != null && String(match.category_id).trim() !== "") {
      merged.category_id = match.category_id;
    }
    if (!merged.category_name && match.category_name) {
      merged.category_name = match.category_name;
    }
    if (!merged.click_time && match.click_time) {
      merged.click_time = match.click_time;
    }
    if (!merged.confirmed_time && match.confirmed_time) {
      merged.confirmed_time = match.confirmed_time;
    }
    if (!merged.estimation_approved_date && (match.estimation_approved_date || match.confirmed_time)) {
      merged.estimation_approved_date = match.estimation_approved_date || match.confirmed_time;
    }
    if (!merged.rejection_reason && (match.rejection_reason || match.reason_rejected || match.reason_reject)) {
      merged.rejection_reason = match.rejection_reason || match.reason_rejected || match.reason_reject;
    }
    if ((!Array.isArray(merged.products) || merged.products.length === 0) && Array.isArray(match.products)) {
      merged.products = match.products;
    }
    if (!merged.product_id && match.product_id) {
      merged.product_id = match.product_id;
    }
    if (!merged.product_name && match.product_name) {
      merged.product_name = match.product_name;
    }
    if (!merged.device_type && (match.device_type || match.device || match.top_device)) {
      merged.device_type = match.device_type || match.device || match.top_device;
    }
    if (!merged.browser && (match.browser || match.browsers)) {
      merged.browser = match.browser || match.browsers;
    }
    for (const sk of ["sub1", "sub2", "sub3", "sub4", "utm_source", "utm_medium", "utm_campaign", "utm_content"]) {
      if (!pickAtTrackingField(merged, sk)) {
        const mv = pickAtTrackingField(match, sk);
        if (mv) merged[sk] = mv;
      }
    }
    return merged;
  });
}

function mapAccessTradeItemToConversionRow(item) {
  if (!item || typeof item !== "object") return null;
  const rawConvId = item.conversion_id != null && item.conversion_id !== "" ? item.conversion_id : item.id;
  const convIdNum = Number(rawConvId);
  if (!Number.isFinite(convIdNum) || convIdNum <= 0 || !Number.isInteger(convIdNum)) {
    return null;
  }
  const sub2 = pickAtTrackingField(item, "sub2");
  const utmCampaign = pickAtTrackingField(item, "utm_campaign");
  const utmSource = pickAtTrackingField(item, "utm_source");
  const sub2Norm = sub2.trim().toLowerCase();
  const utmNorm = utmCampaign.trim().toLowerCase();
  const utmSrcNorm = utmSource.trim().toLowerCase();
  const knownRefs = new Set(
    Array.isArray(bridgeState && bridgeState.ctvList)
      ? bridgeState.ctvList.map((c) => (c && c.ref ? String(c.ref).trim().toLowerCase() : "")).filter(Boolean)
      : []
  );
  const matchedUtmSrc = !sub2Norm && !utmNorm && utmSrcNorm && knownRefs.has(utmSrcNorm) ? utmSrcNorm : "";
  const ctvRef = sub2Norm || utmNorm || matchedUtmSrc || null;
  let ctvSource = "none";
  if (sub2Norm && utmNorm) {
    ctvSource = sub2Norm === utmNorm ? "both" : "sub2";
  } else if (sub2Norm) {
    ctvSource = "sub2";
  } else if (utmNorm) {
    ctvSource = "utm_campaign";
  } else if (matchedUtmSrc) {
    ctvSource = "utm_source";
  }
  const ctvConflict = Boolean(sub2Norm && utmNorm && sub2Norm !== utmNorm);

  const rawStatus = Number(item.status);
  const statusInt = Number.isFinite(rawStatus) ? Math.trunc(rawStatus) : 0;
  const isConfInt = item.is_confirmed === true ? 1 : (Number.isFinite(Number(item.is_confirmed)) ? Math.trunc(Number(item.is_confirmed)) : 0);
  const rawOrderVal =
    item.order_value != null && item.order_value !== ""
      ? Number(item.order_value)
      : item.transaction_value != null && item.transaction_value !== ""
        ? Number(item.transaction_value)
        : Number(item.billing);
  const orderValue = Number.isFinite(rawOrderVal) ? rawOrderVal : 0;
  const rawComm = Number(item.commission);
  const commission = Number.isFinite(rawComm) ? rawComm : 0;

  const salesTime = ensureGmt7Iso(item.transaction_time || item.sales_time || item.click_time);
  const updateTime = ensureGmt7Iso(item.update_time || item.transaction_time || item.sales_time);
  const detail = extractOrderDetailMeta(item, item.tracking);
  const explicitOrder = item.order_id != null && String(item.order_id).trim() !== "" ? String(item.order_id).trim() : "";
  const rawOrderId = explicitOrder || detail.parsedTx.orderIdToken || String(item.transaction_id != null && item.transaction_id !== "" ? item.transaction_id : convIdNum).trim();
  const orderId = maskOrderId(rawOrderId);
  const advertiser = String(
    item.merchant ||
    item.campaign_name ||
    (item.campaign_id != null && item.campaign_id !== "" ? "Chiến dịch #" + item.campaign_id : "Sản phẩm tài chính")
  ).trim();

  return {
    conversion_id: convIdNum,
    sales_time: salesTime,
    order_id: orderId,
    order_value: orderValue,
    advertiser,
    commission,
    status: statusInt,
    is_confirmed: isConfInt,
    update_time: updateTime,
    utm_campaign: utmCampaign || null,
    sub2: sub2 || null,
    ctv_ref: ctvRef,
    ctv_source: ctvSource,
    ctv_conflict: ctvConflict,
    tracking: sanitizeTrackingForStorage({
      sub1: pickAtTrackingField(item, "sub1"),
      sub2,
      sub3: pickAtTrackingField(item, "sub3"),
      sub4: pickAtTrackingField(item, "sub4"),
      utm_source: pickAtTrackingField(item, "utm_source"),
      utm_medium: pickAtTrackingField(item, "utm_medium"),
      utm_campaign: utmCampaign,
      utm_content: pickAtTrackingField(item, "utm_content"),
      category_id: detail.categoryId,
      api_risk_level: detail.apiRiskLevel,
      click_time: detail.clickTime,
      est_approved_date: detail.estApprovedDate,
      product_id: detail.productId,
      product_name: detail.productName,
      product_qty: detail.productQty,
      status_detail_key: detail.statusDetailKey,
      status_detail: detail.statusDetailLabel,
      rejection_reason: detail.rejectionReason,
      device_type: detail.deviceType,
      browser: detail.browser
    }),
    synced_at: new Date().toISOString()
  };
}

async function upsertConversionsBatch(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { ok: true, count: 0 };
  const sanitizedRows = rows.map(sanitizeStoredConversionRow);
  let totalUpserted = 0;
  const batchSize = 200;
  for (let i = 0; i < sanitizedRows.length; i += batchSize) {
    const chunk = sanitizedRows.slice(i, i + batchSize);
    const res = await supabaseServiceFetch("conversions?on_conflict=conversion_id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify(chunk)
    });
    if (!res || !res.ok) {
      let detail = res ? "HTTP " + res.status : "Không kết nối được Supabase";
      try {
        if (res) {
          const txt = await res.text();
          if (txt) detail += ": " + txt.slice(0, 160);
        }
      } catch (_e) { }
      throw new Error("Ghi dữ liệu vào Supabase conversions thất bại (" + detail + ").");
    }
    totalUpserted += chunk.length;
  }
  return { ok: true, count: totalUpserted };
}

let lastBgConversionsUpsertAt = 0;
let bgConversionsUpsertInFlight = null;

async function upsertRecentTransactionsToConversionsBg(rawItems) {
  if (
    bridgeState.mode === "demo" ||
    !SUPABASE_URL ||
    !SUPABASE_SERVICE_ROLE_KEY ||
    !Array.isArray(rawItems) ||
    rawItems.length === 0
  ) {
    return 0;
  }
  const nowMs = Date.now();
  if (bgConversionsUpsertInFlight) return bgConversionsUpsertInFlight;
  if (nowMs - lastBgConversionsUpsertAt < 3 * 60000) return 0;

  bgConversionsUpsertInFlight = (async () => {
    try {
      const leadCtvMap = sanitizeLeadCtvMapServer(bridgeState.policy && bridgeState.policy.leadCtvMap);
      const mappedRows = [];
      for (const item of rawItems) {
        const row = mapAccessTradeItemToConversionRow(item);
        if (!row) continue;
        const cidStr = String(row.conversion_id);
        if (!row.ctv_ref && leadCtvMap[cidStr]) {
          row.ctv_ref = leadCtvMap[cidStr];
          row.ctv_source = "manual_map";
        }
        mappedRows.push(row);
      }
      if (mappedRows.length === 0) return 0;

      // Bảo toàn ctv_ref đã có sẵn trong bảng conversions (tránh ghi đè thành null)
      const idsNeedCheck = mappedRows
        .filter((r) => !r.ctv_ref)
        .map((r) => r.conversion_id)
        .slice(0, 200);
      if (idsNeedCheck.length > 0) {
        try {
          const exRes = await supabaseServiceFetch(
            `conversions?conversion_id=in.(${idsNeedCheck.join(",")})&select=conversion_id,ctv_ref,ctv_source`
          );
          if (exRes && exRes.ok) {
            const exRows = await exRes.json().catch(() => []);
            if (Array.isArray(exRows)) {
              const exMap = new Map(exRows.map((e) => [String(e.conversion_id), e]));
              for (const r of mappedRows) {
                if (!r.ctv_ref) {
                  const prev = exMap.get(String(r.conversion_id));
                  if (prev && prev.ctv_ref) {
                    r.ctv_ref = prev.ctv_ref;
                    if (prev.ctv_source) r.ctv_source = prev.ctv_source;
                  }
                }
              }
            }
          }
        } catch (_ignoreCheckErr) { }
      }

      const res = await upsertConversionsBatch(mappedRows);
      lastBgConversionsUpsertAt = Date.now();
      return res && res.count ? res.count : 0;
    } catch (_bgErr) {
      return 0;
    } finally {
      bgConversionsUpsertInFlight = null;
    }
  })();

  return bgConversionsUpsertInFlight;
}

async function scrubLegacyConversionsInSupabase() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return 0;
  const res = await supabaseServiceFetch("conversions?select=*&order=sales_time.desc&limit=1000");
  if (!res || !res.ok) return 0;
  const rows = await res.json().catch(() => null);
  if (!Array.isArray(rows) || rows.length === 0) return 0;

  const dirtyRows = [];
  for (const row of rows) {
    if (!row || row.conversion_id == null) continue;
    const rawOrderId = row.order_id != null ? String(row.order_id) : "";
    const parsedTx = parseAccessTradeTransactionString(rawOrderId);
    const maskedOrderId = rawOrderId ? maskOrderId(parsedTx.orderIdToken || rawOrderId) : "";
    const rawTracking = row.tracking && typeof row.tracking === "object" ? row.tracking : {};
    const hasExtraKey = Object.prototype.hasOwnProperty.call(rawTracking, "extra");
    if (rawOrderId !== maskedOrderId || hasExtraKey || Boolean(parsedTx.orderIdToken)) {
      dirtyRows.push(sanitizeStoredConversionRow(row));
    }
  }
  if (dirtyRows.length === 0) return 0;
  const resScrub = await upsertConversionsBatch(dirtyRows);
  return resScrub.count || 0;
}

async function enforceSharedSyncRateBudget(syncState) {
  if (!syncState.rate_budget || typeof syncState.rate_budget !== "object") {
    syncState.rate_budget = { last_request_at: "", recent_requests: [] };
  }
  const now = Date.now();
  const lastMs = syncState.rate_budget.last_request_at ? new Date(syncState.rate_budget.last_request_at).getTime() : 0;
  if (lastMs > 0 && now - lastMs < SYNC_PACE_MS) {
    await sleepMs(SYNC_PACE_MS - (now - lastMs));
  }

  let checkNow = Date.now();
  let recent = Array.isArray(syncState.rate_budget.recent_requests)
    ? syncState.rate_budget.recent_requests
      .map((t) => new Date(t).getTime())
      .filter((ms) => Number.isFinite(ms) && checkNow - ms < 60000)
      .sort((a, b) => a - b)
    : [];

  if (recent.length >= 10) {
    const waitForWindow = Math.max(0, 60000 - (checkNow - recent[0]) + 250);
    if (waitForWindow > 30000) {
      const err = new Error("Đã đạt ngưỡng 10 request/phút dùng chung của AccessTrade. Vui lòng thử lại sau " + Math.ceil(waitForWindow / 1000) + " giây.");
      err.statusCode = 429;
      err.retryAfterSec = Math.ceil(waitForWindow / 1000);
      throw err;
    }
    await sleepMs(waitForWindow);
    checkNow = Date.now();
    recent = recent.filter((ms) => checkNow - ms < 60000);
  }

  const stampIso = new Date().toISOString();
  recent.push(Date.now());
  syncState.rate_budget = {
    last_request_at: stampIso,
    recent_requests: recent.slice(-15).map((ms) => new Date(ms).toISOString())
  };
  await saveSyncStateRow(syncState);
}

async function fetchTransactionsSyncPageWithRetry(queryParams, accessKey, syncState, endpointPath = "/v1/transactions") {
  const maxAttempts = 4; // 1 initial + max 3 retries
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await enforceSharedSyncRateBudget(syncState);
    const upstreamUrl = new URL(AT_BASE + endpointPath);
    for (const [k, v] of Object.entries(queryParams)) {
      if (v != null && String(v) !== "") {
        upstreamUrl.searchParams.set(k, String(v));
      }
    }

    let response = null;
    let netErr = null;
    try {
      response = await fetch(upstreamUrl.toString(), {
        method: "GET",
        headers: {
          Authorization: "Token " + accessKey,
          "Content-Type": "application/json"
        },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
      });
    } catch (err) {
      netErr = err;
    }

    if (response && response.status === 429) {
      let retrySec = 10;
      try {
        const hdr = response.headers.get("retry-after");
        if (hdr && Number.isFinite(Number(hdr))) retrySec = Math.max(1, Number(hdr));
        const body429 = await response.json().catch(() => null);
        if (body429 && Number.isFinite(Number(body429.retry_after))) {
          retrySec = Math.max(1, Number(body429.retry_after));
        }
      } catch (_e) { }
      if (attempt < maxAttempts - 1) {
        const cappedWait = process.env.SYNC_TEST_FAST === "1"
          ? Math.min(200, retrySec * 10)
          : Math.min(30000, retrySec * 1000);
        await sleepMs(cappedWait);
        continue;
      }
      const err429 = new Error("AccessTrade giới hạn tốc độ (429). Vui lòng thử lại sau " + retrySec + " giây.");
      err429.statusCode = 429;
      throw err429;
    }

    const isRetryableHttp = response && (response.status === 502 || response.status === 503 || response.status === 504);
    if (netErr || isRetryableHttp) {
      if (attempt < maxAttempts - 1) {
        await sleepMs(SYNC_RETRY_DELAYS_MS[attempt] || 8000);
        continue;
      }
      const err5xx = new Error(
        netErr
          ? "Lỗi kết nối AccessTrade khi đồng bộ."
          : "AccessTrade tạm gián đoạn (HTTP " + response.status + ") sau 3 lần thử lại."
      );
      err5xx.statusCode = 502;
      throw err5xx;
    }

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        const authErr = new Error("Access Key trên máy chủ không hợp lệ hoặc hết quyền (HTTP " + response.status + ").");
        authErr.statusCode = 502;
        throw authErr;
      }
      const errHttp = new Error("AccessTrade trả về HTTP " + response.status + ".");
      errHttp.statusCode = 502;
      throw errHttp;
    }

    let payload;
    try {
      payload = await response.json();
    } catch (_jsonErr) {
      if (attempt < maxAttempts - 1) {
        await sleepMs(SYNC_RETRY_DELAYS_MS[attempt] || 8000);
        continue;
      }
      const parseErr = new Error("AccessTrade trả về JSON không hợp lệ.");
      parseErr.statusCode = 502;
      throw parseErr;
    }

    // Luôn kiểm tra success: false trước khi đọc data
    if (payload && payload.success === false) {
      if (attempt < maxAttempts - 1) {
        await sleepMs(SYNC_RETRY_DELAYS_MS[attempt] || 8000);
        continue;
      }
      const apiMsg = typeof payload.message === "string" && payload.message.trim()
        ? payload.message.trim()
        : "AccessTrade trả về success: false.";
      const failErr = new Error(apiMsg);
      failErr.statusCode = 502;
      throw failErr;
    }

    return Array.isArray(payload && payload.data) ? payload.data : [];
  }
  return [];
}

function buildBackfillWeeks60d(nowDate = new Date()) {
  const endMs = nowDate.getTime();
  const start60Ms = endMs - 60 * 86400000;
  const weeks = [];
  let cursorEnd = endMs;
  while (cursorEnd > start60Ms) {
    const cursorStart = Math.max(start60Ms, cursorEnd - 7 * 86400000);
    weeks.push({
      since: new Date(cursorStart).toISOString().replace(/\.\d{3}Z$/, "Z"),
      until: new Date(cursorEnd).toISOString().replace(/\.\d{3}Z$/, "Z")
    });
    cursorEnd = cursorStart;
  }
  return weeks;
}

async function fetchOrdersListForEnrichment(queryParams, accessKey, syncState) {
  try {
    const recent = Array.isArray(syncState && syncState.rate_budget && syncState.rate_budget.recent_requests)
      ? syncState.rate_budget.recent_requests.filter((t) => Date.now() - new Date(t).getTime() < 60000)
      : [];
    if (recent.length >= 9) {
      return [];
    }
    await enforceSharedSyncRateBudget(syncState);
    const upstreamUrl = new URL(AT_BASE + "/v1/order-list");
    for (const [k, v] of Object.entries(queryParams || {})) {
      if (v != null && String(v) !== "") {
        upstreamUrl.searchParams.set(k, String(v));
      }
    }
    const response = await fetch(upstreamUrl.toString(), {
      method: "GET",
      headers: {
        Authorization: "Token " + accessKey,
        "Content-Type": "application/json"
      },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
    if (!response || !response.ok) return [];
    const payload = await response.json().catch(() => null);
    if (!payload || payload.success === false || !Array.isArray(payload.data)) return [];
    return payload.data;
  } catch (_err) {
    return [];
  }
}

async function runConversionsSync({ mode = "incremental", source = "manual", weekIndex = 0, limit = 200, days = 7 } = {}) {
  if (!ENV_ACCESSTRADE_KEY) {
    const err = new Error("Chưa cấu hình biến môi trường ACCESSTRADE_KEY trên máy chủ.");
    err.statusCode = 500;
    throw err;
  }
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    const err = new Error("Chưa cấu hình SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY trên máy chủ.");
    err.statusCode = 500;
    throw err;
  }

  const normalizedMode = mode === "backfill" ? "backfill" : "incremental";
  const pageLimit = Math.min(300, Math.max(100, Math.round(Number(limit) || 200)));
  const syncState = (await getSyncStateRow()) || {};
  const nowMs = Date.now();

  if (
    syncState.lock &&
    syncState.lock.locked === true &&
    syncState.lock.expires_at &&
    new Date(syncState.lock.expires_at).getTime() > nowMs
  ) {
    const err = new Error("Đang có một tiến trình đồng bộ khác đang chạy (khóa chống chạy chồng). Vui lòng đợi hoàn tất.");
    err.statusCode = 409;
    throw err;
  }

  const runId = crypto.randomBytes(6).toString("hex");
  syncState.lock = {
    locked: true,
    locked_at: new Date(nowMs).toISOString(),
    expires_at: new Date(nowMs + SYNC_LOCK_TTL_MS).toISOString(),
    run_id: runId
  };
  await saveSyncStateRow(syncState);

  let upsertedCount = 0;
  let pagesFetched = 0;

  try {
    if (!Array.isArray(bridgeState.ctvList) || bridgeState.ctvList.length === 0) {
      const dbCtvs = await getCtvsFromSupabase().catch(() => null);
      if (Array.isArray(dbCtvs) && dbCtvs.length > 0) {
        bridgeState.ctvList = dbCtvs;
      } else {
        const dbSettings = await getSettingsFromSupabase().catch(() => null);
        if (dbSettings && Array.isArray(dbSettings.ctvList) && dbSettings.ctvList.length > 0) {
          bridgeState.ctvList = dbSettings.ctvList;
        }
      }
    }
    const allRows = [];
    if (normalizedMode === "incremental") {
      const syncDays = Math.min(30, Math.max(1, Math.round(Number(days) || 7)));
      const endDt = new Date();
      const startDt = new Date(endDt.getTime() - syncDays * 86400000); // Mặc định 7 ngày (tối đa 30 ngày <= giới hạn 31 ngày của AccessTrade)
      const startIso = startDt.toISOString().replace(/\.\d{3}Z$/, "Z");
      const endIso = endDt.toISOString().replace(/\.\d{3}Z$/, "Z");

      const rawTxItems = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const pageItems = await fetchTransactionsSyncPageWithRetry(
          {
            since: startIso,
            until: endIso,
            limit: pageLimit,
            page
          },
          ENV_ACCESSTRADE_KEY,
          syncState
        );
        pagesFetched += 1;
        for (const item of pageItems) {
          rawTxItems.push(item);
        }
        if (pageItems.length < pageLimit) break;
      }

      let enrichedItems = rawTxItems;
      if (rawTxItems.length > 0) {
        const orderListItems = await fetchOrdersListForEnrichment(
          { since: startIso, until: endIso, limit: pageLimit, page: 1 },
          ENV_ACCESSTRADE_KEY,
          syncState
        );
        if (orderListItems.length > 0) {
          enrichedItems = mergeOrderListIntoTransactionItems(rawTxItems, orderListItems);
        }
      }
      for (const item of enrichedItems) {
        const mapped = mapAccessTradeItemToConversionRow(item);
        if (mapped) allRows.push(mapped);
      }

      if (allRows.length > 0) {
        const resUp = await upsertConversionsBatch(allRows);
        upsertedCount = resUp.count;
      }
      await scrubLegacyConversionsInSupabase().catch(() => 0);

      const doneIso = new Date().toISOString();
      syncState.last_sync_at = doneIso;
      syncState.last_incremental_at = doneIso;
      syncState.last_mode = "incremental";
      syncState.last_source = source;
      syncState.last_status = "success";
      syncState.last_error = "";
      syncState.last_upserted = upsertedCount;
      return {
        ok: true,
        mode: "incremental",
        pagesFetched,
        upsertedCount,
        hasMore: false,
        syncState
      };
    } else {
      const weeks = buildBackfillWeeks60d(new Date());
      const targetWeekIdx = Math.max(0, Math.min(weeks.length - 1, Math.trunc(Number(weekIndex) || 0)));
      const targetWeek = weeks[targetWeekIdx];

      const rawTxItems = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const pageItems = await fetchTransactionsSyncPageWithRetry(
          {
            since: targetWeek.since,
            until: targetWeek.until,
            limit: pageLimit,
            page
          },
          ENV_ACCESSTRADE_KEY,
          syncState
        );
        pagesFetched += 1;
        for (const item of pageItems) {
          rawTxItems.push(item);
        }
        if (pageItems.length < pageLimit) break;
      }

      let enrichedItems = rawTxItems;
      if (rawTxItems.length > 0) {
        const orderListItems = await fetchOrdersListForEnrichment(
          { since: targetWeek.since, until: targetWeek.until, limit: pageLimit, page: 1 },
          ENV_ACCESSTRADE_KEY,
          syncState
        );
        if (orderListItems.length > 0) {
          enrichedItems = mergeOrderListIntoTransactionItems(rawTxItems, orderListItems);
        }
      }
      for (const item of enrichedItems) {
        const mapped = mapAccessTradeItemToConversionRow(item);
        if (mapped) allRows.push(mapped);
      }

      if (allRows.length > 0) {
        const resUp = await upsertConversionsBatch(allRows);
        upsertedCount = resUp.count;
      }
      await scrubLegacyConversionsInSupabase().catch(() => 0);

      const hasMore = targetWeekIdx + 1 < weeks.length;
      const doneIso = new Date().toISOString();
      syncState.last_sync_at = doneIso;
      syncState.last_backfill_at = doneIso;
      syncState.last_mode = "backfill";
      syncState.last_source = source;
      syncState.last_status = "success";
      syncState.last_error = "";
      syncState.last_upserted = upsertedCount;
      syncState.backfill_progress = {
        week_index: targetWeekIdx,
        total_weeks: weeks.length,
        completed: !hasMore,
        stopped_reason: ""
      };
      return {
        ok: true,
        mode: "backfill",
        weekIndex: targetWeekIdx,
        totalWeeks: weeks.length,
        weekRange: targetWeek,
        pagesFetched,
        upsertedCount,
        hasMore,
        nextWeekIndex: hasMore ? targetWeekIdx + 1 : null,
        syncState
      };
    }
  } catch (syncErr) {
    const errMsg = syncErr && syncErr.message ? String(syncErr.message) : "Lỗi đồng bộ không xác định.";
    syncState.last_mode = normalizedMode;
    syncState.last_source = source;
    syncState.last_status = "error";
    syncState.last_error = errMsg;
    if (normalizedMode === "backfill") {
      syncState.backfill_progress = {
        week_index: Math.trunc(Number(weekIndex) || 0),
        total_weeks: 9,
        completed: false,
        stopped_reason: errMsg
      };
    }
    throw syncErr;
  } finally {
    syncState.lock = {
      locked: false,
      locked_at: syncState.lock ? syncState.lock.locked_at : "",
      expires_at: "",
      run_id: runId
    };
    await saveSyncStateRow(syncState).catch(() => { });
  }
}

async function getConversionsFromSupabase({ ctvRef = "", aliasRefs = [], limit = 1000 } = {}) {
  const fetcher = SUPABASE_SERVICE_ROLE_KEY ? supabaseServiceFetch : supabaseFetch;
  if (!SUPABASE_URL || (!SUPABASE_SERVICE_ROLE_KEY && !SUPABASE_KEY)) return null;
  const maxRows = Math.min(2000, Math.max(1, Math.round(Number(limit) || 1000)));
  let pathStr = `conversions?select=*&order=sales_time.desc&limit=${maxRows}`;
  const allRefs = [];
  const seenRefs = new Set();
  const addRefFilter = (r) => {
    const clean = typeof r === "string" ? r.trim().toLowerCase() : "";
    if (clean && /^[a-z0-9_]{3,40}$/i.test(clean) && !seenRefs.has(clean)) {
      seenRefs.add(clean);
      allRefs.push(clean);
    }
  };
  addRefFilter(ctvRef);
  if (Array.isArray(aliasRefs)) {
    for (const a of aliasRefs) addRefFilter(a);
  }
  if (allRefs.length === 1) {
    const refSafe = encodeURIComponent(allRefs[0]);
    pathStr = `conversions?or=(ctv_ref.eq.${refSafe},sub2.ilike.${refSafe},utm_campaign.ilike.${refSafe})&select=*&order=sales_time.desc&limit=${maxRows}`;
  } else if (allRefs.length > 1) {
    const inList = allRefs.map((r) => encodeURIComponent(r)).join(",");
    const orParts = [`ctv_ref.in.(${inList})`];
    for (const r of allRefs) {
      const rs = encodeURIComponent(r);
      orParts.push(`sub2.ilike.${rs}`, `utm_campaign.ilike.${rs}`);
    }
    pathStr = `conversions?or=(${orParts.join(",")})&select=*&order=sales_time.desc&limit=${maxRows}`;
  }
  const res = await fetcher(pathStr, {
    headers: { Prefer: "count=exact" }
  });
  if (!res || !res.ok) return null;
  const rows = await res.json().catch(() => null);
  if (!Array.isArray(rows)) return null;
  const sanitizedRows = rows.map(sanitizeStoredConversionRow);
  let totalExact = sanitizedRows.length;
  const contentRange = res.headers.get("content-range") || "";
  const mRange = contentRange.match(/\/(\d+)$/);
  if (mRange && Number.isFinite(Number(mRange[1]))) {
    totalExact = Number(mRange[1]);
  }
  return { rows: sanitizedRows, totalInSupabase: totalExact };
}

function readJsonBody(req, maxBytes) {
  const limit = Number(maxBytes) || 16384;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        settled = true;
        const err = new Error("Dữ liệu gửi lên quá lớn.");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const objErr = new Error("Nội dung JSON phải là một đối tượng.");
          objErr.statusCode = 400;
          reject(objErr);
          return;
        }
        resolve(parsed);
      } catch (_parseErr) {
        const err = new Error("Nội dung gửi lên không phải JSON hợp lệ.");
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on("error", () => {
      if (settled) return;
      settled = true;
      const err = new Error("Không đọc được dữ liệu yêu cầu.");
      err.statusCode = 400;
      reject(err);
    });
  });
}

async function resolveEffectiveAccessKey(req) {
  const headerKeyRaw = req.headers["x-accesstrade-key"];
  const headerKey = typeof headerKeyRaw === "string" ? headerKeyRaw.trim() : "";
  if (headerKey) return headerKey;
  if (ENV_ACCESSTRADE_KEY) return ENV_ACCESSTRADE_KEY;
  if (bridgeState.mode !== "demo") {
    if (bridgeRuntimeKey) return bridgeRuntimeKey;
    if (SUPABASE_URL && SUPABASE_KEY) {
      const dbSet = await getSettingsFromSupabase().catch(() => null);
      if (dbSet && dbSet.accessKey) {
        bridgeRuntimeKey = dbSet.accessKey;
        return dbSet.accessKey;
      }
    }
  }
  return "";
}

function sendJson(res, statusCode, payload) {
  setCorsHeaders(res);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(payload));
}

function hashKey(key) {
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function pruneCacheIfNeeded() {
  const now = Date.now();
  for (const [key, entry] of cache.entries()) {
    if (now - entry.timestamp >= CACHE_TTL_MS) {
      cache.delete(key);
    }
  }
  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

async function fetchAccessTradeEndpoint(endpointPath, since, until, accessKey) {
  const allItems = [];

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const upstreamUrl = new URL(AT_BASE + endpointPath);
    const paramSince = /^\d{4}-\d{2}-\d{2}$/.test(since) ? since + "T00:00:00Z" : since;
    const paramUntil = /^\d{4}-\d{2}-\d{2}$/.test(until) ? until + "T23:59:59Z" : until;
    upstreamUrl.searchParams.set("since", paramSince);
    upstreamUrl.searchParams.set("until", paramUntil);
    upstreamUrl.searchParams.set("limit", String(PAGE_LIMIT));
    upstreamUrl.searchParams.set("page", String(page));

    let response;
    try {
      response = await fetch(upstreamUrl.toString(), {
        method: "GET",
        headers: {
          Authorization: "Token " + accessKey,
          "Content-Type": "application/json"
        },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
      });
    } catch (networkErr) {
      const msg =
        networkErr && networkErr.name === "TimeoutError"
          ? "Kết nối tới AccessTrade bị quá thời gian."
          : "Không thể kết nối tới máy chủ AccessTrade.";
      const err = new Error(msg);
      err.statusCode = 502;
      throw err;
    }

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        const authErr = new Error(
          "Access Key không hợp lệ hoặc không có quyền truy cập (HTTP " +
          response.status +
          "). Vui lòng kiểm tra lại tại pub.accesstrade.vn."
        );
        authErr.statusCode = 502;
        throw authErr;
      }
      if (response.status === 429) {
        const rateErr = new Error(
          "Vượt quá giới hạn 10 lượt/phút của AccessTrade (HTTP 429). Vui lòng thử lại sau 1 phút."
        );
        rateErr.statusCode = 502;
        throw rateErr;
      }

      let detail = "HTTP " + response.status;
      try {
        const errBody = await response.json();
        if (errBody && typeof errBody.message === "string" && errBody.message.trim()) {
          detail += " - " + errBody.message.trim();
        }
      } catch (_ignore) {
        // Không đọc được JSON lỗi từ upstream
      }
      const err = new Error("AccessTrade trả về lỗi (" + detail + ").");
      err.statusCode = 502;
      throw err;
    }

    let body;
    try {
      body = await response.json();
    } catch (_parseErr) {
      const err = new Error("Phản hồi từ AccessTrade không phải JSON hợp lệ.");
      err.statusCode = 502;
      throw err;
    }

    const pageItems = Array.isArray(body && body.data) ? body.data : [];
    for (let i = 0; i < pageItems.length; i += 1) {
      allItems.push(pageItems[i]);
    }

    if (pageItems.length < PAGE_LIMIT) {
      break;
    }
  }

  return allItems;
}

async function fetchAccessTradeTransactions(since, until, accessKey) {
  return fetchAccessTradeEndpoint("/v1/transactions", since, until, accessKey);
}

async function getCachedEndpointData(cachePrefix, endpointPath, since, until, accessKey) {
  const cacheKey = cachePrefix + since + "|" + until + "|" + hashKey(accessKey);
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return cached.data;
  }

  if (inFlight.has(cacheKey)) {
    return inFlight.get(cacheKey);
  }

  const promise = (async () => {
    try {
      const data = await fetchAccessTradeEndpoint(endpointPath, since, until, accessKey);
      pruneCacheIfNeeded();
      cache.set(cacheKey, {
        timestamp: Date.now(),
        data
      });
      return data;
    } finally {
      inFlight.delete(cacheKey);
    }
  })();

  inFlight.set(cacheKey, promise);
  return promise;
}

async function getCachedTransactions(since, until, accessKey) {
  return getCachedEndpointData("", "/v1/transactions", since, until, accessKey);
}

async function getCachedOrdersList(since, until, accessKey) {
  return getCachedEndpointData("orders|", "/v1/order-list", since, until, accessKey);
}

async function fetchMergedTransactionsAndOrders(since, until, accessKey) {
  const [txList, orderList] = await Promise.all([
    getCachedTransactions(since, until, accessKey),
    getCachedOrdersList(since, until, accessKey).catch(() => [])
  ]);
  if (Array.isArray(orderList) && orderList.length > 0) {
    return mergeOrderListIntoTransactionItems(txList, orderList);
  }
  return txList;
}

async function createAccessTradeTrackingLink({ campaignId, targetUrl, accessKey, extraSubs }) {
  const payload = {
    campaign_id: campaignId
  };
  if (targetUrl) {
    payload.urls = [targetUrl];
  }
  if (extraSubs && typeof extraSubs === "object") {
    for (const subKey of ["sub1", "sub2", "sub3", "sub4"]) {
      const subVal = typeof extraSubs[subKey] === "string" ? extraSubs[subKey].trim() : "";
      if (subVal) {
        payload[subKey] = subVal;
      }
    }
  }

  let response;
  try {
    response = await fetch(AT_BASE + "/v1/product_link/create", {
      method: "POST",
      headers: {
        Authorization: "Token " + accessKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
  } catch (networkErr) {
    const msg =
      networkErr && networkErr.name === "TimeoutError"
        ? "Kết nối tới AccessTrade bị quá thời gian."
        : "Không thể kết nối tới máy chủ AccessTrade.";
    const err = new Error(msg);
    err.statusCode = 502;
    throw err;
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      const authErr = new Error(
        "Access Key không hợp lệ hoặc không có quyền tạo link (HTTP " +
        response.status +
        "). Vui lòng kiểm tra lại tại pub.accesstrade.vn."
      );
      authErr.statusCode = 502;
      throw authErr;
    }
    if (response.status === 429) {
      const rateErr = new Error(
        "Vượt quá giới hạn lượt gọi API của AccessTrade (HTTP 429). Vui lòng thử lại sau 1 phút."
      );
      rateErr.statusCode = 502;
      throw rateErr;
    }

    let detail = "HTTP " + response.status;
    try {
      const errBody = await response.json();
      if (errBody && typeof errBody.message === "string" && errBody.message.trim()) {
        detail += " - " + errBody.message.trim();
      }
    } catch (_ignore) {
      // Không đọc được JSON lỗi từ upstream
    }
    const err = new Error("AccessTrade trả về lỗi khi tạo link (" + detail + ").");
    err.statusCode = 502;
    throw err;
  }

  let body;
  try {
    body = await response.json();
  } catch (_parseErr) {
    const err = new Error("Phản hồi tạo link từ AccessTrade không phải JSON hợp lệ.");
    err.statusCode = 502;
    throw err;
  }

  const data = body && body.data ? body.data : {};
  const successList = Array.isArray(data.success_link) ? data.success_link : [];
  if (successList.length > 0 && successList[0] && typeof successList[0].aff_link === "string") {
    return {
      aff_link: successList[0].aff_link,
      short_link: typeof successList[0].short_link === "string" ? successList[0].short_link : "",
      url_origin: typeof successList[0].url_origin === "string" ? successList[0].url_origin : ""
    };
  }

  const suspendList = Array.isArray(data.suspend_url) ? data.suspend_url : [];
  if (suspendList.length > 0) {
    const suspendErr = new Error(
      "Link đích hoặc chiến dịch này đang bị tạm ngưng tạo link trên AccessTrade."
    );
    suspendErr.statusCode = 502;
    throw suspendErr;
  }

  const errorList = Array.isArray(data.error_link) ? data.error_link : [];
  const msg =
    errorList.length > 0
      ? "AccessTrade không tạo được link cho chiến dịch/URL này. Hãy kiểm tra xem tài khoản đã đăng ký và được duyệt chiến dịch chưa."
      : typeof body.message === "string" && body.message.trim()
        ? body.message.trim()
        : "AccessTrade không trả về aff_link cho chiến dịch này.";
  const failErr = new Error(msg);
  failErr.statusCode = 502;
  throw failErr;
}

function getAllowedShortenerUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_err) {
    const err = new Error("Link rút gọn không hợp lệ.");
    err.statusCode = 400;
    throw err;
  }

  const host = parsed.hostname.toLowerCase();
  if (SHORTENER_TEST_BASE) {
    const testParsed = new URL(SHORTENER_TEST_BASE);
    if (parsed.origin === testParsed.origin) {
      return parsed;
    }
    if (ALLOWED_SHORTENER_HOSTS.has(host)) {
      return new URL(parsed.pathname + parsed.search, testParsed.origin);
    }
  }

  if (parsed.protocol !== "https:") {
    const protoErr = new Error("Link rút gọn phải sử dụng giao thức https://.");
    protoErr.statusCode = 400;
    throw protoErr;
  }
  if (!ALLOWED_SHORTENER_HOSTS.has(host)) {
    const hostErr = new Error(
      "Chỉ hỗ trợ giải mã link rút gọn của AccessTrade (shorten.asia, rutgon.me, s.isclix.com)."
    );
    hostErr.statusCode = 400;
    throw hostErr;
  }
  return parsed;
}

function isTrackedBridgePath(pathname) {
  return /^\/l\/([a-z0-9]{4,20})\/?$/i.test(String(pathname || ""));
}

function isAllowedTrackedBridgeHost(urlObj, allowedOrigin) {
  if (!urlObj || !isTrackedBridgePath(urlObj.pathname)) return false;
  if (SHORTENER_TEST_BASE) {
    try {
      const testParsed = new URL(SHORTENER_TEST_BASE);
      if (urlObj.origin === testParsed.origin) return true;
    } catch (_e) {
      // Bỏ qua
    }
  }
  if (allowedOrigin) {
    try {
      const allowedParsed = new URL(allowedOrigin);
      if (urlObj.origin === allowedParsed.origin) return true;
    } catch (_e) {
      // Bỏ qua
    }
  }
  const cfgViewBase =
    bridgeState && bridgeState.ctvLinkConfig && typeof bridgeState.ctvLinkConfig.viewBase === "string"
      ? bridgeState.ctvLinkConfig.viewBase.trim()
      : "";
  if (cfgViewBase) {
    try {
      const cfgParsed = new URL(cfgViewBase);
      if (urlObj.origin === cfgParsed.origin) return true;
    } catch (_e) {
      // Bỏ qua
    }
  }
  return false;
}

async function resolveAccessTradeShortLink(rawUrl, allowedOrigin) {
  let currentUrlObj = getAllowedShortenerUrl(rawUrl);

  for (let hop = 0; hop < MAX_SHORTENER_HOPS; hop += 1) {
    let response;
    try {
      response = await fetch(currentUrlObj.toString(), {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": "Mozilla/5.0",
          Purpose: "prefetch"
        },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
      });
    } catch (networkErr) {
      const msg =
        networkErr && networkErr.name === "TimeoutError"
          ? "Giải mã link rút gọn bị quá thời gian."
          : "Không thể kết nối tới dịch vụ link rút gọn.";
      const err = new Error(msg);
      err.statusCode = 502;
      throw err;
    }

    if (response.body && typeof response.body.cancel === "function") {
      response.body.cancel().catch(() => { });
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        const noLocErr = new Error("Link rút gọn không trả về địa chỉ chuyển hướng.");
        noLocErr.statusCode = 502;
        throw noLocErr;
      }
      const nextUrlObj = new URL(location, currentUrlObj);
      if (isAccessTradeTrackingHost(nextUrlObj.hostname)) {
        return {
          resolved_url: nextUrlObj.toString(),
          hops: hop + 1
        };
      }
      if (isAllowedTrackedBridgeHost(nextUrlObj, allowedOrigin)) {
        currentUrlObj = nextUrlObj;
        continue;
      }
      currentUrlObj = getAllowedShortenerUrl(nextUrlObj.toString());
      continue;
    }

    const noRedirErr = new Error(
      "Link rút gọn này không chuyển hướng tới link tracking AccessTrade (HTTP " + response.status + ")."
    );
    noRedirErr.statusCode = 502;
    throw noRedirErr;
  }

  const hopErr = new Error("Link rút gọn chuyển hướng quá nhiều lần.");
  hopErr.statusCode = 502;
  throw hopErr;
}

function resolveBrandShortPrefix(projectKey) {
  const raw = String(projectKey || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw === "dashboard" || raw === "dasboard") return "Dashboard";
  if (raw === "teamlead") return "TeamLead";
  if (raw === "tnex") return "Tnex";
  if (raw === "vpbank") return "VPBank";
  if (raw === "vietcredit") return "VietCredit";
  const cleaned = raw.replace(/[^a-z0-9]/gi, "");
  if (!cleaned) return "";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1, 14);
}

const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function buildIsGdCustomAlias(projectKey, seedInput = "", saltAttempt = 0) {
  const prefix = resolveBrandShortPrefix(projectKey);
  if (!prefix) return "";
  const suffixLen = prefix === "Dashboard" ? 8 : 6;
  const normalizedSeed = String(seedInput || "").trim();
  let suffix = "";
  if (normalizedSeed && Number(saltAttempt) < 2) {
    const hash = crypto
      .createHash("sha256")
      .update(`${prefix}|${normalizeComparableShortTargetUrl(normalizedSeed)}|${Number(saltAttempt) || 0}`, "utf8")
      .digest();
    for (let i = 0; i < suffixLen; i += 1) {
      suffix += BASE62_ALPHABET[hash[i] % BASE62_ALPHABET.length];
    }
  } else {
    const randSuffix = crypto.randomBytes(8).toString("base64url").replace(/[^A-Za-z0-9]/g, "").slice(0, suffixLen);
    suffix = randSuffix.length >= suffixLen ? randSuffix : crypto.randomBytes(Math.ceil(suffixLen / 2)).toString("hex").slice(0, suffixLen);
  }
  const combined = prefix + "_" + suffix;
  return combined.slice(0, 30);
}

async function requestIsGdCreate(endpoint) {
  let response;
  try {
    response = await fetch(endpoint, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": "DasboardFin/1.0" },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
  } catch (networkErr) {
    const msg =
      networkErr && networkErr.name === "TimeoutError"
        ? "Kết nối tới is.gd bị quá thời gian."
        : "Không thể kết nối tới dịch vụ rút gọn is.gd.";
    const err = new Error(msg);
    err.statusCode = 502;
    err.isNetwork = true;
    throw err;
  }

  let data = null;
  try {
    data = await response.json();
  } catch (_e) {
    data = null;
  }
  return { response, data };
}

async function shortenViaIsGd(fullUrl, projectKey = "") {
  const baseEndpoint = ISGD_API_BASE + "/create.php?format=json&url=" + encodeURIComponent(fullUrl);
  const brandPrefix = resolveBrandShortPrefix(projectKey);

  if (brandPrefix) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const alias = buildIsGdCustomAlias(projectKey, fullUrl, attempt);
      const customEndpoint = baseEndpoint + "&shorturl=" + encodeURIComponent(alias);
      const { response, data } = await requestIsGdCreate(customEndpoint);
      if (response.ok && data && typeof data.shorturl === "string" && /^https?:\/\//i.test(data.shorturl)) {
        return {
          short_url: data.shorturl.trim(),
          provider: "isgd",
          provider_label: "is.gd (" + brandPrefix + ")"
        };
      }
      const errMsgLower = String((data && data.errormessage) || "").toLowerCase();
      const isAliasCollision = (data && Number(data.errorcode) === 2) || errMsgLower.includes("already exists");
      if (!isAliasCollision) {
        break;
      }
    }
  }

  const { response, data } = await requestIsGdCreate(baseEndpoint);
  if (response.ok && data && typeof data.shorturl === "string" && /^https?:\/\//i.test(data.shorturl)) {
    return {
      short_url: data.shorturl.trim(),
      provider: "isgd",
      provider_label: "is.gd"
    };
  }

  const upstreamErr =
    data && typeof data.errormessage === "string" && data.errormessage.trim()
      ? data.errormessage.trim()
      : "HTTP " + response.status;
  const err = new Error("Dịch vụ rút gọn is.gd trả về lỗi (" + upstreamErr + ").");
  err.statusCode = 502;
  throw err;
}

async function shortenViaTinyUrl(fullUrl) {
  const endpoint = TINYURL_API_BASE + "/api-create.php?url=" + encodeURIComponent(fullUrl);
  let response;
  try {
    response = await fetch(endpoint, {
      method: "GET",
      headers: { "User-Agent": "DasboardFin/1.0" },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
  } catch (networkErr) {
    const msg =
      networkErr && networkErr.name === "TimeoutError"
        ? "Kết nối tới tinyurl.com bị quá thời gian."
        : "Không thể kết nối tới dịch vụ rút gọn tinyurl.com.";
    const err = new Error(msg);
    err.statusCode = 502;
    throw err;
  }

  const text = (await response.text().catch(() => "")).trim();
  if (response.ok && /^https?:\/\/(www\.)?tinyurl\.com\/[A-Za-z0-9_-]+$/i.test(text)) {
    return {
      short_url: text,
      provider: "tinyurl",
      provider_label: "TinyURL"
    };
  }

  const err = new Error("Dịch vụ rút gọn TinyURL trả về lỗi (HTTP " + response.status + ").");
  err.statusCode = 502;
  throw err;
}

function checkAffLinkCarriesSub(affLink, subField, subValue) {
  if (!subValue) return true;
  try {
    const parsed = new URL(affLink);
    return parsed.searchParams.get(subField) === subValue;
  } catch (_e) {
    return false;
  }
}

async function shortenViaAccessTrade({ campaignId, targetUrl, subField, subValue, fullUrlObj, accessKey }) {
  const extraSubs = {};
  for (const key of ["sub1", "sub2", "sub3", "sub4"]) {
    const existingVal = fullUrlObj.searchParams.get(key);
    if (existingVal) extraSubs[key] = existingVal;
  }
  if (subValue) {
    extraSubs[subField] = subValue;
  }

  const created = await createAccessTradeTrackingLink({
    campaignId,
    targetUrl,
    accessKey,
    extraSubs
  });

  if (!created.short_link || !/^https?:\/\//i.test(created.short_link)) {
    const noShortErr = new Error("AccessTrade không trả về short_link cho chiến dịch này.");
    noShortErr.statusCode = 502;
    throw noShortErr;
  }

  if (!checkAffLinkCarriesSub(created.aff_link, subField, subValue)) {
    const noSubErr = new Error(
      "Link rút gọn AccessTrade chưa gắn tham số " + subField + "=" + subValue + "."
    );
    noSubErr.statusCode = 502;
    throw noSubErr;
  }

  return {
    short_url: created.short_link,
    aff_link: created.aff_link,
    provider: "accesstrade",
    provider_label: "AccessTrade (" + new URL(created.short_link).hostname + ")"
  };
}

function extractRefFromTrackedUrlObj(urlObj) {
  if (!urlObj) return "";
  const m = String(urlObj.pathname || "").match(/^\/l\/([a-z0-9_]{3,40})(?:\/([a-z0-9_-]{2,30}))?\/?$/i);
  return m ? m[1] : "";
}

function extractProjectFromTrackedUrlObj(urlObj) {
  if (!urlObj) return "";
  const m = String(urlObj.pathname || "").match(/^\/l\/([a-z0-9_]{3,40})(?:\/([a-z0-9_-]{2,30}))?\/?$/i);
  if (m && m[2]) return m[2].toLowerCase();
  const qProj = (urlObj.searchParams.get("p") || urlObj.searchParams.get("project") || "").trim().toLowerCase();
  return qProj;
}

function extractViewCodeFromDashboardUrlObj(urlObj) {
  if (!urlObj) return "";
  const m = String(urlObj.pathname || "").match(/^\/(?:xem|x)\/([a-z0-9]{10,64})\/?$/i);
  if (m) return m[1];
  const qCode = (urlObj.searchParams.get("c") || urlObj.searchParams.get("view") || "").trim();
  return /^[a-z0-9]{10,64}$/i.test(qCode) ? qCode : "";
}

function extractShortTargetIdentity(rawUrl, fallbackProjectKey = "", fallbackSubValue = "") {
  const normUrl = normalizeComparableShortTargetUrl(rawUrl);
  try {
    const parsed = new URL(normUrl);
    const origin = parsed.origin.toLowerCase();
    const viewCode = extractViewCodeFromDashboardUrlObj(parsed);
    if (viewCode) {
      return {
        kind: "dashboard",
        viewCode: viewCode.toLowerCase(),
        projectKey: "dashboard",
        ref: "",
        origin,
        normalizedUrl: normUrl
      };
    }
    const bridgeRef = extractRefFromTrackedUrlObj(parsed);
    if (bridgeRef) {
      const bridgeProj = extractProjectFromTrackedUrlObj(parsed) || fallbackProjectKey || "vietcredit";
      return {
        kind: "sales_bridge",
        viewCode: "",
        projectKey: String(bridgeProj || "vietcredit").trim().toLowerCase(),
        ref: bridgeRef.toLowerCase(),
        origin,
        normalizedUrl: normUrl
      };
    }
    const atRef =
      parsed.searchParams.get("sub2") ||
      parsed.searchParams.get("sub1") ||
      parsed.searchParams.get("sub3") ||
      parsed.searchParams.get("sub4") ||
      fallbackSubValue ||
      "";
    return {
      kind: "sales_at",
      viewCode: "",
      projectKey: String(fallbackProjectKey || "").trim().toLowerCase(),
      ref: String(atRef || "").trim().toLowerCase(),
      origin,
      normalizedUrl: normUrl
    };
  } catch (_e) {
    return {
      kind: "other",
      viewCode: "",
      projectKey: String(fallbackProjectKey || "").trim().toLowerCase(),
      ref: String(fallbackSubValue || "").trim().toLowerCase(),
      origin: "",
      normalizedUrl: normUrl
    };
  }
}

function isProviderCompatibleWithCachedEntry(requestedProvider, entry, entryKey) {
  const reqProv = String(requestedProvider || "auto").toLowerCase();
  const entryProv = String((entry && entry.provider) || "").toLowerCase();
  const isAtEntry = entryProv === "accesstrade" || String(entryKey || "").startsWith("short_accesstrade|");
  if (reqProv === "accesstrade") {
    return isAtEntry;
  }
  if (reqProv === "tinyurl") {
    return entryProv === "tinyurl";
  }
  if (reqProv === "isgd") {
    return !entryProv || entryProv === "isgd";
  }
  return true;
}

function resolveKeyTargetUrlFromEntry(entryKey, entry) {
  if (entry && typeof entry.fullUrl === "string" && entry.fullUrl.trim()) {
    return entry.fullUrl.trim();
  }
  const idx = String(entryKey || "").indexOf("|");
  return idx >= 0 ? String(entryKey).slice(idx + 1).trim() : "";
}

function findExistingShortLinkEntry({
  shortLinksMap,
  fullUrl,
  provider = "auto",
  projectKey = "",
  subValue = "",
  allowRefresh = false
}) {
  if (allowRefresh) return null;
  const map = shortLinksMap && typeof shortLinksMap === "object" ? shortLinksMap : {};
  const cand = extractShortTargetIdentity(fullUrl, projectKey, subValue);
  for (const key of Object.keys(map)) {
    const entry = map[key];
    if (!entry || typeof entry !== "object" || typeof entry.shortUrl !== "string") continue;
    const shortUrlTrim = entry.shortUrl.trim();
    if (!/^https?:\/\/\S+/i.test(shortUrlTrim)) continue;
    if (!isProviderCompatibleWithCachedEntry(provider, entry, key)) continue;
    const entryFull = resolveKeyTargetUrlFromEntry(key, entry);
    if (!entryFull) continue;
    const ent = extractShortTargetIdentity(entryFull, "", "");
    const exactUrlMatch = ent.normalizedUrl && cand.normalizedUrl && ent.normalizedUrl === cand.normalizedUrl;
    const sameDashView =
      cand.kind === "dashboard" &&
      ent.kind === "dashboard" &&
      Boolean(cand.viewCode) &&
      ent.viewCode === cand.viewCode;
    const sameTrackedBridge =
      cand.kind === "sales_bridge" &&
      ent.kind === "sales_bridge" &&
      Boolean(cand.ref) &&
      ent.ref === cand.ref &&
      ent.projectKey === cand.projectKey &&
      ent.origin === cand.origin;
    if (exactUrlMatch || sameDashView || sameTrackedBridge) {
      return {
        key,
        entry: {
          shortUrl: shortUrlTrim,
          fullUrl: entryFull,
          provider: entry.provider || (/tinyurl\.com/i.test(shortUrlTrim) ? "tinyurl" : "isgd"),
          providerLabel: entry.providerLabel || (/is\.gd\/Dashboard_/i.test(shortUrlTrim) ? "is.gd (Dashboard)" : "Link rút gọn")
        }
      };
    }
  }
  return null;
}

async function hydrateBridgeSettingsFromSupabase(force = false) {
  if (bridgeState.mode === "demo" || !SUPABASE_URL || !SUPABASE_KEY) return null;
  try {
    const dbSettings = await getSettingsFromSupabase();
    if (!dbSettings || typeof dbSettings !== "object") return null;
    if (dbSettings.policy) bridgeState.policy = { ...bridgeState.policy, ...dbSettings.policy };
    if (dbSettings.ctvLinkConfig) {
      bridgeState.ctvLinkConfig = mergeCtvLinkConfigs(bridgeState.ctvLinkConfig, dbSettings.ctvLinkConfig, force !== true);
    }
    if (dbSettings.ctvShortLinks) {
      bridgeState.ctvShortLinks = mergeShortLinksImmutable(dbSettings.ctvShortLinks, bridgeState.ctvShortLinks);
    }
    if (dbSettings.legacyViews) {
      bridgeState.legacyViews = mergeLegacyViewsMaps(dbSettings.legacyViews, bridgeState.legacyViews);
    }
    if (dbSettings.accessKey && !bridgeRuntimeKey) {
      bridgeRuntimeKey = dbSettings.accessKey;
    }
    return dbSettings;
  } catch (_e) {
    return null;
  }
}

async function persistBridgeSettingsSafe({ deleteShortKeys = [], revokeLegacyRef = "" } = {}) {
  if (bridgeState.mode === "demo" || !SUPABASE_URL || !SUPABASE_KEY) return false;
  try {
    const latestDb = await getSettingsFromSupabase().catch(() => null);
    let baseShort = latestDb && latestDb.ctvShortLinks ? sanitizeShortLinksMap(latestDb.ctvShortLinks) : {};
    for (const delKey of deleteShortKeys) {
      if (delKey) delete baseShort[delKey];
    }
    const mergedShortLinks = mergeShortLinksImmutable(baseShort, bridgeState.ctvShortLinks);
    bridgeState.ctvShortLinks = mergedShortLinks;

    let baseLegacy = latestDb && latestDb.legacyViews ? sanitizeLegacyViewsMap(latestDb.legacyViews) : {};
    let mergedLegacy = mergeLegacyViewsMaps(baseLegacy, bridgeState.legacyViews);
    const revokeRefLower = String(revokeLegacyRef || "").trim().toLowerCase();
    if (revokeRefLower) {
      delete mergedLegacy[revokeRefLower];
    }
    bridgeState.legacyViews = mergedLegacy;

    const mergedConfig =
      latestDb && latestDb.ctvLinkConfig
        ? mergeCtvLinkConfigs(latestDb.ctvLinkConfig, bridgeState.ctvLinkConfig, true)
        : bridgeState.ctvLinkConfig;

    return await saveSettingsToSupabase({
      mode: bridgeState.mode,
      policy: bridgeState.policy && Object.keys(bridgeState.policy).length > 0 ? bridgeState.policy : (latestDb && latestDb.policy) || bridgeState.policy,
      ctvLinkConfig: mergedConfig,
      ctvShortLinks: mergedShortLinks,
      legacyViews: mergedLegacy,
      accessKey: bridgeRuntimeKey || bridgeState.accessKey || (latestDb && latestDb.accessKey) || "",
      ctvList: Array.isArray(bridgeState.ctvList) && bridgeState.ctvList.length > 0 ? bridgeState.ctvList : ((latestDb && latestDb.ctvList) || [])
    });
  } catch (_e) {
    return false;
  }
}

async function resolveLegacyViewInput(rawInput, allowedOrigin = "") {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) {
    const emptyErr = new Error("Vui lòng dán link Dashboard cũ (hoặc mã xem 24 ký tự) của CTV.");
    emptyErr.statusCode = 400;
    throw emptyErr;
  }
  if (/^[a-z0-9]{10,40}$/i.test(trimmed)) {
    return {
      viewCode: trimmed.toLowerCase(),
      shortUrl: "",
      resolvedUrl: "",
      provider: "",
      providerLabel: ""
    };
  }
  const normalizedUrlStr = /^https?:\/\//i.test(trimmed) ? trimmed : "https://" + trimmed;
  let parsed;
  try {
    parsed = new URL(normalizedUrlStr);
  } catch (_e) {
    const parseErr = new Error("Link Dashboard cũ không hợp lệ.");
    parseErr.statusCode = 400;
    throw parseErr;
  }
  const directCode = extractViewCodeFromDashboardUrlObj(parsed);
  if (directCode) {
    return {
      viewCode: directCode.toLowerCase(),
      shortUrl: "",
      resolvedUrl: parsed.toString(),
      provider: "",
      providerLabel: ""
    };
  }

  // Kiểm tra trong kho ctvShortLinks trước để hỗ trợ tra ngược ngay cả khi dịch vụ rút gọn gián đoạn
  const normShortCompare = normalizeComparableShortUrlOnly(parsed.toString());
  for (const key of Object.keys(bridgeState.ctvShortLinks || {})) {
    const entry = bridgeState.ctvShortLinks[key];
    if (!entry || typeof entry.shortUrl !== "string") continue;
    if (normalizeComparableShortUrlOnly(entry.shortUrl) === normShortCompare) {
      const targetUrl = resolveKeyTargetUrlFromEntry(key, entry);
      try {
        const targetObj = new URL(targetUrl);
        const cachedCode = extractViewCodeFromDashboardUrlObj(targetObj);
        if (cachedCode) {
          return {
            viewCode: cachedCode.toLowerCase(),
            shortUrl: parsed.toString(),
            resolvedUrl: targetObj.toString(),
            provider: entry.provider || "isgd",
            providerLabel: entry.providerLabel || "is.gd (Dashboard)"
          };
        }
      } catch (_ignoreCacheUrl) { }
    }
  }

  let currentUrlObj = getAllowedShortenerUrl(parsed.toString());
  for (let hop = 0; hop < MAX_SHORTENER_HOPS; hop += 1) {
    let response;
    try {
      response = await fetch(currentUrlObj.toString(), {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": "Mozilla/5.0",
          Purpose: "prefetch"
        },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
      });
    } catch (netErr) {
      const msg =
        netErr && netErr.name === "TimeoutError"
          ? "Giải mã link rút gọn bị quá thời gian."
          : "Không thể kết nối tới dịch vụ link rút gọn để kiểm tra mã cũ.";
      const err = new Error(msg);
      err.statusCode = 502;
      throw err;
    }
    if (response.body && typeof response.body.cancel === "function") {
      response.body.cancel().catch(() => { });
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) break;
      const nextUrlObj = new URL(location, currentUrlObj);
      const nextViewCode = extractViewCodeFromDashboardUrlObj(nextUrlObj);
      if (nextViewCode) {
        const cleanShort = parsed.toString();
        const isTiny = /tinyurl\.com/i.test(parsed.hostname);
        return {
          viewCode: nextViewCode.toLowerCase(),
          shortUrl: cleanShort,
          resolvedUrl: nextUrlObj.toString(),
          provider: isTiny ? "tinyurl" : "isgd",
          providerLabel: isTiny ? "TinyURL" : "is.gd (Dashboard)"
        };
      }
      if (allowedOrigin) {
        try {
          const allowedParsed = new URL(allowedOrigin);
          if (nextUrlObj.origin === allowedParsed.origin) {
            currentUrlObj = nextUrlObj;
            continue;
          }
        } catch (_ignoreAllowed) { }
      }
      currentUrlObj = getAllowedShortenerUrl(nextUrlObj.toString());
      continue;
    }
    break;
  }

  const notDashErr = new Error(
    "Link rút gọn này không chuyển hướng tới trang Dashboard CTV (/xem/...). Hãy mở link trên trình duyệt và dán trực tiếp địa chỉ /xem/... hoặc mã xem."
  );
  notDashErr.statusCode = 400;
  throw notDashErr;
}

async function createShortTrackingLink({
  fullUrl,
  provider,
  campaignId,
  targetUrl,
  subField,
  subValue,
  projectKey,
  accessKey,
  forceRefresh = false
}) {
  let fullUrlObj;
  try {
    fullUrlObj = new URL(fullUrl);
  } catch (_e) {
    const urlErr = new Error("Link bán hàng gốc không hợp lệ.");
    urlErr.statusCode = 400;
    throw urlErr;
  }

  if (fullUrlObj.protocol !== "https:" && fullUrlObj.protocol !== "http:") {
    const protoErr = new Error("Link bán hàng gốc phải bắt đầu bằng https:// hoặc http://.");
    protoErr.statusCode = 400;
    throw protoErr;
  }

  const isAtTracking = isAccessTradeTrackingHost(fullUrlObj.hostname);
  const trackedRefInPath = extractRefFromTrackedUrlObj(fullUrlObj);
  const isTrackedBridgeUrl = Boolean(trackedRefInPath);
  const dashboardViewCode = extractViewCodeFromDashboardUrlObj(fullUrlObj);
  const isDashboardViewUrl = Boolean(dashboardViewCode);
  const tlMatch = String(fullUrlObj.pathname || "").match(/^\/tl\/([a-z0-9]{12,40})\/?$/i);
  const teamLeadViewCode = tlMatch && tlMatch[1] ? tlMatch[1].toLowerCase() : "";
  const isTeamLeadViewUrl = Boolean(teamLeadViewCode);

  if (!isAtTracking && !isTrackedBridgeUrl && !isDashboardViewUrl && !isTeamLeadViewUrl) {
    const hostErr = new Error(
      "Chỉ hỗ trợ rút gọn link tracking AccessTrade (go.isclix.com / click.accesstrade.vn), link đếm nhấp (/l/<mã>), link dashboard CTV (/xem/<mã>) hoặc cổng Team Lead (/tl/<mã>)."
    );
    hostErr.statusCode = 400;
    throw hostErr;
  }

  if (isAtTracking && subValue && fullUrlObj.searchParams.get(subField) !== subValue) {
    const mismatchErr = new Error(
      "Link đầy đủ chưa chứa đúng tham số " + subField + "=" + subValue + "."
    );
    mismatchErr.statusCode = 400;
    throw mismatchErr;
  }

  if (isTrackedBridgeUrl) {
    if (subValue && trackedRefInPath.toLowerCase() !== subValue.toLowerCase()) {
      const refMismatchErr = new Error(
        "Link đếm lượt nhấp (/l/...) chưa khớp mã CTV " + subValue + "."
      );
      refMismatchErr.statusCode = 400;
      throw refMismatchErr;
    }
    const hostLower = fullUrlObj.hostname.toLowerCase();
    const isLoopback = hostLower === "localhost" || hostLower === "127.0.0.1";
    if (fullUrlObj.protocol !== "https:" && !isLoopback && !SHORTENER_TEST_BASE) {
      const bridgeProtoErr = new Error("Link đếm lượt nhấp phải dùng giao thức https:// để rút gọn.");
      bridgeProtoErr.statusCode = 400;
      throw bridgeProtoErr;
    }
  }

  if (isDashboardViewUrl || isTeamLeadViewUrl) {
    const viewHostLower = fullUrlObj.hostname.toLowerCase();
    const isViewLoopback = viewHostLower === "localhost" || viewHostLower === "127.0.0.1";
    if (fullUrlObj.protocol !== "https:" && !isViewLoopback && !SHORTENER_TEST_BASE) {
      const viewProtoErr = new Error(
        isTeamLeadViewUrl
          ? "Link cổng Team Lead phải dùng giao thức https:// để rút gọn."
          : "Link dashboard CTV phải dùng giao thức https:// để rút gọn."
      );
      viewProtoErr.statusCode = 400;
      throw viewProtoErr;
    }
  }

  const normalizedProvider =
    provider === "accesstrade" || provider === "isgd" || provider === "tinyurl"
      ? provider
      : "auto";
  const effectiveProjectKey =
    (isDashboardViewUrl ? "dashboard" : (isTeamLeadViewUrl ? "teamlead" : String(projectKey || "").trim().toLowerCase())) ||
    extractProjectFromTrackedUrlObj(fullUrlObj);

  // Nạp ctvShortLinks mới nhất từ Supabase trước khi tạo link mới để bảo đảm link đã tạo không bao giờ bị sinh link thứ hai
  await hydrateBridgeSettingsFromSupabase(false);

  if (isTeamLeadViewUrl) {
    const matchedTl = await findTeamLeadByViewCode(teamLeadViewCode);
    if (!matchedTl) {
      const tlNotFoundErr = new Error("Không tìm thấy cổng Team Lead tương ứng để rút gọn.");
      tlNotFoundErr.statusCode = 404;
      throw tlNotFoundErr;
    }
  }

  if (!forceRefresh) {
    const existingCached = findExistingShortLinkEntry({
      shortLinksMap: bridgeState.ctvShortLinks,
      fullUrl: fullUrlObj.toString(),
      provider: normalizedProvider,
      projectKey: effectiveProjectKey,
      subValue,
      allowRefresh: false
    });
    if (existingCached) {
      return {
        short_url: existingCached.entry.shortUrl,
        provider: existingCached.entry.provider,
        provider_label: existingCached.entry.providerLabel,
        full_url: fullUrlObj.toString(),
        sub_field: subField,
        sub_value: subValue,
        verified_tracking: true,
        cached: true
      };
    }
  }

  const saveAndReturnCreated = async (resPayload, modePrefix) => {
    const canonicalFull = resPayload.full_url || fullUrlObj.toString();
    const storeMode = (isDashboardViewUrl || isTeamLeadViewUrl) ? "short_auto" : modePrefix;
    const storeKey = `${storeMode}|${canonicalFull}`;
    const deleteKeys = [];
    if (forceRefresh) {
      const targetNorm = normalizeComparableShortTargetUrl(canonicalFull);
      for (const existingKey of Object.keys(bridgeState.ctvShortLinks || {})) {
        const ent = bridgeState.ctvShortLinks[existingKey];
        const entTarget = resolveKeyTargetUrlFromEntry(existingKey, ent);
        if (normalizeComparableShortTargetUrl(entTarget) === targetNorm && existingKey !== storeKey) {
          deleteKeys.push(existingKey);
          delete bridgeState.ctvShortLinks[existingKey];
        }
      }
    }
    bridgeState.ctvShortLinks[storeKey] = {
      shortUrl: resPayload.short_url,
      fullUrl: canonicalFull,
      provider: resPayload.provider || "",
      providerLabel: resPayload.provider_label || "Link rút gọn",
      createdAt: new Date().toISOString(),
      ...(forceRefresh ? { forceUpdated: true } : {})
    };
    saveBridgeStateToDisk();
    await persistBridgeSettingsSafe({ deleteShortKeys: deleteKeys });
    bridgeState.ctvShortLinks = stripForceFlagsFromShortLinks(bridgeState.ctvShortLinks);
    return resPayload;
  };

  if (normalizedProvider === "accesstrade") {
    if (isTrackedBridgeUrl || isDashboardViewUrl || isTeamLeadViewUrl) {
      const atBridgeErr = new Error(
        "Chế độ rút gọn chính chủ AccessTrade (shorten.asia) đi thẳng qua AccessTrade nên không qua link /l/<mã>. Hãy chọn 'Tự động' hoặc 'is.gd'."
      );
      atBridgeErr.statusCode = 400;
      throw atBridgeErr;
    }
    if (!accessKey) {
      const noKeyErr = new Error(
        "Cần dán Access Key trong mục Cài đặt để tạo link rút gọn chính chủ AccessTrade (shorten.asia)."
      );
      noKeyErr.statusCode = 400;
      throw noKeyErr;
    }
    if (!/^\d{4,30}$/.test(campaignId)) {
      const noCampErr = new Error(
        "Cần có Mã chiến dịch (dãy số) hợp lệ để gọi API rút gọn AccessTrade."
      );
      noCampErr.statusCode = 400;
      throw noCampErr;
    }
    const atRes = await shortenViaAccessTrade({
      campaignId,
      targetUrl,
      subField,
      subValue,
      fullUrlObj,
      accessKey
    });
    return await saveAndReturnCreated({
      short_url: atRes.short_url,
      provider: atRes.provider,
      provider_label: atRes.provider_label,
      full_url: atRes.aff_link || fullUrlObj.toString(),
      sub_field: subField,
      sub_value: subValue,
      verified_tracking: true
    }, "short_accesstrade");
  }

  if (normalizedProvider === "isgd") {
    try {
      const isgdRes = await shortenViaIsGd(fullUrlObj.toString(), effectiveProjectKey);
      return await saveAndReturnCreated({
        short_url: isgdRes.short_url,
        provider: isgdRes.provider,
        provider_label: isgdRes.provider_label,
        full_url: fullUrlObj.toString(),
        sub_field: subField,
        sub_value: subValue,
        verified_tracking: true
      }, "short_isgd");
    } catch (_isgdFallbackErr) {
      const tinyFallback = await shortenViaTinyUrl(fullUrlObj.toString());
      return await saveAndReturnCreated({
        short_url: tinyFallback.short_url,
        provider: tinyFallback.provider,
        provider_label: tinyFallback.provider_label,
        full_url: fullUrlObj.toString(),
        sub_field: subField,
        sub_value: subValue,
        verified_tracking: true
      }, "short_isgd");
    }
  }

  if (normalizedProvider === "tinyurl") {
    const tinyRes = await shortenViaTinyUrl(fullUrlObj.toString());
    return await saveAndReturnCreated({
      short_url: tinyRes.short_url,
      provider: tinyRes.provider,
      provider_label: tinyRes.provider_label,
      full_url: fullUrlObj.toString(),
      sub_field: subField,
      sub_value: subValue,
      verified_tracking: true
    }, "short_tinyurl");
  }

  // Chế độ "auto": nếu có projectKey (muốn gắn thương hiệu) hoặc là link /l/<mã> thì dùng is.gd để giữ thương hiệu/tracking; ngược lại ưu tiên shorten.asia nếu có key
  if (!effectiveProjectKey && isAtTracking && accessKey && /^\d{4,30}$/.test(campaignId)) {
    try {
      const atAutoRes = await shortenViaAccessTrade({
        campaignId,
        targetUrl,
        subField,
        subValue,
        fullUrlObj,
        accessKey
      });
      return await saveAndReturnCreated({
        short_url: atAutoRes.short_url,
        provider: atAutoRes.provider,
        provider_label: atAutoRes.provider_label,
        full_url: atAutoRes.aff_link || fullUrlObj.toString(),
        sub_field: subField,
        sub_value: subValue,
        verified_tracking: true
      }, "short_auto");
    } catch (_ignoreAtAutoErr) {
      // Nếu AccessTrade API lỗi hoặc không giữ sub2, fallback an toàn sang is.gd với full_url đã có sẵn sub2
    }
  }

  try {
    const isgdAuto = await shortenViaIsGd(fullUrlObj.toString(), effectiveProjectKey);
    return await saveAndReturnCreated({
      short_url: isgdAuto.short_url,
      provider: isgdAuto.provider,
      provider_label: isgdAuto.provider_label,
      full_url: fullUrlObj.toString(),
      sub_field: subField,
      sub_value: subValue,
      verified_tracking: true
    }, "short_auto");
  } catch (_isgdErr) {
    const tinyAuto = await shortenViaTinyUrl(fullUrlObj.toString());
    return await saveAndReturnCreated({
      short_url: tinyAuto.short_url,
      provider: tinyAuto.provider,
      provider_label: tinyAuto.provider_label,
      full_url: fullUrlObj.toString(),
      sub_field: subField,
      sub_value: subValue,
      verified_tracking: true
    }, "short_auto");
  }
}

function serveHtmlFile(res, filePath, missingMsg) {
  fs.readFile(filePath, "utf8", (err, html) => {
    if (err) {
      sendJson(res, 500, { error: missingMsg });
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "Referrer-Policy": "no-referrer"
    });
    res.end(html);
  });
}

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return (req.socket && req.socket.remoteAddress) || "local";
}

function checkViewRateLimit(req) {
  const ip = getClientIp(req);
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxHits = 60;
  let entry = viewRateMap.get(ip);
  if (!entry || now - entry.windowStart >= windowMs) {
    entry = { windowStart: now, count: 1 };
    if (viewRateMap.size > 500) viewRateMap.clear();
    viewRateMap.set(ip, entry);
    return true;
  }
  entry.count += 1;
  return entry.count <= maxHits;
}

function normalizeRiskTier(rawVal) {
  const s = String(rawVal || "").trim().toLowerCase();
  if (s === "low" || s === "medium" || s === "high") return s;
  return "";
}

function normalizeCtvFieldServer(rawVal) {
  const s = String(rawVal || "").trim().toLowerCase();
  return s === "sub1" || s === "sub2" || s === "sub3" || s === "sub4" ? s : "sub2";
}

function mapServerLeadStatus(statusVal, confirmedVal) {
  const statusNum = Number(statusVal);
  const isConfirmed =
    confirmedVal === true ||
    Number(confirmedVal) === 1 ||
    String(confirmedVal).toLowerCase() === "true";
  if (statusNum === 2) return "cancelled";
  if (statusNum === 1 && isConfirmed) return "confirmed";
  if (statusNum === 1) return "approved";
  return "pending";
}

function mapViewOrderStatus(statusKey) {
  if (statusKey === "confirmed" || statusKey === "reconciled") return "reconciled";
  if (statusKey === "approved") return "approved";
  if (statusKey === "cancelled") return "cancelled";
  return "pending";
}

function formatServerYmdGmt7(dateObj) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(dateObj);
}

function resolveRequestOrigin(req) {
  const rawProto = req.headers["x-forwarded-proto"];
  const protoHeader = typeof rawProto === "string" ? rawProto.split(",")[0].trim().toLowerCase() : "";
  const rawHost = req.headers["x-forwarded-host"] || req.headers["host"] || "";
  const host = typeof rawHost === "string" ? rawHost.split(",")[0].trim() : "";
  if (!host) return "";
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const proto = protoHeader === "https" || protoHeader === "http" ? protoHeader : isLocal ? "http" : "https";
  return proto + "://" + host;
}

function getTrackedBaseUrl(cfg, reqOrigin) {
  const rawVb = cfg && typeof cfg.viewBase === "string" ? cfg.viewBase.trim().replace(/\/+$/, "") : "";
  if (rawVb) {
    try {
      const parsed = new URL(rawVb);
      const h = parsed.hostname.toLowerCase();
      if (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        !isAccessTradeTrackingHost(h) &&
        !ALLOWED_SHORTENER_HOSTS.has(h) &&
        h !== "ten-mien-cua-ban.com" &&
        h !== "example.com"
      ) {
        return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""));
      }
    } catch (_e) {
      // Fallback sang reqOrigin
    }
  }
  return reqOrigin || "";
}

function isAllowedOutboundSalesHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase();
  return isAccessTradeTrackingHost(host) || ALLOWED_SHORTENER_HOSTS.has(host);
}

function isRealHumanClickRequest(req) {
  const method = (req.method || "GET").toUpperCase();
  if (method !== "GET") return false;
  const purpose = String(req.headers["purpose"] || "").toLowerCase();
  const secPurpose = String(req.headers["sec-purpose"] || "").toLowerCase();
  const xMoz = String(req.headers["x-moz"] || "").toLowerCase();
  if (
    purpose === "prefetch" ||
    secPurpose.includes("prefetch") ||
    secPurpose.includes("preview") ||
    xMoz === "prefetch"
  ) {
    return false;
  }
  const ua = String(req.headers["user-agent"] || "");
  if (
    /(facebookexternalhit|facebot|zalobot|zalo-bot|zalopreview|telegrambot|slackbot|whatsapp|discordbot|googlebot|bingbot|twitterbot|linkedinbot|applebot|\bbot\b|\bcrawler\b|\bspider\b)/i.test(
      ua
    )
  ) {
    return false;
  }
  // Chặn bot xem trước link của Zalo (vd "Zalo/1.0", "ZaloPC") nhưng VẪN ĐẾM khách thật mở link trong app Zalo WebView
  if (/(zalopc|zalo\/)/i.test(ua)) {
    const isRealBrowserWebview =
      /Mozilla\/5\.0/i.test(ua) && /(AppleWebKit|Chrome|Safari|Gecko|Mobile)/i.test(ua);
    if (!isRealBrowserWebview) {
      return false;
    }
  }
  return true;
}

function recordRealClick(ref) {
  if (!/^[a-z0-9_]{3,40}$/i.test(String(ref || ""))) return null;
  if (!bridgeState.clickStats || typeof bridgeState.clickStats !== "object") {
    bridgeState.clickStats = {};
  }
  const todayKey = formatServerYmdGmt7(new Date());
  const prev =
    bridgeState.clickStats[ref] && typeof bridgeState.clickStats[ref] === "object"
      ? bridgeState.clickStats[ref]
      : { total: 0, byDay: {}, lastClickAt: "" };
  const nextByDay = prev.byDay && typeof prev.byDay === "object" ? { ...prev.byDay } : {};
  nextByDay[todayKey] = (Math.max(0, Math.round(Number(nextByDay[todayKey]) || 0))) + 1;

  const sortedDays = Object.keys(nextByDay).filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
  while (sortedDays.length > 45) {
    const oldest = sortedDays.shift();
    if (oldest) delete nextByDay[oldest];
  }

  const updated = {
    total: Math.max(0, Math.round(Number(prev.total) || 0)) + 1,
    byDay: nextByDay,
    lastClickAt: new Date().toISOString()
  };
  bridgeState.clickStats[ref] = updated;
  saveBridgeStateToDisk();
  return updated;
}

function triggerClickPersistToSupabase(ref) {
  if (bridgeState.mode === "demo" || !SUPABASE_URL || !SUPABASE_KEY) {
    return Promise.resolve();
  }
  return recordClickInSupabase(ref).catch(() => { });
}

function getClickSummaryForRef(ref) {
  const statsMap = bridgeState.clickStats && typeof bridgeState.clickStats === "object" ? bridgeState.clickStats : {};
  const entry = statsMap[ref];
  if (!entry || typeof entry !== "object") {
    return { total: 0, today: 0, lastClickAt: "" };
  }
  const todayKey = formatServerYmdGmt7(new Date());
  const byDay = entry.byDay && typeof entry.byDay === "object" ? entry.byDay : {};
  return {
    total: Math.max(0, Math.round(Number(entry.total) || 0)),
    today: Math.max(0, Math.round(Number(byDay[todayKey]) || 0)),
    lastClickAt: typeof entry.lastClickAt === "string" ? entry.lastClickAt : ""
  };
}

function getClickSummaryForCtv(ctv) {
  const refs = getCtvAllRefs(ctv);
  if (refs.length <= 1) {
    return getClickSummaryForRef(refs[0] || (ctv && ctv.ref) || "");
  }
  let total = 0;
  let today = 0;
  let lastClickAt = "";
  let lastMs = 0;
  for (const r of refs) {
    const sub = getClickSummaryForRef(r);
    total += sub.total;
    today += sub.today;
    if (sub.lastClickAt) {
      const ms = Date.parse(sub.lastClickAt) || 0;
      if (ms >= lastMs) {
        lastMs = ms;
        lastClickAt = sub.lastClickAt;
      }
    }
  }
  return { total, today, lastClickAt };
}

function buildClicksSummaryMap() {
  const out = {};
  const seen = new Set();
  if (Array.isArray(bridgeState.ctvList)) {
    for (const c of bridgeState.ctvList) {
      if (c && c.ref) seen.add(c.ref);
    }
  }
  if (bridgeState.clickStats && typeof bridgeState.clickStats === "object") {
    for (const k of Object.keys(bridgeState.clickStats)) {
      seen.add(k);
    }
  }
  for (const ref of seen) {
    if (/^[a-z0-9_]{3,40}$/i.test(ref)) {
      out[ref] = getClickSummaryForRef(ref);
    }
  }
  return out;
}

function isAllowedClientSalesUrl(urlStr) {
  if (typeof urlStr !== "string" || !urlStr) return false;
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol === "https:") return true;
    const h = parsed.hostname.toLowerCase();
    return parsed.protocol === "http:" && (h === "localhost" || h === "127.0.0.1");
  } catch (_e) {
    return false;
  }
}

function getProjectConfig(cfg, projectKey) {
  if (!cfg || typeof cfg !== "object") return null;
  const projects = cfg.projects && typeof cfg.projects === "object" ? cfg.projects : {};
  const pKey = String(projectKey || "").trim().toLowerCase();
  if (pKey) {
    return projects[pKey] && typeof projects[pKey] === "object" ? projects[pKey] : null;
  }
  const defKey = String(cfg.defaultProject || "vietcredit").trim().toLowerCase();
  if (projects[defKey] && typeof projects[defKey] === "object") {
    return projects[defKey];
  }
  return projects["vietcredit"] || null;
}

function buildFallbackFullSalesLink(cfg, ref, ctvField, projectKey) {
  const pKey = String(projectKey || "").trim().toLowerCase();
  const pCfg = getProjectConfig(cfg, pKey);
  // Nếu yêu cầu dự án cụ thể (như tnex) thì chỉ dùng pCfg, tuyệt đối KHÔNG fallback sang VietCredit
  let effectiveCfg;
  if (pKey && pKey !== "vietcredit") {
    effectiveCfg = pCfg;
  } else {
    effectiveCfg = pCfg || cfg || {};
  }
  if (!effectiveCfg) return "";

  const field = normalizeCtvFieldServer(ctvField);
  const baseSalesLink = typeof effectiveCfg.baseSalesLink === "string" ? effectiveCfg.baseSalesLink.trim() : "";
  if (baseSalesLink) {
    try {
      const u = new URL(baseSalesLink);
      if (field !== "sub2") {
        u.searchParams.delete("sub2");
      }
      u.searchParams.set(field, ref);
      return u.toString();
    } catch (_e) {
      return "";
    }
  }
  const pub = typeof effectiveCfg.publisher === "string" ? effectiveCfg.publisher.trim() : "";
  const camp = typeof effectiveCfg.campaign === "string" ? effectiveCfg.campaign.trim() : "";
  const target = typeof effectiveCfg.targetUrl === "string" ? effectiveCfg.targetUrl.trim() : "";
  if (/^\d{4,30}$/.test(pub) && /^\d{4,30}$/.test(camp) && target) {
    try {
      const targetCheck = new URL(target);
      if (targetCheck.protocol === "https:" || targetCheck.protocol === "http:") {
        return (
          "https://go.isclix.com/deep_link/" +
          encodeURIComponent(pub) +
          "/" +
          encodeURIComponent(camp) +
          "?url=" +
          encodeURIComponent(target) +
          "&" +
          encodeURIComponent(field) +
          "=" +
          encodeURIComponent(ref)
        );
      }
    } catch (_err) {
      return "";
    }
  }
  return "";
}

function appendParallelUtmToRedirectUrl(destUrlObj, ref, projectKey, ctvField) {
  if (!destUrlObj || !ref) return destUrlObj;
  const cleanRef = String(ref).trim();
  const field = normalizeCtvFieldServer(ctvField);
  if (cleanRef) {
    if (!destUrlObj.searchParams.get(field)) {
      destUrlObj.searchParams.set(field, cleanRef);
    }
    if (!destUrlObj.searchParams.get("utm_source")) {
      destUrlObj.searchParams.set("utm_source", cleanRef);
    }
    if (!destUrlObj.searchParams.get("utm_campaign")) {
      destUrlObj.searchParams.set("utm_campaign", cleanRef);
    }
  }
  const cleanProject = String(projectKey || "").trim().toLowerCase();
  if (cleanProject && !destUrlObj.searchParams.get("utm_content")) {
    destUrlObj.searchParams.set("utm_content", cleanProject);
  }
  return destUrlObj;
}

function findSalesLinkForCtv(ctv, reqOrigin, projectKey) {
  const cfg = bridgeState.ctvLinkConfig || {};
  const field = normalizeCtvFieldServer(bridgeState.policy && bridgeState.policy.ctvField);
  const fullUrl = buildFallbackFullSalesLink(cfg, ctv.ref, field, projectKey);

  const pKey = String(projectKey || "").trim().toLowerCase();
  // Nếu dự án yêu cầu chưa được cấu hình hợp lệ thì trả về rỗng, không sinh link lỗi
  if (pKey && pKey !== "vietcredit" && !fullUrl) {
    return "";
  }

  const trackedBase = getTrackedBaseUrl(cfg, reqOrigin);
  const projectPathSuffix = pKey && pKey !== "vietcredit" ? "/" + encodeURIComponent(pKey) : "";
  const trackedUrl = trackedBase ? trackedBase.replace(/\/+$/, "") + "/l/" + encodeURIComponent(ctv.ref) + projectPathSuffix : "";

  const mode = typeof cfg.salesLinkMode === "string" && cfg.salesLinkMode ? cfg.salesLinkMode : "short_auto";
  const cacheMap = bridgeState.ctvShortLinks || {};

  if (cfg.trackClicks === true && mode !== "short_accesstrade") {
    if (trackedUrl && isAllowedClientSalesUrl(trackedUrl)) {
      if (mode !== "full") {
        const cacheLookupKey = mode + "|" + (pKey ? pKey + "|" : "") + trackedUrl;
        const trackedCacheEntry = cacheMap[cacheLookupKey] || cacheMap[mode + "|" + trackedUrl];
        if (
          trackedCacheEntry &&
          typeof trackedCacheEntry.shortUrl === "string" &&
          isAllowedClientSalesUrl(trackedCacheEntry.shortUrl)
        ) {
          return trackedCacheEntry.shortUrl;
        }
        for (const key of Object.keys(cacheMap)) {
          const entry = cacheMap[key];
          if (
            entry &&
            typeof entry.shortUrl === "string" &&
            isAllowedClientSalesUrl(entry.shortUrl) &&
            entry.fullUrl === trackedUrl
          ) {
            return entry.shortUrl;
          }
        }
      }
      return trackedUrl;
    }
  }

  if (fullUrl && fullUrl.startsWith("https://")) {
    const exactLookupKey = mode + "|" + (pKey ? pKey + "|" : "") + fullUrl;
    const exactEntry = cacheMap[exactLookupKey] || cacheMap[mode + "|" + fullUrl];
    if (exactEntry && typeof exactEntry.shortUrl === "string" && exactEntry.shortUrl.startsWith("https://")) {
      return exactEntry.shortUrl;
    }

    for (const key of Object.keys(cacheMap)) {
      const entry = cacheMap[key];
      if (
        entry &&
        typeof entry.shortUrl === "string" &&
        entry.shortUrl.startsWith("https://") &&
        typeof entry.fullUrl === "string" &&
        entry.fullUrl.includes(field + "=" + ctv.ref)
      ) {
        return entry.shortUrl;
      }
    }

    return fullUrl;
  }

  // Fallback cuối: link tracking bridge /l/<ref> dùng reqOrigin
  if (trackedUrl) return trackedUrl;
  return reqOrigin ? reqOrigin.replace(/\/+$/, "") + "/l/" + encodeURIComponent(ctv.ref) + projectPathSuffix : "";
}

function normalizeServerRawTransaction(raw, idx) {
  const item = raw && typeof raw === "object" ? raw : {};
  const id =
    item.conversion_id != null && item.conversion_id !== ""
      ? String(item.conversion_id)
      : item.id != null && item.id !== ""
        ? String(item.id)
        : "HS-" + (idx + 1);
  const campaign =
    item.merchant ||
    item.campaign_name ||
    (item.campaign_id != null && item.campaign_id !== ""
      ? "Chiến dịch #" + item.campaign_id
      : "Sản phẩm tài chính");
  const extra = item._extra && typeof item._extra === "object" ? item._extra : {};
  const pickSub = (a, b) =>
    a != null && String(a).trim() !== ""
      ? String(a).trim()
      : b != null && String(b).trim() !== ""
        ? String(b).trim()
        : "";
  const subs = {
    sub1: pickAtTrackingField(item, "sub1"),
    sub2: pickAtTrackingField(item, "sub2"),
    sub3: pickAtTrackingField(item, "sub3"),
    sub4: pickAtTrackingField(item, "sub4"),
    utm_source: pickAtTrackingField(item, "utm_source"),
    utm_medium: pickAtTrackingField(item, "utm_medium"),
    utm_campaign: pickAtTrackingField(item, "utm_campaign"),
    utm_content: pickAtTrackingField(item, "utm_content")
  };
  const detail = extractOrderDetailMeta(item, item.tracking);
  const explicitOrder = item.order_id != null && String(item.order_id).trim() !== "" ? String(item.order_id).trim() : "";
  const rawOrderId = explicitOrder || detail.parsedTx.orderIdToken || String(item.transaction_id != null && item.transaction_id !== "" ? item.transaction_id : id).trim();
  const rawOrderVal =
    item.order_value != null && item.order_value !== ""
      ? Number(item.order_value)
      : item.transaction_value != null && item.transaction_value !== ""
        ? Number(item.transaction_value)
        : Number(item.billing);
  const isConfInt =
    item.is_confirmed === true ||
      Number(item.is_confirmed) === 1 ||
      String(item.is_confirmed).toLowerCase() === "true"
      ? 1
      : 0;
  return {
    conversionId: id,
    orderId: maskOrderId(rawOrderId),
    orderValue: Number.isFinite(rawOrderVal) ? rawOrderVal : 0,
    campaignName: String(campaign),
    timeRaw: String(item.transaction_time || item.sales_time || item.click_time || ""),
    updateTime: ensureGmt7Iso(item.update_time || item.transaction_time || item.sales_time || item.click_time) || "",
    isConfirmed: isConfInt,
    commission: Number.isFinite(Number(item.commission)) ? Number(item.commission) : 0,
    statusKey: mapServerLeadStatus(item.status, item.is_confirmed),
    subs,
    apiRiskLevel: detail.apiRiskLevel,
    categoryId: detail.categoryId,
    clickTime: detail.clickTime,
    estApprovedDate: detail.estApprovedDate,
    productId: detail.productId,
    productName: detail.productName,
    productQty: detail.productQty,
    statusDetailKey: detail.statusDetailKey,
    statusDetail: detail.statusDetailLabel,
    rejectionReason: detail.rejectionReason,
    deviceType: detail.deviceType,
    browser: detail.browser
  };
}

function normalizeConversionRowToLead(row) {
  const subs = row && row.tracking && typeof row.tracking === "object" ? row.tracking : {};
  const sub2 = row.sub2 != null ? String(row.sub2).trim() : (typeof subs.sub2 === "string" ? subs.sub2.trim() : "");
  const utmCampaign = row.utm_campaign != null ? String(row.utm_campaign).trim() : (typeof subs.utm_campaign === "string" ? subs.utm_campaign.trim() : "");
  const rawOrderId = String(row.order_id || row.conversion_id || "");
  const parsedTx = parseAccessTradeTransactionString(rawOrderId);
  const cleanOrderRaw = parsedTx.orderIdToken || rawOrderId;
  const detail = extractOrderDetailMeta(
    {
      ...row,
      order_id: cleanOrderRaw,
      product_id: row.product_id || subs.product_id || parsedTx.suffixToken,
      category_id: row.category_id || subs.category_id
    },
    subs
  );
  const isConfInt =
    row.is_confirmed === true ||
      Number(row.is_confirmed) === 1 ||
      String(row.is_confirmed).toLowerCase() === "true"
      ? 1
      : 0;
  return {
    conversionId: String(row.conversion_id || ""),
    orderId: maskOrderId(cleanOrderRaw),
    orderValue: Number.isFinite(Number(row.order_value)) ? Number(row.order_value) : 0,
    campaignName: String(row.advertiser || "Sản phẩm tài chính"),
    timeRaw: String(row.sales_time || row.update_time || ""),
    updateTime: ensureGmt7Iso(row.update_time || row.synced_at || row.sales_time) || "",
    isConfirmed: isConfInt,
    ctvSource: typeof row.ctv_source === "string" ? row.ctv_source.trim().toLowerCase() : "",
    commission: Number.isFinite(Number(row.commission)) ? Number(row.commission) : 0,
    statusKey: mapServerLeadStatus(row.status, row.is_confirmed),
    ctvRef: row.ctv_ref ? String(row.ctv_ref).trim().toLowerCase() : (sub2 || utmCampaign).toLowerCase(),
    subs: {
      sub1: typeof subs.sub1 === "string" ? subs.sub1.trim() : "",
      sub2,
      sub3: typeof subs.sub3 === "string" ? subs.sub3.trim() : "",
      sub4: typeof subs.sub4 === "string" ? subs.sub4.trim() : "",
      utm_source: typeof subs.utm_source === "string" ? subs.utm_source.trim() : "",
      utm_medium: typeof subs.utm_medium === "string" ? subs.utm_medium.trim() : "",
      utm_campaign: utmCampaign,
      utm_content: typeof subs.utm_content === "string" ? subs.utm_content.trim() : ""
    },
    apiRiskLevel: detail.apiRiskLevel,
    categoryId: detail.categoryId,
    clickTime: detail.clickTime,
    estApprovedDate: detail.estApprovedDate,
    productId: detail.productId,
    productName: detail.productName,
    productQty: detail.productQty,
    statusDetailKey: detail.statusDetailKey,
    statusDetail: detail.statusDetailLabel,
    rejectionReason: detail.rejectionReason,
    deviceType: detail.deviceType,
    browser: detail.browser
  };
}

function resolveServerLeadProjectKey(campaignName) {
  const campUpper = String(campaignName || "").toUpperCase();
  if (!campUpper) return "";
  const cfgProjects = (bridgeState.ctvLinkConfig && bridgeState.ctvLinkConfig.projects) || {};
  const vcProj = cfgProjects.vietcredit || {};
  const tnexProj = cfgProjects.tnex || {};
  const vpProj = cfgProjects.vpbank || {};
  const vcIds = sanitizeCampaignHistoryServer(vcProj.campaignHistory, vcProj.campaign);
  const tnexIds = sanitizeCampaignHistoryServer(tnexProj.campaignHistory, tnexProj.campaign);
  const vpIds = sanitizeCampaignHistoryServer(vpProj.campaignHistory, vpProj.campaign);
  if (campUpper.includes("TNEX") || tnexIds.some((id) => campUpper.includes(id.toUpperCase()))) return "tnex";
  if (campUpper.includes("VPBANK") || campUpper.includes("VP BANK") || vpIds.some((id) => campUpper.includes(id.toUpperCase()))) return "vpbank";
  if (
    campUpper.includes("VIETCREDIT") ||
    campUpper.includes("VIET CREDIT") ||
    campUpper.includes("VCREDIT") ||
    campUpper.includes("V_CREDIT") ||
    campUpper.includes("V-CREDIT") ||
    campUpper.includes("TÍN VIỆT") ||
    campUpper.includes("TIN VIET") ||
    campUpper.includes("TINVAY") ||
    campUpper.includes("TIN VAY") ||
    campUpper.includes("TIN_VAY") ||
    campUpper.includes("6997817930567730686") ||
    vcIds.some((id) => campUpper.includes(id.toUpperCase()))
  ) {
    return "vietcredit";
  }
  return "";
}

async function buildCtvViewPayload(ctv, reqOrigin) {
  // Nạp settings mới nhất từ Supabase để đảm bảo ctvLinkConfig, policy và accessKey luôn được đồng bộ
  if (bridgeState.mode !== "demo") {
    try {
      const freshSettings = await getSettingsFromSupabase();
      if (freshSettings) {
        if (freshSettings.ctvLinkConfig) bridgeState.ctvLinkConfig = mergeCtvLinkConfigs(bridgeState.ctvLinkConfig, freshSettings.ctvLinkConfig, false);
        if (freshSettings.policy) bridgeState.policy = { ...bridgeState.policy, ...freshSettings.policy };
        if (freshSettings.accessKey && !bridgeRuntimeKey) bridgeRuntimeKey = freshSettings.accessKey;
        if (freshSettings.ctvShortLinks) bridgeState.ctvShortLinks = { ...bridgeState.ctvShortLinks, ...freshSettings.ctvShortLinks };
      }
    } catch (_settingsErr) {
      // Bỏ qua nếu không lấy được, dùng state hiện tại
    }
  }

  const policy = bridgeState.policy || {};
  const ctvField = normalizeCtvFieldServer(policy.ctvField);
  const defaultRisk = normalizeRiskTier(policy.defaultRisk) || "high";
  const atRates = policy.atRates || DEFAULT_AT_RATES;
  const ctvRates = policy.ctvRates || DEFAULT_CTV_RATES;
  const hasExplicitProjectPolicies = Boolean(policy.projectPolicies && typeof policy.projectPolicies === "object");
  const baseProjectPolicies = sanitizeProjectPoliciesServer(policy.projectPolicies, atRates, ctvRates);
  const ctvRateOverrides = sanitizeCtvRateOverridesServer(policy.ctvRateOverrides, baseProjectPolicies);
  const ctvRefLower = String(ctv.ref || "").trim().toLowerCase();
  const projectPolicies = resolveEffectiveProjectPoliciesForCtv(baseProjectPolicies, ctvRateOverrides, ctvRefLower);
  const leadRisks = policy.leadRisks || {};
  const leadCtvMap = sanitizeLeadCtvMapServer(policy.leadCtvMap);
  const allRefsForCtv = getCtvAllRefs(ctv);
  if (ctvRefLower && !allRefsForCtv.includes(ctvRefLower)) {
    allRefsForCtv.unshift(ctvRefLower);
  }
  const ctvRefsSet = new Set(allRefsForCtv);
  const assignedConvIdsForCtv = Object.keys(leadCtvMap).filter(
    (cid) => ctvRefsSet.has(leadCtvMap[cid]) && /^\d+$/.test(cid)
  );

  const convLeads = [];
  const snapshotLeads = [];
  let loadedFromConversionsDb = false;
  const effectiveKey = bridgeState.mode === "demo" ? "" : (bridgeRuntimeKey || ENV_ACCESSTRADE_KEY || (bridgeState && bridgeState.accessKey));

  if (bridgeState.mode !== "demo") {
    // Ưu tiên đọc song song conversions, snapshot cache và lượt click thật mới nhất từ Supabase (hỗ trợ cả aliasRefs)
    try {
      const assignedFetchPromise = assignedConvIdsForCtv.length > 0 && SUPABASE_URL && (SUPABASE_SERVICE_ROLE_KEY || SUPABASE_KEY)
        ? (SUPABASE_SERVICE_ROLE_KEY ? supabaseServiceFetch : supabaseFetch)(
          `conversions?conversion_id=in.(${assignedConvIdsForCtv.slice(0, 100).join(",")})&select=*`
        ).then((r) => (r && r.ok ? r.json().catch(() => []) : [])).catch(() => [])
        : Promise.resolve([]);

      const clickFetchPromise = Promise.all(
        allRefsForCtv.map((rKey) => getClickForRefFromSupabase(rKey).then((entry) => ({ ref: rKey, entry })).catch(() => ({ ref: rKey, entry: null })))
      );

      const [convResult, assignedRows, dbCache, dbClickResults] = await Promise.all([
        getConversionsFromSupabase({ ctvRef: ctvRefLower, aliasRefs: allRefsForCtv, limit: 1000 }).catch(() => null),
        assignedFetchPromise,
        getLeadsSnapshotFromSupabase().catch(() => null),
        clickFetchPromise
      ]);
      if (convResult && Array.isArray(convResult.rows) && convResult.rows.length > 0) {
        loadedFromConversionsDb = true;
        for (const r of convResult.rows) {
          const leadObj = normalizeConversionRowToLead(r);
          leadObj._fromConversionsDb = true;
          convLeads.push(leadObj);
        }
      }
      if (Array.isArray(assignedRows) && assignedRows.length > 0) {
        loadedFromConversionsDb = true;
        for (const ar of assignedRows) {
          const leadObj = normalizeConversionRowToLead(sanitizeStoredConversionRow(ar));
          leadObj._fromConversionsDb = true;
          convLeads.push(leadObj);
        }
      }
      if (Array.isArray(dbClickResults)) {
        for (const item of dbClickResults) {
          if (item && item.entry) {
            const prevMem = bridgeState.clickStats && bridgeState.clickStats[item.ref];
            if (!prevMem || item.entry.total >= (prevMem.total || 0)) {
              bridgeState.clickStats[item.ref] = item.entry;
            }
          }
        }
      }

      let cachedLeads = null;
      let expiresAt = null;
      if (dbCache) {
        if (Array.isArray(dbCache.leads) && dbCache.leads.length > 0) {
          cachedLeads = dbCache.leads;
          expiresAt = dbCache.expires_at;
        } else if (Array.isArray(dbCache) && dbCache.length > 0) {
          cachedLeads = dbCache;
        }
      }
      const isExpired = !expiresAt || Date.now() > new Date(expiresAt).getTime();

      if (cachedLeads && cachedLeads.length > 0) {
        for (const cl of cachedLeads) snapshotLeads.push(cl);
        bridgeState.syncedLeads = cachedLeads;
        if (isExpired && effectiveKey) {
          try {
            const now = new Date();
            const start = new Date(now.getTime() - 29 * 86400000);
            const rawList = await fetchMergedTransactionsAndOrders(
              formatServerYmdGmt7(start),
              formatServerYmdGmt7(now),
              effectiveKey
            );
            const freshLeads = rawList.map(normalizeServerRawTransaction);
            if (freshLeads.length > 0) {
              snapshotLeads.length = 0;
              for (const fl of freshLeads) snapshotLeads.push(fl);
              bridgeState.syncedLeads = freshLeads;
              saveLeadsSnapshotToSupabase(freshLeads).catch(() => { });
              upsertRecentTransactionsToConversionsBg(rawList).catch(() => { });
            }
          } catch (_fetchErr) { }
        }
      } else if (effectiveKey) {
        try {
          const now = new Date();
          const start = new Date(now.getTime() - 29 * 86400000);
          const rawList = await fetchMergedTransactionsAndOrders(
            formatServerYmdGmt7(start),
            formatServerYmdGmt7(now),
            effectiveKey
          );
          const freshLeads = rawList.map(normalizeServerRawTransaction);
          if (freshLeads.length > 0) {
            for (const fl of freshLeads) snapshotLeads.push(fl);
            bridgeState.syncedLeads = freshLeads;
            saveLeadsSnapshotToSupabase(freshLeads).catch(() => { });
            upsertRecentTransactionsToConversionsBg(rawList).catch(() => { });
          }
        } catch (_ignoreFetchErr) { }
      }
    } catch (_convErr) { }
  }

  // Hợp nhất dữ liệu theo conversion_id: bản có update_time mới nhất thắng; is_confirmed = 1 là trạng thái cuối bất biến không bị hạ; giữ nguyên ctv_ref đã gán
  const memLeads = Array.isArray(bridgeState.syncedLeads) ? bridgeState.syncedLeads : [];
  const sourceLeads = [];
  const indexByKey = new Map();
  const isFinalConfirmedLead = (item) =>
    Boolean(
      item &&
      (Number(item.isConfirmed) === 1 ||
        item.statusKey === "confirmed" ||
        item.statusKey === "reconciled")
    );
  const getLeadUpdateTimestampMs = (item) => {
    if (!item || typeof item !== "object") return 0;
    const rawTs = item.updateTime || item.update_time || item.timeRaw || item.sales_time || "";
    const parsed = Date.parse(String(rawTs));
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const pushUniqueLead = (l) => {
    if (!l || typeof l !== "object") return;
    const cid = l.conversionId != null && String(l.conversionId).trim() !== "" ? String(l.conversionId).trim() : "";
    const dedupKey = cid || ((l.orderId || "") + "|" + (l.timeRaw || "") + "|" + (l.campaignName || ""));
    if (dedupKey && indexByKey.has(dedupKey)) {
      const idx = indexByKey.get(dedupKey);
      const prev = sourceLeads[idx];
      const prevTs = getLeadUpdateTimestampMs(prev);
      const incTs = getLeadUpdateTimestampMs(l);
      const incomingWins = incTs > prevTs;
      const winner = incomingWins ? l : prev;
      const other = incomingWins ? prev : l;

      const mergedSubs = { ...(other.subs || {}), ...(winner.subs || {}) };
      for (const sk of ["sub1", "sub2", "sub3", "sub4", "utm_source", "utm_medium", "utm_campaign", "utm_content"]) {
        if (!winner.subs?.[sk] && other.subs?.[sk]) mergedSubs[sk] = other.subs[sk];
      }

      const prevManualRef = prev.ctvSource === "manual" && prev.ctvRef ? prev.ctvRef : "";
      const incManualRef = l.ctvSource === "manual" && l.ctvRef ? l.ctvRef : "";
      const preservedCtvRef = prevManualRef || incManualRef || prev.ctvRef || l.ctvRef || "";

      const prevConfirmed = isFinalConfirmedLead(prev);
      const incConfirmed = isFinalConfirmedLead(l);
      const lockedConfirmed = prevConfirmed || incConfirmed;
      const confirmedSource = incConfirmed && (!prevConfirmed || incomingWins) ? l : prev;

      const merged = {
        ...other,
        ...winner,
        orderId: winner.orderId || other.orderId || "",
        orderValue: Number(winner.orderValue) > 0 ? winner.orderValue : (Number(other.orderValue) || 0),
        categoryId: winner.categoryId || other.categoryId || "",
        apiRiskLevel: winner.apiRiskLevel || other.apiRiskLevel || "",
        statusDetail: winner.statusDetail || other.statusDetail || "",
        statusDetailKey: winner.statusDetailKey || other.statusDetailKey || "",
        updateTime: getLeadUpdateTimestampMs(winner) >= getLeadUpdateTimestampMs(other) ? (winner.updateTime || other.updateTime || "") : (other.updateTime || winner.updateTime || ""),
        ctvRef: preservedCtvRef,
        ctvSource: prev.ctvSource === "manual" ? "manual" : (l.ctvSource === "manual" ? "manual" : (winner.ctvSource || other.ctvSource || "")),
        subs: mergedSubs
      };
      if (lockedConfirmed) {
        merged.isConfirmed = 1;
        merged.statusKey = confirmedSource.statusKey === "reconciled" ? "reconciled" : "confirmed";
        if (confirmedSource.statusDetailKey === "reconciled" || !merged.statusDetailKey) {
          merged.statusDetailKey = confirmedSource.statusDetailKey || "reconciled";
          merged.statusDetail = confirmedSource.statusDetail || "✔✔ Đã đối soát";
        }
      }
      sourceLeads[idx] = merged;
      return;
    }
    if (dedupKey) indexByKey.set(dedupKey, sourceLeads.length);
    sourceLeads.push(l);
  };
  if (bridgeState.mode !== "demo") {
    for (const sl of snapshotLeads) pushUniqueLead(sl);
  }
  for (const cl of convLeads) pushUniqueLead(cl);
  for (const ml of memLeads) pushUniqueLead(ml);

  const clickInfo = getClickSummaryForCtv(ctv);
  const orders = [];
  const totals = {
    clicks: clickInfo.total,
    clicks_today: clickInfo.today,
    total: 0,
    pending: 0,
    approved: 0,
    reconciled: 0,
    cancelled: 0,
    commission: 0
  };

  for (const lead of sourceLeads) {
    const leadRefVal = resolveLeadRefWithFallbackServer(lead, ctvField, ctvRefsSet, leadCtvMap);
    if (!leadRefVal || !ctvRefsSet.has(leadRefVal)) continue;

    const status = mapViewOrderStatus(lead.statusKey);
    const leadProjectKey = resolveServerLeadProjectKey(lead.campaignName);

    let ctvComm = 0;
    let effectiveRiskKey = "";
    const manualOrApiRisk =
      normalizeRiskTier(leadRisks[lead.conversionId]) ||
      normalizeRiskTier(lead.apiRiskLevel);
    const computePerOrderCtvComm = (ctvRateVal, atRateVal) => {
      if (status === "cancelled") return 0;
      const orderValNum = Number(lead.orderValue);
      if (Number.isFinite(orderValNum) && orderValNum > 0) {
        return Math.round(orderValNum * (ctvRateVal / 100));
      }
      return Math.round((Number(lead.commission) || 0) * (ctvRateVal / atRateVal));
    };
    if (leadProjectKey === "tnex") {
      ctvComm = computePerOrderCtvComm(projectPolicies.tnex.ctvRate, projectPolicies.tnex.atRate);
    } else if (leadProjectKey === "vpbank" || (!leadProjectKey && hasExplicitProjectPolicies && !manualOrApiRisk)) {
      ctvComm = computePerOrderCtvComm(projectPolicies.other.ctvRate, projectPolicies.other.atRate);
    } else {
      effectiveRiskKey =
        manualOrApiRisk ||
        normalizeRiskTier(lead.categoryId) ||
        defaultRisk;
      const atRate = Number(projectPolicies.vietcredit.atRates[effectiveRiskKey]) > 0
        ? Number(projectPolicies.vietcredit.atRates[effectiveRiskKey])
        : DEFAULT_AT_RATES[effectiveRiskKey];
      const ctvRate = Number(projectPolicies.vietcredit.ctvRates[effectiveRiskKey]) >= 0
        ? Number(projectPolicies.vietcredit.ctvRates[effectiveRiskKey])
        : DEFAULT_CTV_RATES[effectiveRiskKey];
      ctvComm = computePerOrderCtvComm(ctvRate, atRate);
    }

    const isCommissionAllowed = status !== "cancelled";
    totals.total += 1;
    totals[status] += 1;
    if (isCommissionAllowed) {
      totals.commission += ctvComm;
    }

    const hasExplicitOrderId = Boolean(lead.orderId && String(lead.orderId).trim() !== "");
    const rawSourceOrder = hasExplicitOrderId ? String(lead.orderId).trim() : String(lead.conversionId || "").trim();
    const parsedSourceOrder = parseAccessTradeTransactionString(rawSourceOrder);
    const cleanSourceToken = parsedSourceOrder.orderIdToken || rawSourceOrder;
    const maskedOrderCandidate = hasExplicitOrderId
      ? maskOrderId(cleanSourceToken)
      : cleanSourceToken;
    const displayOrderId = maskedOrderCandidate.includes("****")
      ? maskedOrderCandidate.slice(0, 36)
      : /^0\d{7,}$/.test(maskedOrderCandidate)
        ? maskOrderId(maskedOrderCandidate).slice(0, 36)
        : maskedOrderCandidate.slice(0, 6);

    // Ánh xạ Category ID từ dự án VietCredit (hoặc dự án có risk tier) sang Customer Risk Rating cho trang CTV
    const riskCapitalized = effectiveRiskKey
      ? effectiveRiskKey.charAt(0).toUpperCase() + effectiveRiskKey.slice(1)
      : "";
    const rawCatNorm = normalizeCategoryLabel(lead.categoryId);
    const customerRiskRating =
      leadProjectKey === "tnex"
        ? ""
        : (riskCapitalized || (rawCatNorm && rawCatNorm !== "None" ? rawCatNorm : ""));

    // DTO cho CTV: chỉ dựng từ danh sách trường cho phép (không lộ order_id gốc chưa che hay commission gốc của PUB)
    const allowlistedOrderDto = {
      id: displayOrderId,
      campaign: String(lead.campaignName || "Sản phẩm tài chính"),
      project_key: leadProjectKey || "vietcredit",
      order_value: Number.isFinite(Number(lead.orderValue)) ? Number(lead.orderValue) : 0,
      time: String(lead.timeRaw || ""),
      category_id: customerRiskRating,
      customer_risk_rating: customerRiskRating,
      commission: isCommissionAllowed ? ctvComm : 0,
      status,
      status_detail: String(lead.statusDetail || ""),
      status_detail_key: String(lead.statusDetailKey || "")
    };
    orders.push(allowlistedOrderDto);
  }

  const cfg = bridgeState.ctvLinkConfig || {};
  const projectName =
    (orders[0] && orders[0].campaign) ||
    (typeof cfg.projectName === "string" && cfg.projectName.trim()) ||
    "Sản phẩm tài chính AccessTrade";

  const projectLinks = {};
  const projectsMap = cfg.projects && typeof cfg.projects === "object" ? cfg.projects : {};
  const allProjectKeys = new Set(["vietcredit", "tnex", "vpbank", ...Object.keys(projectsMap)]);
  for (const pKey of allProjectKeys) {
    const pLink = findSalesLinkForCtv(ctv, reqOrigin, pKey);
    if (pLink) {
      projectLinks[pKey] = pLink;
    }
  }

  return {
    name: String(ctv.name || "bạn"),
    ref: String(ctv.ref || ""),
    updated_at: new Date().toISOString(),
    last_click_at: clickInfo.lastClickAt,
    totals,
    orders,
    short_link: findSalesLinkForCtv(ctv, reqOrigin) || (reqOrigin ? reqOrigin + "/l/" + encodeURIComponent(ctv.ref) : ""),
    project_links: projectLinks,
    project: {
      name: projectName,
      note: DEFAULT_PROJECT_NOTE
    },
    commission_policy: {
      low: Number(projectPolicies.vietcredit.ctvRates.low) >= 0 ? Number(projectPolicies.vietcredit.ctvRates.low) : DEFAULT_CTV_RATES.low,
      medium: Number(projectPolicies.vietcredit.ctvRates.medium) >= 0 ? Number(projectPolicies.vietcredit.ctvRates.medium) : DEFAULT_CTV_RATES.medium,
      high: Number(projectPolicies.vietcredit.ctvRates.high) >= 0 ? Number(projectPolicies.vietcredit.ctvRates.high) : DEFAULT_CTV_RATES.high
    },
    badges: (bridgeState.policy && bridgeState.policy.ctvBadges) || null,
    extra_stats: (bridgeState.policy && bridgeState.policy.ctvExtraStats && bridgeState.policy.ctvExtraStats[ctv.ref]) || null
  };
}

async function hydrateTeamLeadAndCtvStateFromSupabase() {
  if (bridgeState.mode === "demo" || !SUPABASE_URL || !SUPABASE_KEY) return;
  try {
    const [freshSettings, dbCtvs, dbClicks] = await Promise.all([
      getSettingsFromSupabase().catch(() => null),
      getCtvsFromSupabase().catch(() => null),
      getClicksFromSupabase().catch(() => null)
    ]);
    if (freshSettings && typeof freshSettings === "object") {
      if (freshSettings.ctvLinkConfig) {
        bridgeState.ctvLinkConfig = mergeCtvLinkConfigs(bridgeState.ctvLinkConfig, freshSettings.ctvLinkConfig, false);
      }
      if (freshSettings.policy) {
        bridgeState.policy = { ...bridgeState.policy, ...freshSettings.policy };
      }
      if (freshSettings.accessKey && !bridgeRuntimeKey) {
        bridgeRuntimeKey = freshSettings.accessKey;
      }
      if (freshSettings.ctvShortLinks) {
        bridgeState.ctvShortLinks = mergeShortLinksImmutable(freshSettings.ctvShortLinks, bridgeState.ctvShortLinks);
      }
      if (freshSettings.legacyViews) {
        bridgeState.legacyViews = mergeLegacyViewsMaps(freshSettings.legacyViews, bridgeState.legacyViews);
      }
      if (Array.isArray(freshSettings.teamLeads) && freshSettings.teamLeads.length > 0) {
        bridgeState.teamLeads = sanitizeTeamLeadsList(freshSettings.teamLeads, bridgeState.teamLeads);
      }
    }
    if (Array.isArray(dbCtvs) && dbCtvs.length > 0) {
      const metaByRef = new Map();
      const collectMeta = (arr) => {
        if (!Array.isArray(arr)) return;
        for (const item of arr) {
          if (!item || !item.ref) continue;
          const r = String(item.ref).trim().toLowerCase();
          const prev = metaByRef.get(r) || {};
          metaByRef.set(r, {
            aliasRefs: Array.isArray(item.aliasRefs) && item.aliasRefs.length > 0 ? item.aliasRefs : prev.aliasRefs,
            teamLeadId: typeof item.teamLeadId === "string" && item.teamLeadId.trim() ? item.teamLeadId.trim() : prev.teamLeadId
          });
        }
      };
      collectMeta(bridgeState.ctvList);
      if (freshSettings && Array.isArray(freshSettings.ctvList)) collectMeta(freshSettings.ctvList);
      bridgeState.ctvList = dbCtvs.map((c) => {
        if (!c || !c.ref) return c;
        const r = String(c.ref).trim().toLowerCase();
        const meta = metaByRef.get(r);
        const out = { ...c };
        if (meta && Array.isArray(meta.aliasRefs) && meta.aliasRefs.length > 0) out.aliasRefs = meta.aliasRefs;
        if (meta && meta.teamLeadId) out.teamLeadId = meta.teamLeadId;
        return out;
      });
    }
    if (dbClicks && typeof dbClicks === "object") {
      for (const [k, v] of Object.entries(dbClicks)) {
        if (!bridgeState.clickStats[k] || (v && v.total > (bridgeState.clickStats[k].total || 0))) {
          bridgeState.clickStats[k] = v;
        }
      }
    }
  } catch (_e) { }
}

async function findTeamLeadByViewCode(rawCode) {
  const code = String(rawCode || "").trim().toLowerCase();
  if (!/^[a-z0-9]{12,40}$/.test(code)) return null;
  let found = (Array.isArray(bridgeState.teamLeads) ? bridgeState.teamLeads : []).find(
    (t) => t && String(t.viewCode || "").toLowerCase() === code
  );
  if (!found && bridgeState.mode !== "demo") {
    await hydrateTeamLeadAndCtvStateFromSupabase();
    found = (Array.isArray(bridgeState.teamLeads) ? bridgeState.teamLeads : []).find(
      (t) => t && String(t.viewCode || "").toLowerCase() === code
    );
  }
  return found || null;
}

async function buildTeamLeadViewPayload(tl, reqOrigin) {
  if (bridgeState.mode !== "demo") {
    await hydrateTeamLeadAndCtvStateFromSupabase();
  }
  const freshTl = (Array.isArray(bridgeState.teamLeads) ? bridgeState.teamLeads : []).find(
    (t) => t && t.id === tl.id
  ) || tl;

  const allCtvs = Array.isArray(bridgeState.ctvList) ? bridgeState.ctvList : [];
  const teamCtvs = allCtvs.filter((c) => c && c.ref && String(c.teamLeadId || "") === String(freshTl.id));
  const activeCtvCount = teamCtvs.filter((c) => c.active !== false).length;
  const maxCtv = Number(freshTl.maxCtv) > 0 ? Number(freshTl.maxCtv) : 15;

  const refToCtvMap = new Map();
  const teamRefsSet = new Set();
  for (const c of teamCtvs) {
    const refs = getCtvAllRefs(c);
    const primary = String(c.ref || "").trim().toLowerCase();
    if (primary && !refs.includes(primary)) refs.unshift(primary);
    for (const r of refs) {
      teamRefsSet.add(r);
      refToCtvMap.set(r, c);
    }
  }

  const policy = bridgeState.policy || {};
  const ctvField = normalizeCtvFieldServer(policy.ctvField);
  const defaultRisk = normalizeRiskTier(policy.defaultRisk) || "high";
  const atRates = policy.atRates || DEFAULT_AT_RATES;
  const ctvRates = policy.ctvRates || DEFAULT_CTV_RATES;
  const hasExplicitProjectPolicies = Boolean(policy.projectPolicies && typeof policy.projectPolicies === "object");
  const projectPolicies = sanitizeProjectPoliciesServer(policy.projectPolicies, atRates, ctvRates);
  const ctvRateOverrides = sanitizeCtvRateOverridesServer(policy.ctvRateOverrides, projectPolicies);
  const tlCommission = sanitizeTlCommissionPolicy(policy.tlCommission, projectPolicies);
  const leadRisks = policy.leadRisks || {};
  const leadCtvMap = sanitizeLeadCtvMapServer(policy.leadCtvMap);

  const convLeads = [];
  const snapshotLeads = [];
  if (bridgeState.mode !== "demo" && SUPABASE_URL && SUPABASE_KEY) {
    try {
      const [convResult, dbCache] = await Promise.all([
        getConversionsFromSupabase({ limit: 1500 }).catch(() => null),
        getLeadsSnapshotFromSupabase().catch(() => null)
      ]);
      if (convResult && Array.isArray(convResult.rows)) {
        for (const r of convResult.rows) {
          const leadObj = normalizeConversionRowToLead(r);
          leadObj._fromConversionsDb = true;
          convLeads.push(leadObj);
        }
      }
      if (dbCache) {
        const arr = Array.isArray(dbCache.leads) ? dbCache.leads : (Array.isArray(dbCache) ? dbCache : []);
        for (const cl of arr) snapshotLeads.push(cl);
      }
    } catch (_e) { }
  }

  const memLeads = Array.isArray(bridgeState.syncedLeads) ? bridgeState.syncedLeads : [];
  const sourceLeads = [];
  const indexByKey = new Map();
  const isFinalConfirmedLead = (item) =>
    Boolean(item && (Number(item.isConfirmed) === 1 || item.statusKey === "confirmed" || item.statusKey === "reconciled"));
  const getLeadUpdateTimestampMs = (item) => {
    if (!item || typeof item !== "object") return 0;
    const rawTs = item.updateTime || item.update_time || item.timeRaw || item.sales_time || "";
    const parsed = Date.parse(String(rawTs));
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const pushUniqueLead = (l) => {
    if (!l || typeof l !== "object") return;
    const cid = l.conversionId != null && String(l.conversionId).trim() !== "" ? String(l.conversionId).trim() : "";
    const dedupKey = cid || ((l.orderId || "") + "|" + (l.timeRaw || "") + "|" + (l.campaignName || ""));
    if (dedupKey && indexByKey.has(dedupKey)) {
      const idx = indexByKey.get(dedupKey);
      const prev = sourceLeads[idx];
      const incomingWins = getLeadUpdateTimestampMs(l) > getLeadUpdateTimestampMs(prev);
      const winner = incomingWins ? l : prev;
      const other = incomingWins ? prev : l;
      const mergedSubs = { ...(other.subs || {}), ...(winner.subs || {}) };
      const finalConfirmed = isFinalConfirmedLead(prev) || isFinalConfirmedLead(l);
      const merged = {
        ...other,
        ...winner,
        subs: mergedSubs,
        statusKey: finalConfirmed ? "confirmed" : (winner.statusKey || other.statusKey),
        isConfirmed: finalConfirmed ? 1 : (Number(winner.isConfirmed) || Number(other.isConfirmed) || 0),
        ctvRef: (prev.ctvSource === "manual" && prev.ctvRef) || (l.ctvSource === "manual" && l.ctvRef) || winner.ctvRef || other.ctvRef || ""
      };
      sourceLeads[idx] = merged;
      return;
    }
    if (dedupKey) indexByKey.set(dedupKey, sourceLeads.length);
    sourceLeads.push(l);
  };
  for (const cl of convLeads) pushUniqueLead(cl);
  for (const sl of snapshotLeads) pushUniqueLead(sl);
  for (const ml of memLeads) pushUniqueLead(ml);

  const perCtvStats = new Map();
  for (const c of teamCtvs) {
    const clickInfo = getClickSummaryForCtv(c);
    perCtvStats.set(String(c.ref).toLowerCase(), {
      clicks: clickInfo.total,
      clicks_today: clickInfo.today,
      total_orders: 0,
      pending_orders: 0,
      approved_orders: 0,
      reconciled_orders: 0,
      cancelled_orders: 0,
      order_value: 0,
      ctv_commission: 0,
      tl_commission: 0
    });
  }

  const totals = {
    clicks: 0,
    clicks_today: 0,
    total: 0,
    pending: 0,
    approved: 0,
    reconciled: 0,
    cancelled: 0,
    order_value: 0,
    ctv_commission: 0,
    tl_commission: 0
  };
  for (const st of perCtvStats.values()) {
    totals.clicks += st.clicks;
    totals.clicks_today += st.clicks_today;
  }

  const orders = [];
  for (const lead of sourceLeads) {
    const leadRefVal = resolveLeadRefWithFallbackServer(lead, ctvField, teamRefsSet, leadCtvMap);
    if (!leadRefVal || !teamRefsSet.has(leadRefVal)) continue;
    const ownerCtv = refToCtvMap.get(leadRefVal);
    if (!ownerCtv) continue;
    const ownerPrimaryRef = String(ownerCtv.ref || "").toLowerCase();
    const ctvStat = perCtvStats.get(ownerPrimaryRef);

    const status = mapViewOrderStatus(lead.statusKey);
    const leadProjectKey = resolveServerLeadProjectKey(lead.campaignName);
    const effectivePoliciesForCtv = resolveEffectiveProjectPoliciesForCtv(projectPolicies, ctvRateOverrides, ownerPrimaryRef);
    const { ctvComm, tlComm, effectiveRiskKey } = computeOrderCommissionsWithTlCap(
      lead,
      status,
      leadProjectKey,
      effectivePoliciesForCtv,
      tlCommission,
      leadRisks,
      defaultRisk,
      hasExplicitProjectPolicies
    );

    const isAllowed = status !== "cancelled";
    const orderVal = Number.isFinite(Number(lead.orderValue)) ? Number(lead.orderValue) : 0;

    totals.total += 1;
    totals[status] += 1;
    if (isAllowed) {
      totals.order_value += orderVal;
      totals.ctv_commission += ctvComm;
      totals.tl_commission += tlComm;
    }

    if (ctvStat) {
      ctvStat.total_orders += 1;
      ctvStat[status + "_orders"] += 1;
      if (isAllowed) {
        ctvStat.order_value += orderVal;
        ctvStat.ctv_commission += ctvComm;
        ctvStat.tl_commission += tlComm;
      }
    }

    const hasExplicitOrderId = Boolean(lead.orderId && String(lead.orderId).trim() !== "");
    const rawSourceOrder = hasExplicitOrderId ? String(lead.orderId).trim() : String(lead.conversionId || "").trim();
    const parsedSourceOrder = parseAccessTradeTransactionString(rawSourceOrder);
    const cleanSourceToken = parsedSourceOrder.orderIdToken || rawSourceOrder;
    const maskedOrderCandidate = hasExplicitOrderId ? maskOrderId(cleanSourceToken) : cleanSourceToken;
    const displayOrderId = maskedOrderCandidate.includes("****")
      ? maskedOrderCandidate.slice(0, 36)
      : /^0\d{7,}$/.test(maskedOrderCandidate)
        ? maskOrderId(maskedOrderCandidate).slice(0, 36)
        : maskedOrderCandidate.slice(0, 6);

    const riskCapitalized = effectiveRiskKey
      ? effectiveRiskKey.charAt(0).toUpperCase() + effectiveRiskKey.slice(1)
      : "";
    const rawCatNorm = normalizeCategoryLabel(lead.categoryId);
    const customerRiskRating =
      leadProjectKey === "tnex"
        ? ""
        : (riskCapitalized || (rawCatNorm && rawCatNorm !== "None" ? rawCatNorm : ""));

    // Allowlist DTO cho Team Lead: có cả ctv_commission và tl_commission, tuyệt đối KHÔNG có commission gốc PUB hay order_id gốc
    orders.push({
      id: displayOrderId,
      campaign: String(lead.campaignName || "Sản phẩm tài chính"),
      project_key: leadProjectKey || "vietcredit",
      ctv_name: String(ownerCtv.name || ownerCtv.ref),
      ctv_ref: String(ownerCtv.ref || ""),
      order_value: orderVal,
      time: String(lead.timeRaw || ""),
      category_id: customerRiskRating,
      customer_risk_rating: customerRiskRating,
      ctv_commission: isAllowed ? ctvComm : 0,
      tl_commission: isAllowed ? tlComm : 0,
      status,
      status_detail: String(lead.statusDetail || ""),
      status_detail_key: String(lead.statusDetailKey || "")
    });
  }

  orders.sort((a, b) => (Date.parse(b.time || "") || 0) - (Date.parse(a.time || "") || 0));

  const cfg = bridgeState.ctvLinkConfig || {};
  const projectsMap = cfg.projects && typeof cfg.projects === "object" ? cfg.projects : {};
  const projectsEnabled = {
    vietcredit: Boolean(hasProjectConfigData(projectsMap.vietcredit) || cfg.baseSalesLink || (cfg.publisher && cfg.campaign)),
    tnex: Boolean(hasProjectConfigData(projectsMap.tnex)),
    vpbank: Boolean(hasProjectConfigData(projectsMap.vpbank))
  };
  const viewBase = (typeof cfg.viewBase === "string" && cfg.viewBase.trim() ? cfg.viewBase.trim().replace(/\/+$/, "") : "") || reqOrigin || "";

  const ctvsOut = teamCtvs.map((c) => {
    const rKey = String(c.ref || "").toLowerCase();
    const st = perCtvStats.get(rKey) || {
      clicks: 0, clicks_today: 0, total_orders: 0, pending_orders: 0,
      approved_orders: 0, reconciled_orders: 0, cancelled_orders: 0,
      order_value: 0, ctv_commission: 0, tl_commission: 0
    };
    const vcLink = findSalesLinkForCtv(c, reqOrigin, "vietcredit");
    const tnexLink = findSalesLinkForCtv(c, reqOrigin, "tnex");
    const vpbankLink = findSalesLinkForCtv(c, reqOrigin, "vpbank");
    const dashUrl = c.active !== false && c.view && viewBase ? `${viewBase}/xem/${encodeURIComponent(c.view)}` : "";
    const shortLinksMap = bridgeState.ctvShortLinks || {};
    const findCachedShort = (pKey) => {
      for (const entry of Object.values(shortLinksMap)) {
        if (!entry || typeof entry !== "object" || !entry.shortUrl) continue;
        const t = String(entry.targetUrl || "");
        if (pKey === "dashboard") {
          if (c.view && t.includes("/xem/" + c.view)) return entry.shortUrl;
        } else if (pKey === "vietcredit") {
          if (t.endsWith("/l/" + c.ref) || t.includes("/l/" + c.ref + "?")) return entry.shortUrl;
        } else {
          if (t.includes("/l/" + c.ref + "/" + pKey)) return entry.shortUrl;
        }
      }
      return "";
    };
    return {
      id: c.id,
      name: String(c.name || ""),
      ref: String(c.ref || ""),
      active: c.active !== false,
      clicks: st.clicks,
      clicks_today: st.clicks_today,
      total_orders: st.total_orders,
      pending_orders: st.pending_orders,
      approved_orders: st.approved_orders,
      reconciled_orders: st.reconciled_orders,
      cancelled_orders: st.cancelled_orders,
      ctv_commission: st.ctv_commission,
      tl_commission: st.tl_commission,
      has_dashboard: Boolean(dashUrl),
      view_short_url: findCachedShort("dashboard") || "",
      project_links: {
        vietcredit: findCachedShort("vietcredit") || vcLink,
        tnex: findCachedShort("tnex") || tnexLink,
        vpbank: findCachedShort("vpbank") || vpbankLink
      },
      vpbank_short_cached: Boolean(findCachedShort("vpbank"))
    };
  });

  return {
    owner_name: String(policy.ownerName || "Dasboard PUB"),
    team_lead: {
      id: freshTl.id,
      code: freshTl.code,
      name: freshTl.name,
      active: freshTl.active !== false,
      can_create_ctv: freshTl.canCreateCtv === true,
      max_ctv: maxCtv,
      active_ctv_count: activeCtvCount
    },
    next_suggested_code: computeNextSuggestedAaCode(allCtvs),
    projects_enabled: projectsEnabled,
    totals,
    ctvs: ctvsOut,
    orders,
    updated_at: new Date().toISOString()
  };
}

const server = http.createServer(async (req, res) => {
  const reqMethod = (req.method || "GET").toUpperCase();
  const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
  const pathname = parsedUrl.pathname;

  if (reqMethod === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (reqMethod === "GET" && (pathname === "/" || pathname === "/index.html")) {
    serveHtmlFile(res, INDEX_HTML_PATH, "Không đọc được tệp index.html cùng thư mục.");
    return;
  }

  if (
    reqMethod === "GET" &&
    (pathname === "/ctv-view.html" ||
      pathname === "/xem" ||
      pathname === "/x" ||
      pathname.startsWith("/xem/") ||
      pathname.startsWith("/x/") ||
      /\/(?:xem|x)\/[a-z0-9]{1,64}\/?$/i.test(pathname))
  ) {
    serveHtmlFile(res, CTV_VIEW_HTML_PATH, "Không đọc được tệp ctv-view.html cùng thư mục.");
    return;
  }

  if (
    reqMethod === "GET" &&
    (pathname === "/tl-view.html" ||
      pathname === "/tl" ||
      pathname.startsWith("/tl/"))
  ) {
    serveHtmlFile(res, TL_VIEW_HTML_PATH, "Không đọc được tệp tl-view.html cùng thư mục.");
    return;
  }

  if ((reqMethod === "GET" || reqMethod === "HEAD") && pathname.startsWith("/l/")) {
    const rawPath = decodeURIComponent(pathname.slice(3)).replace(/\/+$/, "").trim();
    if (!rawPath) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><html lang='vi'><meta charset='utf-8'><title>Link không hợp lệ</title><body><h1>Link không hợp lệ</h1><p>Đường dẫn giới thiệu không đúng định dạng.</p></body></html>");
      return;
    }

    const slashIdx = rawPath.indexOf("/");
    const rawRef = (slashIdx > 0 ? rawPath.slice(0, slashIdx) : rawPath).trim();
    const reqProjectKey = (slashIdx > 0 ? rawPath.slice(slashIdx + 1).trim() : (parsedUrl.searchParams.get("p") || parsedUrl.searchParams.get("project") || "")).trim().toLowerCase();

    if (!/^[a-z0-9_]{3,40}$/i.test(rawRef)) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><html lang='vi'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>Link không hợp lệ</title><body style='font-family:system-ui,sans-serif;padding:24px;max-width:480px;margin:0 auto'><h1>Link không hợp lệ</h1><p>Đường dẫn giới thiệu này không đúng định dạng hoặc đã hết hạn.</p></body></html>");
      return;
    }

    const rawRefLower = rawRef.toLowerCase();
    const findMatchedInList = (list) =>
      (Array.isArray(list) ? list : []).find(
        (c) =>
          c &&
          (String(c.ref || "").toLowerCase() === rawRefLower ||
            getCtvAllRefs(c).includes(rawRefLower) ||
            (String(c.view || "").toLowerCase() === rawRefLower && !RETIRED_VIEW_CODES.has(rawRefLower)))
      );
    const existingCtv = findMatchedInList(bridgeState.ctvList);
    if (existingCtv && existingCtv.active === false) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><html lang='vi'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>Link tạm ngừng</title><body style='font-family:system-ui,sans-serif;padding:24px;max-width:480px;margin:0 auto'><h1>Link bán hàng chưa sẵn sàng</h1><p>Mã cộng tác viên này đã ngừng hoạt động. Vui lòng liên hệ người quản lý.</p></body></html>");
      return;
    }

    let matchedCtv = existingCtv && existingCtv.active !== false ? existingCtv : null;

    if (!matchedCtv && bridgeState.mode !== "demo") {
      const primaryRefForAlias = RETIRED_DUPLICATE_ALIAS_TO_PRIMARY[rawRefLower] || rawRef;
      const dbCtv = await getCtvByRefFromSupabase(primaryRefForAlias);
      if (dbCtv && dbCtv.active) {
        matchedCtv = dbCtv;
        bridgeState.ctvList.push(dbCtv);
      }
    }
    if (!matchedCtv && bridgeState.mode !== "demo" && !RETIRED_VIEW_CODES.has(rawRefLower)) {
      const dbCtvByView = await getCtvByViewCodeFromSupabase(rawRef);
      if (dbCtvByView && dbCtvByView.active) {
        matchedCtv = dbCtvByView;
        bridgeState.ctvList.push(dbCtvByView);
      }
    }
    if (!matchedCtv && bridgeState.mode !== "demo") {
      // Thử nạp danh sách CTV từ app_settings trên Supabase nếu Vercel vừa khởi động lại
      const dbSettingsForCtv = await getSettingsFromSupabase();
      if (dbSettingsForCtv && Array.isArray(dbSettingsForCtv.ctvList)) {
        for (const sc of dbSettingsForCtv.ctvList) {
          if (!sc) continue;
          if (
            String(sc.ref || "").toLowerCase() === rawRefLower ||
            getCtvAllRefs(sc).includes(rawRefLower) ||
            (String(sc.view || "").toLowerCase() === rawRefLower && !RETIRED_VIEW_CODES.has(rawRefLower))
          ) {
            if (sc.active !== false) {
              matchedCtv = sc;
            }
          }
          const exIdx = bridgeState.ctvList.findIndex((c) => c && c.ref === sc.ref);
          if (exIdx >= 0) {
            bridgeState.ctvList[exIdx] = { ...bridgeState.ctvList[exIdx], ...sc };
          } else {
            bridgeState.ctvList.push(sc);
          }
        }
      }
    }
    if (!matchedCtv) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><html lang='vi'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>Link tạm ngừng</title><body style='font-family:system-ui,sans-serif;padding:24px;max-width:480px;margin:0 auto'><h1>Link bán hàng chưa sẵn sàng</h1><p>Mã cộng tác viên này chưa được đồng bộ hoặc đã ngừng hoạt động. Vui lòng liên hệ người quản lý.</p></body></html>");
      return;
    }

    const outboundRef = getCtvAllRefs(matchedCtv).includes(rawRefLower) ? rawRefLower : matchedCtv.ref;
    const field = normalizeCtvFieldServer(bridgeState.policy && bridgeState.policy.ctvField);
    let destUrl = buildFallbackFullSalesLink(bridgeState.ctvLinkConfig || {}, outboundRef, field, reqProjectKey);
    let destObj = null;
    try {
      destObj = destUrl ? new URL(destUrl) : null;
    } catch (_e) {
      destObj = null;
    }

    // Nếu chưa cấu hình link AccessTrade hợp lệ → load lại settings từ Supabase rồi thử lại
    if (!destObj || destObj.protocol !== "https:" || !isAllowedOutboundSalesHost(destObj.hostname)) {
      const dbSettingsForLink = await getSettingsFromSupabase();
      if (dbSettingsForLink && dbSettingsForLink.ctvLinkConfig) {
        bridgeState.ctvLinkConfig = mergeCtvLinkConfigs(bridgeState.ctvLinkConfig, dbSettingsForLink.ctvLinkConfig, false);
        if (dbSettingsForLink.policy) bridgeState.policy = { ...bridgeState.policy, ...dbSettingsForLink.policy };
        const retryUrl = buildFallbackFullSalesLink(bridgeState.ctvLinkConfig, outboundRef,
          normalizeCtvFieldServer(bridgeState.policy && bridgeState.policy.ctvField), reqProjectKey);
        try {
          const retryObj = retryUrl ? new URL(retryUrl) : null;
          if (retryObj && retryObj.protocol === "https:" && isAllowedOutboundSalesHost(retryObj.hostname)) {
            destObj = retryObj;
          }
        } catch (_e2) { }
      }
    }

    if (!destObj || destObj.protocol !== "https:" || !isAllowedOutboundSalesHost(destObj.hostname)) {
      res.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><html lang='vi'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>Chưa cấu hình link</title><body style='font-family:system-ui,sans-serif;padding:24px;max-width:480px;margin:0 auto'><h1>Liên kết chưa sẵn sàng</h1><p>Quản trị viên chưa cấu hình link chiến dịch AccessTrade. Vui lòng liên hệ người quản lý để được hỗ trợ.</p></body></html>");
      return;
    }

    if (isRealHumanClickRequest(req)) {
      recordRealClick(outboundRef);
      await Promise.race([triggerClickPersistToSupabase(outboundRef), sleepMs(1200)]);
    }

    const effectiveProjectKey =
      reqProjectKey ||
      (bridgeState.ctvLinkConfig && typeof bridgeState.ctvLinkConfig.defaultProject === "string"
        ? bridgeState.ctvLinkConfig.defaultProject.trim().toLowerCase()
        : "") ||
      "vietcredit";
    appendParallelUtmToRedirectUrl(destObj, outboundRef, effectiveProjectKey, field);

    res.writeHead(302, {
      Location: destObj.toString(),
      "Cache-Control": "no-store, no-cache, must-revalidate, private",
      Pragma: "no-cache",
      "Referrer-Policy": "no-referrer"
    });
    res.end();
    return;
  }

  if (reqMethod === "GET" && pathname === "/api/admin/bootstrap") {
    if (!requireAdminAuth(req, res)) return;

    let ctvList = bridgeState.ctvList;
    let dbSettings = null;
    let hasAccessKeyOnServer = Boolean(ENV_ACCESSTRADE_KEY || bridgeRuntimeKey);
    try {
      const dbCtvs = await getCtvsFromSupabase();
      if (Array.isArray(dbCtvs) && dbCtvs.length > 0) {
        ctvList = dbCtvs;
        bridgeState.ctvList = dbCtvs;
      }
      const fetchedSettings = await getSettingsFromSupabase();
      if (fetchedSettings) {
        dbSettings = fetchedSettings;
        if (fetchedSettings.policy) bridgeState.policy = { ...bridgeState.policy, ...fetchedSettings.policy };
        if (fetchedSettings.ctvLinkConfig) bridgeState.ctvLinkConfig = mergeCtvLinkConfigs(bridgeState.ctvLinkConfig, fetchedSettings.ctvLinkConfig, false);
        if (fetchedSettings.ctvShortLinks) bridgeState.ctvShortLinks = mergeShortLinksImmutable(fetchedSettings.ctvShortLinks, bridgeState.ctvShortLinks);
        if (fetchedSettings.legacyViews) bridgeState.legacyViews = mergeLegacyViewsMaps(fetchedSettings.legacyViews, bridgeState.legacyViews);
        if (Array.isArray(fetchedSettings.teamLeads) && fetchedSettings.teamLeads.length > 0) {
          bridgeState.teamLeads = sanitizeTeamLeadsList(fetchedSettings.teamLeads, bridgeState.teamLeads);
        }
        if (Array.isArray(fetchedSettings.ctvList) && Array.isArray(ctvList)) {
          const aliasFromSettings = new Map();
          const teamLeadFromSettings = new Map();
          for (const sc of fetchedSettings.ctvList) {
            if (!sc || !sc.ref) continue;
            const scRef = String(sc.ref).trim().toLowerCase();
            if (Array.isArray(sc.aliasRefs) && sc.aliasRefs.length > 0) {
              aliasFromSettings.set(scRef, sc.aliasRefs);
            }
            if (typeof sc.teamLeadId === "string" && sc.teamLeadId.trim()) {
              teamLeadFromSettings.set(scRef, sc.teamLeadId.trim());
            }
          }
          ctvList = ctvList.map((c) => {
            if (!c || !c.ref) return c;
            const rKey = String(c.ref).trim().toLowerCase();
            const foundAliases = aliasFromSettings.get(rKey);
            const foundTlId = teamLeadFromSettings.get(rKey);
            const next = { ...c };
            if (foundAliases && foundAliases.length > 0) next.aliasRefs = foundAliases;
            if (foundTlId) next.teamLeadId = foundTlId;
            return next;
          });
        }
        if (fetchedSettings.accessKey) {
          hasAccessKeyOnServer = true;
          if (!bridgeRuntimeKey) {
            bridgeRuntimeKey = fetchedSettings.accessKey;
          }
        }
      }
      const dbClicks = await getClicksFromSupabase();
      if (dbClicks) {
        for (const [k, v] of Object.entries(dbClicks)) {
          if (!bridgeState.clickStats[k] || (v.total > (bridgeState.clickStats[k].total || 0))) {
            bridgeState.clickStats[k] = v;
          }
        }
      }
    } catch (_e) { }

    // Tuyệt đối không trả accessKey hay mã xem bí mật (view) qua /api/admin/bootstrap
    const sanitizedCtvList = [];
    for (const c of (Array.isArray(ctvList) ? ctvList : [])) {
      if (!c || !c.ref) continue;
      const rLower = String(c.ref).trim().toLowerCase();
      if (RETIRED_DUPLICATE_ALIAS_TO_PRIMARY[rLower]) continue;
      const aliases = getCtvAllRefs(c).filter((a) => a !== rLower);
      const rowOut = {
        id: c.id,
        name: c.name,
        ref: c.ref,
        active: c.active !== false
      };
      if (typeof c.teamLeadId === "string" && c.teamLeadId.trim()) rowOut.teamLeadId = c.teamLeadId.trim();
      if (aliases.length > 0) rowOut.aliasRefs = aliases;
      sanitizedCtvList.push(rowOut);
    }

    let sanitizedSettings = null;
    if (dbSettings && typeof dbSettings === "object") {
      const { accessKey: _droppedKey, ctvList: _droppedCtvList, teamLeads: _droppedTl, ...safeRest } = dbSettings;
      sanitizedSettings = {
        ...safeRest,
        teamLeads: stripTeamLeadSecretsForAdmin(bridgeState.teamLeads),
        ctvShortLinks: stripForceFlagsFromShortLinks(bridgeState.ctvShortLinks),
        legacyViews: sanitizeLegacyViewsMap(bridgeState.legacyViews),
        hasAccessKey: Boolean(dbSettings.accessKey || ENV_ACCESSTRADE_KEY || bridgeRuntimeKey)
      };
    }

    sendJson(res, 200, {
      ok: true,
      adminAuthEnabled: Boolean(ADMIN_SECRET),
      hasAccessKey: hasAccessKeyOnServer,
      ctvList: sanitizedCtvList,
      teamLeads: stripTeamLeadSecretsForAdmin(bridgeState.teamLeads),
      settings: sanitizedSettings,
      clicksByRef: buildClicksSummaryMap()
    });
    return;
  }

  if (reqMethod === "GET" && pathname === "/api/admin/ctv-views") {
    if (!requireAdminAuth(req, res)) return;

    let ctvList = Array.isArray(bridgeState.ctvList) ? bridgeState.ctvList : [];
    try {
      const dbCtvs = await getCtvsFromSupabase();
      if (Array.isArray(dbCtvs) && dbCtvs.length > 0) {
        ctvList = dbCtvs;
        bridgeState.ctvList = dbCtvs;
      }
      await hydrateBridgeSettingsFromSupabase(false);
      if (bridgeState.mode !== "demo") {
        const healed = await healAndPreserveCtvViews(ctvList, { targetMode: bridgeState.mode });
        ctvList = healed.list;
        bridgeState.ctvList = healed.list;
        if (healed.healedAny && SUPABASE_URL && SUPABASE_KEY) {
          saveCtvsToSupabase(ctvList, false).catch(() => { });
        }
      }
    } catch (_e) { }

    const viewsByRef = {};
    for (const c of ctvList) {
      if (c && c.ref && c.view && c.active !== false) {
        viewsByRef[String(c.ref).toLowerCase()] = String(c.view);
      }
    }
    sendJson(res, 200, {
      ok: true,
      viewsByRef,
      legacyViewsByRef: sanitizeLegacyViewsMap(bridgeState.legacyViews)
    });
    return;
  }

  if (reqMethod === "POST" && pathname === "/api/admin/restore-legacy-view") {
    if (!requireAdminAuth(req, res)) return;
    let body;
    try {
      body = await readJsonBody(req, 16384);
    } catch (readErr) {
      sendJson(res, readErr && readErr.statusCode ? readErr.statusCode : 400, {
        error: readErr && readErr.message ? readErr.message : "Dữ liệu khôi phục link không hợp lệ."
      });
      return;
    }

    const refLower = String(body.ref || "").trim().toLowerCase();
    const oldLink = typeof body.oldLink === "string" ? body.oldLink.trim() : "";
    const promotePrimary = body.promotePrimary !== false;

    if (!/^[a-z0-9]{4,20}$/.test(refLower)) {
      sendJson(res, 400, { error: "Mã CTV (ref) không hợp lệ." });
      return;
    }

    if (bridgeState.mode !== "demo" && SUPABASE_URL && SUPABASE_KEY) {
      try {
        const dbCtvs = await getCtvsFromSupabase();
        if (Array.isArray(dbCtvs) && dbCtvs.length > 0) {
          bridgeState.ctvList = dbCtvs;
        }
        await hydrateBridgeSettingsFromSupabase(false);
      } catch (_e) { }
    }

    const ctvIdx = (Array.isArray(bridgeState.ctvList) ? bridgeState.ctvList : []).findIndex(
      (c) => c && String(c.ref || "").toLowerCase() === refLower
    );
    if (ctvIdx < 0) {
      sendJson(res, 404, { error: "Không tìm thấy CTV với mã " + refLower + "." });
      return;
    }
    const targetCtv = bridgeState.ctvList[ctvIdx];
    if (targetCtv.active === false) {
      sendJson(res, 400, { error: "CTV này đang nghỉ. Hãy bấm 'Cho làm lại' trước khi khôi phục link." });
      return;
    }

    let resolved;
    try {
      resolved = await resolveLegacyViewInput(oldLink, resolveRequestOrigin(req));
    } catch (resolveErr) {
      const status = resolveErr && resolveErr.statusCode ? resolveErr.statusCode : 400;
      sendJson(res, status, { error: resolveErr && resolveErr.message ? resolveErr.message : "Không thể giải mã link cũ." });
      return;
    }

    const restoredCode = resolved.viewCode;
    // Kiểm tra trùng với CTV khác
    for (const c of bridgeState.ctvList) {
      if (!c) continue;
      const otherRef = String(c.ref || "").toLowerCase();
      if (otherRef === refLower) continue;
      if (otherRef === restoredCode || (c.view && c.view.toLowerCase() === restoredCode)) {
        sendJson(res, 409, { error: "Mã xem này đang thuộc về CTV khác (" + (c.name || otherRef) + ")." });
        return;
      }
      if (isCodeInLegacyViews(otherRef, restoredCode, bridgeState.legacyViews)) {
        sendJson(res, 409, { error: "Mã xem này đã gắn cho CTV khác (" + (c.name || otherRef) + ")." });
        return;
      }
    }

    const previousPrimaryView = String(targetCtv.view || "").trim().toLowerCase();
    let updatedLegacy = addLegacyViewCode(bridgeState.legacyViews, refLower, restoredCode);
    if (previousPrimaryView && previousPrimaryView !== restoredCode) {
      updatedLegacy = addLegacyViewCode(updatedLegacy, refLower, previousPrimaryView);
    }
    bridgeState.legacyViews = updatedLegacy;

    if (promotePrimary) {
      bridgeState.ctvList[ctvIdx] = {
        ...targetCtv,
        view: restoredCode
      };
    }

    let storedShortEntry = null;
    const reqOrigin = resolveRequestOrigin(req);
    const fallbackOrigin =
      (bridgeState.ctvLinkConfig && bridgeState.ctvLinkConfig.viewBase) ||
      reqOrigin ||
      "https://fintrack-dashboard-wine.vercel.app";
    let targetOrigin = fallbackOrigin;
    if (resolved.resolvedUrl) {
      try {
        targetOrigin = new URL(resolved.resolvedUrl).origin;
      } catch (_ignoreOrigin) { }
    }
    const canonicalFullViewUrl = targetOrigin.replace(/\/+$/, "") + "/xem/" + restoredCode;
    const deleteShortKeys = [];
    if (resolved.shortUrl) {
      const shortStoreKey = "short_auto|" + canonicalFullViewUrl;
      const targetNorm = normalizeComparableShortTargetUrl(canonicalFullViewUrl);
      for (const existingKey of Object.keys(bridgeState.ctvShortLinks || {})) {
        const ent = bridgeState.ctvShortLinks[existingKey];
        const entUrl = resolveKeyTargetUrlFromEntry(existingKey, ent);
        if (normalizeComparableShortTargetUrl(entUrl) === targetNorm && existingKey !== shortStoreKey) {
          deleteShortKeys.push(existingKey);
          delete bridgeState.ctvShortLinks[existingKey];
        }
      }
      storedShortEntry = {
        shortUrl: resolved.shortUrl,
        fullUrl: canonicalFullViewUrl,
        provider: resolved.provider || "isgd",
        providerLabel: resolved.providerLabel || "is.gd (Dashboard)",
        createdAt: new Date().toISOString(),
        forceUpdated: true
      };
      bridgeState.ctvShortLinks[shortStoreKey] = storedShortEntry;
    }

    saveBridgeStateToDisk();
    if (bridgeState.mode !== "demo" && SUPABASE_URL && SUPABASE_KEY) {
      await Promise.all([
        promotePrimary ? saveCtvsToSupabase([bridgeState.ctvList[ctvIdx]], false) : Promise.resolve(true),
        persistBridgeSettingsSafe({ deleteShortKeys })
      ]).catch(() => { });
    }
    bridgeState.ctvShortLinks = stripForceFlagsFromShortLinks(bridgeState.ctvShortLinks);

    sendJson(res, 200, {
      ok: true,
      ref: refLower,
      restoredCode,
      view: bridgeState.ctvList[ctvIdx].view,
      shortUrl: resolved.shortUrl || "",
      shortCacheKey: resolved.shortUrl ? ("short_auto|" + canonicalFullViewUrl) : "",
      shortEntry: storedShortEntry
        ? {
          shortUrl: storedShortEntry.shortUrl,
          fullUrl: storedShortEntry.fullUrl,
          provider: storedShortEntry.provider,
          providerLabel: storedShortEntry.providerLabel,
          createdAt: storedShortEntry.createdAt
        }
        : null,
      legacyViews: bridgeState.legacyViews[refLower] || []
    });
    return;
  }

  if (reqMethod === "GET" && pathname === "/api/ctv-clicks") {
    if (!requireAdminAuth(req, res)) return;
    if (bridgeState.mode !== "demo") {
      try {
        const dbClicks = await getClicksFromSupabase();
        if (dbClicks) {
          for (const [k, v] of Object.entries(dbClicks)) {
            if (!bridgeState.clickStats[k] || (v.total > (bridgeState.clickStats[k].total || 0))) {
              bridgeState.clickStats[k] = v;
            }
          }
        }
      } catch (_e) { }
    }
    sendJson(res, 200, {
      ok: true,
      serverTime: new Date().toISOString(),
      clicksByRef: buildClicksSummaryMap()
    });
    return;
  }

  if (reqMethod === "POST" && pathname === "/api/ctv-bridge/sync") {
    if (!requireAdminAuth(req, res)) return;
    let body;
    try {
      body = await readJsonBody(req, 524288);
    } catch (readErr) {
      sendJson(res, readErr && readErr.statusCode ? readErr.statusCode : 400, {
        error: readErr && readErr.message ? readErr.message : "Dữ liệu đồng bộ không hợp lệ."
      });
      return;
    }

    const headerKeyRaw = req.headers["x-accesstrade-key"];
    if (typeof headerKeyRaw === "string" && headerKeyRaw.trim()) {
      bridgeRuntimeKey = headerKeyRaw.trim();
    } else if (body.mode === "demo") {
      bridgeRuntimeKey = "";
    }

    const cleanCtvListRaw = [];
    const incomingAliasMap = new Map();
    if (Array.isArray(body.ctvList)) {
      for (const c of body.ctvList) {
        if (!c || typeof c !== "object") continue;
        const ref = typeof c.ref === "string" ? c.ref.trim() : "";
        const refLower = ref.toLowerCase();
        const view = typeof c.view === "string" ? c.view.trim() : "";
        const name = typeof c.name === "string" ? c.name.trim().slice(0, 40) : "";
        if (!name || !/^[a-z0-9]{4,20}$/.test(ref)) continue;
        const foldedPrimary = RETIRED_DUPLICATE_ALIAS_TO_PRIMARY[refLower];
        if (foldedPrimary) {
          if (!incomingAliasMap.has(foldedPrimary)) incomingAliasMap.set(foldedPrimary, new Set());
          incomingAliasMap.get(foldedPrimary).add(refLower);
          continue;
        }
        const entry = {
          id: String(c.id || ref),
          name,
          ref,
          view: c.active !== false && /^[a-z0-9]{10,40}$/.test(view) && !RETIRED_VIEW_CODES.has(view.toLowerCase()) ? view : "",
          active: c.active !== false
        };
        if (typeof c.teamLeadId === "string" && c.teamLeadId.trim()) {
          entry.teamLeadId = c.teamLeadId.trim().slice(0, 48);
        } else if (c.teamLeadId === null || c.teamLeadId === "") {
          entry.teamLeadId = "";
        }
        if (Array.isArray(c.aliasRefs) && c.aliasRefs.length > 0) {
          entry.aliasRefs = c.aliasRefs.map((x) => String(x || "").trim().toLowerCase()).filter(Boolean);
        }
        cleanCtvListRaw.push(entry);
      }
      for (const item of cleanCtvListRaw) {
        const extraAliases = incomingAliasMap.get(String(item.ref || "").toLowerCase());
        if (extraAliases && extraAliases.size > 0) {
          item.aliasRefs = Array.from(new Set([...(item.aliasRefs || []), ...extraAliases]));
        }
      }
    }

    // Chặn tạo mới bản ghi trùng tên với CTV đã có sẵn (nhưng vẫn cho phép đồng bộ danh sách cũ đang tồn tại)
    const existingKnownRefs = new Set(
      (Array.isArray(bridgeState.ctvList) ? bridgeState.ctvList : [])
        .map((c) => (c && c.ref ? String(c.ref).trim().toLowerCase() : ""))
        .filter(Boolean)
    );
    const seenIncomingNames = new Map();
    for (const item of cleanCtvListRaw) {
      const nKey = normalizeCtvNameKey(item.name);
      const rKey = String(item.ref || "").toLowerCase();
      if (!nKey) continue;
      if (seenIncomingNames.has(nKey)) {
        const prevRef = seenIncomingNames.get(nKey);
        if (!existingKnownRefs.has(rKey) || !existingKnownRefs.has(prevRef)) {
          sendJson(res, 409, {
            error: `Biệt danh/Mã CTV '${item.name}' bị trùng lặp giữa '${prevRef}' và '${item.ref}'.`
          });
          return;
        }
      }
      seenIncomingNames.set(nKey, rKey);
    }

    const targetModePre = body.mode === "demo" ? "demo" : "real";
    const healedCtvResult = await healAndPreserveCtvViews(cleanCtvListRaw, { targetMode: targetModePre });
    const cleanCtvList = healedCtvResult.list;

    const rawCfg = body.ctvLinkConfig && typeof body.ctvLinkConfig === "object" ? body.ctvLinkConfig : {};
    const rawPolicy = body.policy && typeof body.policy === "object" ? body.policy : {};
    const rawAtRates = rawPolicy.atRates && typeof rawPolicy.atRates === "object" ? rawPolicy.atRates : {};
    const rawCtvRates = rawPolicy.ctvRates && typeof rawPolicy.ctvRates === "object" ? rawPolicy.ctvRates : {};
    const normalizedAtRates = {
      low: Number(rawAtRates.low) > 0 ? Number(rawAtRates.low) : DEFAULT_AT_RATES.low,
      medium: Number(rawAtRates.medium) > 0 ? Number(rawAtRates.medium) : DEFAULT_AT_RATES.medium,
      high: Number(rawAtRates.high) > 0 ? Number(rawAtRates.high) : DEFAULT_AT_RATES.high
    };
    const normalizedCtvRates = {
      low: Number(rawCtvRates.low) >= 0 && rawCtvRates.low !== "" && rawCtvRates.low != null ? Number(rawCtvRates.low) : DEFAULT_CTV_RATES.low,
      medium: Number(rawCtvRates.medium) >= 0 && rawCtvRates.medium !== "" && rawCtvRates.medium != null ? Number(rawCtvRates.medium) : DEFAULT_CTV_RATES.medium,
      high: Number(rawCtvRates.high) >= 0 && rawCtvRates.high !== "" && rawCtvRates.high != null ? Number(rawCtvRates.high) : DEFAULT_CTV_RATES.high
    };
    const prevProjectPolicies = (bridgeState.policy && bridgeState.policy.projectPolicies) || null;
    const fallbackProjOnly = prevProjectPolicies
      ? { tnex: prevProjectPolicies.tnex, other: prevProjectPolicies.other }
      : null;
    const nextProjectPolicies = sanitizeProjectPoliciesServer(
      rawPolicy.projectPolicies && typeof rawPolicy.projectPolicies === "object"
        ? rawPolicy.projectPolicies
        : fallbackProjOnly,
      normalizedAtRates,
      normalizedCtvRates
    );

    const rawTlCommission = rawPolicy.tlCommission && typeof rawPolicy.tlCommission === "object"
      ? rawPolicy.tlCommission
      : (bridgeState.policy && bridgeState.policy.tlCommission) || DEFAULT_TL_COMMISSION_POLICY;
    const tlCommValidation = validateTlCommissionNotExceedingBase(rawTlCommission, nextProjectPolicies);
    if (!tlCommValidation.ok) {
      sendJson(res, 400, { error: tlCommValidation.error });
      return;
    }
    const nextTlCommission = sanitizeTlCommissionPolicy(rawTlCommission, nextProjectPolicies);

    const rawCtvRateOverrides =
      rawPolicy.ctvRateOverrides && typeof rawPolicy.ctvRateOverrides === "object" && !Array.isArray(rawPolicy.ctvRateOverrides)
        ? rawPolicy.ctvRateOverrides
        : (bridgeState.policy && bridgeState.policy.ctvRateOverrides) || {};
    const ovValidation = validateCtvRateOverridesNotExceedingBase(rawCtvRateOverrides, nextProjectPolicies);
    if (!ovValidation.ok) {
      sendJson(res, 400, { error: ovValidation.error });
      return;
    }
    const nextCtvRateOverrides = sanitizeCtvRateOverridesServer(rawCtvRateOverrides, nextProjectPolicies);

    const cleanLeads = [];
    if (Array.isArray(body.leads)) {
      for (const l of body.leads.slice(0, 2000)) {
        if (!l || typeof l !== "object") continue;
        cleanLeads.push(sanitizeSnapshotLead(l));
      }
    }

    const targetMode = body.mode === "demo" ? "demo" : "real";
    const incomingProjects = sanitizeProjectsMap(rawCfg.projects);
    const hasIncomingProjects = Object.keys(incomingProjects).some((k) => hasProjectConfigData(incomingProjects[k]));
    let baseLinkCfg = bridgeState.ctvLinkConfig || {};
    const hasMemoryProjects = baseLinkCfg.projects && Object.keys(baseLinkCfg.projects).some((k) => hasProjectConfigData(baseLinkCfg.projects[k]));

    let baseShortLinks = bridgeState.ctvShortLinks || {};
    let baseLegacyViews = bridgeState.legacyViews || {};
    let baseTeamLeads = Array.isArray(bridgeState.teamLeads) ? bridgeState.teamLeads : [];
    let existingDbSnapshotLeads =
      (!SUPABASE_URL || !SUPABASE_KEY) &&
        bridgeState &&
        bridgeState.mode === "real" &&
        Array.isArray(bridgeState.syncedLeads)
        ? bridgeState.syncedLeads
        : [];
    const skipLeadsSnapshot = Boolean(body.skipLeadsSnapshot);

    // Khi đồng bộ chế độ thật, nạp settings từ Supabase để merge bất biến ctvShortLinks & legacyViews (tránh trình duyệt mất cache làm ghi đè rỗng)
    if (targetMode !== "demo" && SUPABASE_URL && SUPABASE_KEY) {
      const [existingDbSettings, existingDbSnap] = await Promise.all([
        getSettingsFromSupabase().catch(() => null),
        !skipLeadsSnapshot && cleanLeads.length > 0
          ? getLeadsSnapshotFromSupabase().catch(() => null)
          : Promise.resolve(null)
      ]);
      if (existingDbSettings && typeof existingDbSettings === "object") {
        if (!hasIncomingProjects && !hasMemoryProjects && existingDbSettings.ctvLinkConfig) {
          baseLinkCfg = mergeCtvLinkConfigs(baseLinkCfg, existingDbSettings.ctvLinkConfig, false);
        }
        if (existingDbSettings.ctvShortLinks) {
          baseShortLinks = mergeShortLinksImmutable(existingDbSettings.ctvShortLinks, baseShortLinks);
        }
        if (existingDbSettings.legacyViews) {
          baseLegacyViews = mergeLegacyViewsMaps(existingDbSettings.legacyViews, baseLegacyViews);
        }
        if (Array.isArray(existingDbSettings.teamLeads) && existingDbSettings.teamLeads.length > 0 && baseTeamLeads.length === 0) {
          baseTeamLeads = sanitizeTeamLeadsList(existingDbSettings.teamLeads, baseTeamLeads);
        }
      }
      if (existingDbSnap && Array.isArray(existingDbSnap.leads) && existingDbSnap.leads.length > 0) {
        existingDbSnapshotLeads = existingDbSnap.leads;
      }
    }

    const mergedCleanLeads =
      skipLeadsSnapshot
        ? existingDbSnapshotLeads
        : cleanLeads.length > 0
          ? mergeSnapshotLeadsServer(cleanLeads, existingDbSnapshotLeads)
          : existingDbSnapshotLeads;

    const mergedShortLinks = mergeShortLinksImmutable(baseShortLinks, body.ctvShortLinks);
    let nextLegacyViews = mergeLegacyViewsMaps(baseLegacyViews, body.legacyViews);
    const revokeLegacyRefLower = typeof body.revokeLegacyRef === "string" ? body.revokeLegacyRef.trim().toLowerCase() : "";
    if (revokeLegacyRefLower) {
      delete nextLegacyViews[revokeLegacyRefLower];
    }

    const syncCfgPayload = body.ctvLinkConfig && typeof body.ctvLinkConfig === "object"
      ? { ...rawCfg, trackClicks: rawCfg.trackClicks === true }
      : rawCfg;

    const nextTeamLeads = Array.isArray(body.teamLeads)
      ? sanitizeTeamLeadsList(body.teamLeads, baseTeamLeads)
      : baseTeamLeads;

    bridgeState = {
      mode: targetMode,
      ctvList: cleanCtvList,
      teamLeads: nextTeamLeads,
      ctvLinkConfig: mergeCtvLinkConfigs(baseLinkCfg, syncCfgPayload, true),
      ctvShortLinks: mergedShortLinks,
      legacyViews: nextLegacyViews,
      clickStats: sanitizeClickStatsMap(bridgeState.clickStats),
      policy: {
        ownerName: typeof rawPolicy.ownerName === "string" && rawPolicy.ownerName.trim() ? rawPolicy.ownerName.trim() : "Dasboard Fin",
        ctvField: normalizeCtvFieldServer(rawPolicy.ctvField),
        defaultRisk: normalizeRiskTier(rawPolicy.defaultRisk) || "high",
        atRates: { ...nextProjectPolicies.vietcredit.atRates },
        ctvRates: { ...nextProjectPolicies.vietcredit.ctvRates },
        projectPolicies: nextProjectPolicies,
        tlCommission: nextTlCommission,
        ctvRateOverrides: nextCtvRateOverrides,
        leadRisks:
          rawPolicy.leadRisks && typeof rawPolicy.leadRisks === "object" && !Array.isArray(rawPolicy.leadRisks)
            ? rawPolicy.leadRisks
            : {},
        leadCtvMap: sanitizeLeadCtvMapServer(
          rawPolicy.leadCtvMap && typeof rawPolicy.leadCtvMap === "object"
            ? rawPolicy.leadCtvMap
            : (bridgeState.policy && bridgeState.policy.leadCtvMap)
        ),
        ctvBadges:
          rawPolicy.ctvBadges && typeof rawPolicy.ctvBadges === "object" && !Array.isArray(rawPolicy.ctvBadges)
            ? rawPolicy.ctvBadges
            : (bridgeState.policy && bridgeState.policy.ctvBadges) || null,
        ctvExtraStats:
          rawPolicy.ctvExtraStats && typeof rawPolicy.ctvExtraStats === "object" && !Array.isArray(rawPolicy.ctvExtraStats)
            ? rawPolicy.ctvExtraStats
            : (bridgeState.policy && bridgeState.policy.ctvExtraStats) || {}
      },
      syncedLeads: mergedCleanLeads,
      accessKey: bridgeRuntimeKey || (bridgeState && bridgeState.accessKey) || ""
    };
    saveBridgeStateToDisk();

    // Chỉ đồng bộ lên Supabase ở chế độ thật và chờ hoàn tất trước khi phản hồi để Vercel serverless không đóng tiến trình sớm
    if (bridgeState.mode !== "demo") {
      const supaPromises = [
        saveCtvsToSupabase(cleanCtvList, Boolean(body.replaceCtvList)),
        saveSettingsToSupabase({
          mode: bridgeState.mode,
          policy: bridgeState.policy,
          ctvLinkConfig: bridgeState.ctvLinkConfig,
          ctvShortLinks: bridgeState.ctvShortLinks,
          legacyViews: bridgeState.legacyViews,
          accessKey: bridgeState.accessKey,
          ctvList: cleanCtvList,
          teamLeads: bridgeState.teamLeads
        })
      ];
      if (!skipLeadsSnapshot && cleanLeads.length > 0 && mergedCleanLeads.length > 0) {
        supaPromises.push(saveLeadsSnapshotToSupabase(mergedCleanLeads));
      }
      await Promise.all(supaPromises).catch(() => { });
    }

    sendJson(res, 200, {
      ok: true,
      count: cleanCtvList.length,
      teamLeads: stripTeamLeadSecretsForAdmin(bridgeState.teamLeads),
      clicksByRef: buildClicksSummaryMap()
    });
    return;
  }

  // ===== TEAM LEAD PORTAL APIs (/api/tl/:code/*) =====
  const tlApiMatch = pathname.match(/^\/api\/tl\/([a-z0-9]{12,40})\/(login|data|ctvs|shorten)$/i);
  if (tlApiMatch) {
    const tlCode = tlApiMatch[1].toLowerCase();
    const tlAction = tlApiMatch[2].toLowerCase();

    if (!checkViewRateLimit(req)) {
      sendJson(res, 429, { error: "Bạn thao tác quá nhanh. Vui lòng thử lại sau giây lát." });
      return;
    }

    const tl = await findTeamLeadByViewCode(tlCode);
    if (!tl) {
      sendJson(res, 404, { error: "Không tìm thấy cổng Team Lead tương ứng." });
      return;
    }
    if (tl.active === false) {
      sendJson(res, 403, { error: "Tài khoản Team Lead này đang tạm khóa. Vui lòng liên hệ Admin." });
      return;
    }
    if (!tl.passwordHash) {
      sendJson(res, 403, { error: "Admin chưa thiết lập mật khẩu cho Team Lead này." });
      return;
    }

    if (tlAction === "login" && reqMethod === "POST") {
      let body;
      try {
        body = await readJsonBody(req, 4096);
      } catch (_e) {
        sendJson(res, 400, { error: "Dữ liệu đăng nhập không hợp lệ." });
        return;
      }
      const pwd = typeof body.password === "string" ? body.password.trim() : "";
      if (!verifyTlPassword(pwd, tl.passwordHash)) {
        sendJson(res, 401, { error: "Mật khẩu Team Lead không đúng." });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        team_lead: {
          id: tl.id,
          code: tl.code,
          name: tl.name,
          can_create_ctv: tl.canCreateCtv === true,
          max_ctv: Number(tl.maxCtv) > 0 ? Number(tl.maxCtv) : 15
        }
      });
      return;
    }

    // Các hành động data / ctvs / shorten đều bắt buộc xác thực mật khẩu riêng của TL qua header X-TL-Password
    const providedTlPwd = String(req.headers["x-tl-password"] || "").trim();
    if (!verifyTlPassword(providedTlPwd, tl.passwordHash)) {
      sendJson(res, 401, { error: "Phiên đăng nhập Team Lead không hợp lệ hoặc mật khẩu sai." });
      return;
    }

    const reqOrigin = resolveRequestOrigin(req);

    if (tlAction === "data" && reqMethod === "GET") {
      try {
        const payload = await buildTeamLeadViewPayload(tl, reqOrigin);
        sendJson(res, 200, payload);
      } catch (err) {
        sendJson(res, 500, { error: err && err.message ? err.message : "Không tải được dữ liệu Team Lead." });
      }
      return;
    }

    if (tlAction === "ctvs" && reqMethod === "POST") {
      if (tl.canCreateCtv !== true) {
        sendJson(res, 403, { error: "Admin hiện đang tắt quyền tự tạo CTV cho Team Lead này." });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req, 8192);
      } catch (_e) {
        sendJson(res, 400, { error: "Dữ liệu tạo CTV không hợp lệ." });
        return;
      }

      if (bridgeState.mode !== "demo") {
        await hydrateTeamLeadAndCtvStateFromSupabase();
      }
      const latestTl = (Array.isArray(bridgeState.teamLeads) ? bridgeState.teamLeads : []).find((t) => t && t.id === tl.id) || tl;
      if (latestTl.active === false || latestTl.canCreateCtv !== true) {
        sendJson(res, 403, { error: "Admin hiện đang tắt quyền tự tạo CTV cho Team Lead này." });
        return;
      }

      const rawName = typeof body.name === "string" ? body.name.trim().toUpperCase() : "";
      if (!/^AA\d{3}$/.test(rawName)) {
        sendJson(res, 400, { error: "Mã CTV bắt buộc đúng 5 ký tự theo dạng AAxxx (ví dụ: AA038)." });
        return;
      }

      const allCtvs = Array.isArray(bridgeState.ctvList) ? bridgeState.ctvList : [];
      const maxCtv = Number(latestTl.maxCtv) > 0 ? Number(latestTl.maxCtv) : 15;
      const activeTeamCount = allCtvs.filter(
        (c) => c && c.active !== false && String(c.teamLeadId || "") === String(latestTl.id)
      ).length;
      if (activeTeamCount >= maxCtv) {
        sendJson(res, 403, { error: `Team của bạn đã đạt giới hạn tối đa ${maxCtv} CTV đang hoạt động.` });
        return;
      }

      const targetNameKey = normalizeCtvNameKey(rawName);
      const duplicate = allCtvs.find((c) => c && normalizeCtvNameKey(c.name) === targetNameKey);
      if (duplicate) {
        sendJson(res, 409, { error: `Mã CTV "${rawName}" đã tồn tại trên hệ thống. Vui lòng chọn mã khác.` });
        return;
      }

      const usedTokens = new Set();
      for (const c of allCtvs) {
        if (!c) continue;
        if (c.ref) usedTokens.add(String(c.ref).toLowerCase());
        if (c.view) usedTokens.add(String(c.view).toLowerCase());
        for (const a of getCtvAllRefs(c)) usedTokens.add(a);
      }

      const newRef = generateServerCtvRef(usedTokens);
      const newView = generateServerViewCode(usedTokens);
      const newCtv = {
        id: "ctv_" + crypto.randomBytes(6).toString("hex"),
        name: rawName,
        ref: newRef,
        view: newView,
        active: true,
        teamLeadId: latestTl.id
      };

      bridgeState.ctvList = [...allCtvs, newCtv];
      saveBridgeStateToDisk();

      if (bridgeState.mode !== "demo" && SUPABASE_URL && SUPABASE_KEY) {
        await Promise.all([
          saveCtvsToSupabase(bridgeState.ctvList, false),
          saveSettingsToSupabase({
            mode: bridgeState.mode,
            policy: bridgeState.policy,
            ctvLinkConfig: bridgeState.ctvLinkConfig,
            ctvShortLinks: bridgeState.ctvShortLinks,
            legacyViews: bridgeState.legacyViews,
            accessKey: bridgeState.accessKey,
            ctvList: bridgeState.ctvList,
            teamLeads: bridgeState.teamLeads
          })
        ]).catch(() => { });
      }

      const cfg = bridgeState.ctvLinkConfig || {};
      const viewBase = (typeof cfg.viewBase === "string" && cfg.viewBase.trim() ? cfg.viewBase.trim().replace(/\/+$/, "") : "") || reqOrigin || "";

      sendJson(res, 201, {
        ok: true,
        ctv: {
          id: newCtv.id,
          name: newCtv.name,
          ref: newCtv.ref,
          active: true,
          has_dashboard: Boolean(newCtv.view && viewBase),
          view_short_url: "",
          project_links: {
            vietcredit: findSalesLinkForCtv(newCtv, reqOrigin, "vietcredit"),
            tnex: findSalesLinkForCtv(newCtv, reqOrigin, "tnex"),
            vpbank: findSalesLinkForCtv(newCtv, reqOrigin, "vpbank")
          }
        },
        active_ctv_count: activeTeamCount + 1,
        max_ctv: maxCtv,
        next_suggested_code: computeNextSuggestedAaCode(bridgeState.ctvList)
      });
      return;
    }

    if (tlAction === "shorten" && reqMethod === "POST") {
      let body;
      try {
        body = await readJsonBody(req, 8192);
      } catch (_e) {
        sendJson(res, 400, { error: "Dữ liệu rút gọn không hợp lệ." });
        return;
      }
      const ctvRef = typeof body.ctv_ref === "string" ? body.ctv_ref.trim().toLowerCase() : "";
      const projectKey = typeof body.project_key === "string" ? body.project_key.trim().toLowerCase() : "vietcredit";
      const teamCtv = (Array.isArray(bridgeState.ctvList) ? bridgeState.ctvList : []).find(
        (c) => c && String(c.ref || "").toLowerCase() === ctvRef && String(c.teamLeadId || "") === String(tl.id)
      );
      if (!teamCtv) {
        sendJson(res, 403, { error: "CTV này không thuộc quyền quản lý của Team Lead." });
        return;
      }
      const cfg = bridgeState.ctvLinkConfig || {};
      const viewBase = (typeof cfg.viewBase === "string" && cfg.viewBase.trim() ? cfg.viewBase.trim().replace(/\/+$/, "") : "") || reqOrigin || "";
      let fullUrl = "";
      if (projectKey === "dashboard") {
        if (!teamCtv.view || !viewBase) {
          sendJson(res, 400, { error: "CTV chưa có link Dashboard hợp lệ." });
          return;
        }
        fullUrl = `${viewBase}/xem/${encodeURIComponent(teamCtv.view)}`;
      } else {
        fullUrl = findSalesLinkForCtv(teamCtv, reqOrigin, projectKey);
      }
      if (!fullUrl) {
        sendJson(res, 400, { error: `Dự án ${projectKey} chưa được Admin cấu hình.` });
        return;
      }
      try {
        const effectiveKey = await resolveEffectiveAccessKey(req);
        const shortened = await createShortTrackingLink({
          fullUrl,
          provider: "auto",
          subField: normalizeCtvFieldServer(bridgeState.policy && bridgeState.policy.ctvField),
          subValue: teamCtv.ref,
          projectKey,
          accessKey: effectiveKey,
          forceRefresh: false
        });
        if (shortened && shortened.short_url) {
          const cacheKey = `${teamCtv.ref}|${projectKey}|${fullUrl}`;
          const nextMap = {
            ...(bridgeState.ctvShortLinks || {}),
            [cacheKey]: {
              shortUrl: shortened.short_url,
              targetUrl: fullUrl,
              provider: shortened.provider || "isgd",
              projectKey,
              createdAt: new Date().toISOString()
            }
          };
          bridgeState.ctvShortLinks = mergeShortLinksImmutable(bridgeState.ctvShortLinks, nextMap);
          saveBridgeStateToDisk();
          if (bridgeState.mode !== "demo" && SUPABASE_URL && SUPABASE_KEY) {
            saveSettingsToSupabase({
              mode: bridgeState.mode,
              policy: bridgeState.policy,
              ctvLinkConfig: bridgeState.ctvLinkConfig,
              ctvShortLinks: bridgeState.ctvShortLinks,
              legacyViews: bridgeState.legacyViews,
              accessKey: bridgeState.accessKey,
              ctvList: bridgeState.ctvList,
              teamLeads: bridgeState.teamLeads
            }).catch(() => { });
          }
        }
        sendJson(res, 200, shortened);
      } catch (err) {
        sendJson(res, err && err.statusCode ? err.statusCode : 502, {
          error: err && err.message ? err.message : "Không thể rút gọn link lúc này."
        });
      }
      return;
    }

    sendJson(res, 405, { error: "Phương thức không được hỗ trợ." });
    return;
  }

  if (reqMethod === "POST" && pathname === "/api/ctv-bridge/delete") {
    if (!requireAdminAuth(req, res)) return;
    let body = {};
    try {
      body = await readJsonBody(req, 16384);
    } catch (_e) { }
    const ctvId = String(body.ctvId || body.id || "").trim();
    const ref = String(body.ref || "").trim();
    if (ctvId || ref) {
      bridgeState.ctvList = bridgeState.ctvList.filter((c) => c && c.id !== ctvId && c.ref !== ref);
      if (ref && bridgeState.clickStats) {
        delete bridgeState.clickStats[ref];
      }
      if (ref && bridgeState.legacyViews) {
        delete bridgeState.legacyViews[String(ref).toLowerCase()];
      }
      saveBridgeStateToDisk();
      if (SUPABASE_URL && SUPABASE_KEY) {
        const delTasks = [];
        if (ctvId) delTasks.push(supabaseFetch(`ctvs?id=eq.${encodeURIComponent(ctvId)}`, { method: "DELETE" }));
        if (ref) {
          delTasks.push(supabaseFetch(`ctvs?ref=eq.${encodeURIComponent(ref)}`, { method: "DELETE" }));
          delTasks.push(supabaseFetch(`ctv_clicks?ref=eq.${encodeURIComponent(ref)}`, { method: "DELETE" }));
        }
        delTasks.push(saveSettingsToSupabase({
          mode: bridgeState.mode,
          policy: bridgeState.policy,
          ctvLinkConfig: bridgeState.ctvLinkConfig,
          ctvShortLinks: bridgeState.ctvShortLinks,
          legacyViews: bridgeState.legacyViews,
          accessKey: bridgeState.accessKey,
          ctvList: bridgeState.ctvList
        }));
        await Promise.all(delTasks).catch(() => { });
      }
    }
    sendJson(res, 200, { ok: true, count: bridgeState.ctvList.length });
    return;
  }

  if (reqMethod === "GET" && pathname.startsWith("/api/view/")) {
    res.setHeader("X-CTV-Bridge", "1");
    if (!checkViewRateLimit(req)) {
      sendJson(res, 429, { error: "Bạn thao tác hơi nhanh, thử lại sau ít phút." });
      return;
    }

    const viewCode = decodeURIComponent(pathname.slice("/api/view/".length)).trim().toLowerCase();
    if (!/^[a-z0-9_]{3,64}$/i.test(viewCode) || RETIRED_VIEW_CODES.has(viewCode)) {
      sendJson(res, 404, { error: "Link không hợp lệ hoặc đã ngừng sử dụng." });
      return;
    }

    const matchCtvByViewOrLegacy = (c) =>
      c &&
      c.active !== false &&
      ((c.view && c.view.toLowerCase() === viewCode) ||
        (c.ref && c.ref.toLowerCase() === viewCode) ||
        isCodeInLegacyViews(c.ref, viewCode, bridgeState.legacyViews));

    let matchedCtv = bridgeState.ctvList.find(matchCtvByViewOrLegacy);

    // Đồng bộ policy, legacyViews, cấu hình badge toggle và danh sách CTV từ Supabase (nếu có và không ở mode demo)
    if (bridgeState.mode !== "demo") {
      const dbSettings = await getSettingsFromSupabase();
      if (dbSettings) {
        if (dbSettings.policy) bridgeState.policy = { ...bridgeState.policy, ...dbSettings.policy };
        if (dbSettings.ctvLinkConfig) bridgeState.ctvLinkConfig = mergeCtvLinkConfigs(bridgeState.ctvLinkConfig, dbSettings.ctvLinkConfig, false);
        if (dbSettings.legacyViews) bridgeState.legacyViews = mergeLegacyViewsMaps(dbSettings.legacyViews, bridgeState.legacyViews);
        if (dbSettings.ctvShortLinks) bridgeState.ctvShortLinks = mergeShortLinksImmutable(dbSettings.ctvShortLinks, bridgeState.ctvShortLinks);
        if (dbSettings.accessKey && !bridgeRuntimeKey) {
          bridgeRuntimeKey = dbSettings.accessKey;
        }
        if (Array.isArray(dbSettings.ctvList)) {
          for (const sc of dbSettings.ctvList) {
            if (!sc) continue;
            const exIdx = bridgeState.ctvList.findIndex((c) => c && c.ref === sc.ref);
            if (exIdx >= 0) {
              bridgeState.ctvList[exIdx] = { ...bridgeState.ctvList[exIdx], ...sc };
            } else {
              bridgeState.ctvList.push(sc);
            }
          }
        }
      }
    }

    // Nếu chưa tìm thấy trong RAM, kiểm tra lại sau khi đã nạp dbSettings (bao gồm legacyViews)
    if (!matchedCtv) {
      matchedCtv = bridgeState.ctvList.find(matchCtvByViewOrLegacy);
    }

    // Nếu khớp trong legacyViews nhưng CTV chưa nằm trong bridgeState.ctvList, tra bảng ctvs theo ref
    if (!matchedCtv && bridgeState.legacyViews && typeof bridgeState.legacyViews === "object") {
      for (const legacyRef of Object.keys(bridgeState.legacyViews)) {
        if (isCodeInLegacyViews(legacyRef, viewCode, bridgeState.legacyViews)) {
          const dbLegacyCtv = await getCtvByRefFromSupabase(legacyRef);
          if (dbLegacyCtv && dbLegacyCtv.active) {
            matchedCtv = dbLegacyCtv;
            bridgeState.ctvList.push(dbLegacyCtv);
            break;
          }
        }
      }
    }

    // Nếu vẫn chưa thấy theo view, đọc tiếp từ bảng ctvs
    if (!matchedCtv) {
      const dbCtv = await getCtvByViewCodeFromSupabase(viewCode);
      if (dbCtv && dbCtv.active) {
        matchedCtv = dbCtv;
        const existIdx = bridgeState.ctvList.findIndex((c) => c && c.ref === dbCtv.ref);
        if (existIdx >= 0) {
          bridgeState.ctvList[existIdx] = dbCtv;
        } else {
          bridgeState.ctvList.push(dbCtv);
        }
      }
    }

    // Nếu vẫn chưa thấy theo viewCode, thử tìm theo ref từ bảng ctvs
    if (!matchedCtv) {
      const dbCtvByRef = await getCtvByRefFromSupabase(viewCode);
      if (dbCtvByRef && dbCtvByRef.active) {
        matchedCtv = dbCtvByRef;
        const existIdx = bridgeState.ctvList.findIndex((c) => c && c.ref === dbCtvByRef.ref);
        if (existIdx >= 0) {
          bridgeState.ctvList[existIdx] = dbCtvByRef;
        } else {
          bridgeState.ctvList.push(dbCtvByRef);
        }
      }
    }

    if (!matchedCtv) {
      sendJson(res, 404, { error: "Không tìm thấy hồ sơ CTV tương ứng." });
      return;
    }

    try {
      const payload = await buildCtvViewPayload(matchedCtv, resolveRequestOrigin(req));
      sendJson(res, 200, payload);
    } catch (_err) {
      sendJson(res, 502, { error: "Không tải được dữ liệu hồ sơ lúc này." });
    }
    return;
  }

  if (reqMethod === "GET" && pathname === "/api/health") {
    sendJson(res, 200, {
      ok: true,
      hasServerKey: Boolean(ENV_ACCESSTRADE_KEY)
    });
    return;
  }

  if (reqMethod === "GET" && pathname === "/api/conversions") {
    if (!requireAdminAuth(req, res)) return;
    try {
      const [convResult, syncState] = await Promise.all([
        getConversionsFromSupabase({ limit: 1000 }),
        SUPABASE_SERVICE_ROLE_KEY ? getSyncStateRow().catch(() => null) : Promise.resolve(null)
      ]);
      if (!convResult) {
        sendJson(res, 200, { ok: true, available: false, totalInSupabase: 0, rows: [], syncState });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        available: true,
        totalInSupabase: convResult.totalInSupabase,
        rows: convResult.rows,
        syncState
      });
    } catch (err) {
      sendJson(res, 502, { error: err && err.message ? err.message : "Không đọc được dữ liệu Supabase conversions." });
    }
    return;
  }

  if (reqMethod === "POST" && pathname === "/api/conversions/sync") {
    const auth = verifySyncSecretAuth(req, SYNC_SECRET, ["x-sync-secret", "authorization"]);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error });
      return;
    }
    let body = {};
    try {
      body = await readJsonBody(req, 16384);
    } catch (_e) { }
    const mode = body && body.mode === "backfill" ? "backfill" : "incremental";
    const weekIndex = body && body.weekIndex != null ? body.weekIndex : 0;
    const limit = body && body.limit != null ? body.limit : 200;
    const days = body && body.days != null ? body.days : 7;
    try {
      const result = await runConversionsSync({ mode, source: "manual", weekIndex, limit, days });
      sendJson(res, 200, result);
    } catch (err) {
      const status = err && err.statusCode ? err.statusCode : 502;
      sendJson(res, status, {
        ok: false,
        stop: true,
        error: err && err.message ? err.message : "Đồng bộ thất bại."
      });
    }
    return;
  }

  if ((reqMethod === "GET" || reqMethod === "POST") && pathname === "/api/conversions/cron") {
    const auth = verifySyncSecretAuth(req, CRON_SECRET, ["authorization", "x-cron-secret"]);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error });
      return;
    }
    const modeParam = parsedUrl.searchParams.get("mode") || "incremental";
    const weekParam = parsedUrl.searchParams.get("weekIndex") || "0";
    const limitParam = parsedUrl.searchParams.get("limit") || "200";
    const daysParam = parsedUrl.searchParams.get("days") || "7";
    try {
      const result = await runConversionsSync({
        mode: modeParam === "backfill" ? "backfill" : "incremental",
        source: "cron",
        weekIndex: Number(weekParam) || 0,
        limit: Number(limitParam) || 200,
        days: Number(daysParam) || 7
      });
      sendJson(res, 200, result);
    } catch (err) {
      const status = err && err.statusCode ? err.statusCode : 502;
      sendJson(res, status, {
        ok: false,
        stop: true,
        error: err && err.message ? err.message : "Đồng bộ tự động thất bại."
      });
    }
    return;
  }

  if (reqMethod === "GET" && pathname === "/api/orders") {
    if (!requireAdminAuth(req, res)) return;
    const since = parsedUrl.searchParams.get("since") || "";
    const until = parsedUrl.searchParams.get("until") || "";

    if (!isValidDateYmd(since) || !isValidDateYmd(until) || since > until) {
      sendJson(res, 400, {
        error: "Tham số ngày since và until phải đúng định dạng YYYY-MM-DD và since <= until."
      });
      return;
    }

    const effectiveKey = await resolveEffectiveAccessKey(req);
    if (!effectiveKey) {
      sendJson(res, 400, {
        error: "Chưa có Access Key. Vui lòng dán Access Key của bạn trong mục Cài đặt."
      });
      return;
    }

    try {
      const data = await getCachedOrdersList(since, until, effectiveKey);
      const sanitizedData = Array.isArray(data) ? data.map(sanitizeTransactionItemForClient) : [];
      sendJson(res, 200, { data: sanitizedData });
    } catch (err) {
      const safeMessage =
        err && typeof err.message === "string"
          ? err.message
          : "Lỗi khi lấy danh sách đơn hàng từ AccessTrade.";
      console.error("[API /api/orders] Lỗi:", safeMessage);
      sendJson(res, 502, { error: safeMessage });
    }
    return;
  }

  if (reqMethod === "GET" && pathname === "/api/transactions") {
    if (!requireAdminAuth(req, res)) return;
    const since = parsedUrl.searchParams.get("since") || "";
    const until = parsedUrl.searchParams.get("until") || "";

    if (!isValidDateYmd(since) || !isValidDateYmd(until) || since > until) {
      sendJson(res, 400, {
        error: "Tham số ngày since và until phải đúng định dạng YYYY-MM-DD và since <= until."
      });
      return;
    }

    const effectiveKey = await resolveEffectiveAccessKey(req);

    if (!effectiveKey) {
      sendJson(res, 400, {
        error: "Chưa có Access Key. Vui lòng dán Access Key của bạn trong mục Cài đặt."
      });
      return;
    }

    try {
      const data = await getCachedTransactions(since, until, effectiveKey);
      const sanitizedData = Array.isArray(data) ? data.map(sanitizeTransactionItemForClient) : [];
      if (sanitizedData.length > 0 && bridgeState.mode !== "demo") {
        const normalized = sanitizedData.map(normalizeServerRawTransaction);
        saveLeadsSnapshotToSupabase(normalized).catch(() => { });
        upsertRecentTransactionsToConversionsBg(data).catch(() => { });
      }
      sendJson(res, 200, { data: sanitizedData });
    } catch (err) {
      const status = err && err.statusCode === 502 ? 502 : 502;
      const safeMessage =
        err && typeof err.message === "string"
          ? err.message
          : "Lỗi khi lấy dữ liệu từ AccessTrade.";
      console.error("[API /api/transactions] Lỗi:", safeMessage);
      sendJson(res, status, { error: safeMessage });
    }
    return;
  }

  if (reqMethod === "POST" && pathname === "/api/create-link") {
    if (!requireAdminAuth(req, res)) return;
    let body;
    try {
      body = await readJsonBody(req, 16384);
    } catch (readErr) {
      sendJson(res, readErr && readErr.statusCode ? readErr.statusCode : 400, {
        error: readErr && readErr.message ? readErr.message : "Dữ liệu không hợp lệ."
      });
      return;
    }

    const campaignId = typeof body.campaign_id === "string" ? body.campaign_id.trim() : "";
    const targetUrl = typeof body.target_url === "string" ? body.target_url.trim() : "";

    if (!/^\d{4,30}$/.test(campaignId)) {
      sendJson(res, 400, {
        error: "Mã chiến dịch (campaign_id) phải là dãy số hợp lệ từ AccessTrade."
      });
      return;
    }

    if (targetUrl) {
      try {
        const parsedTarget = new URL(targetUrl);
        if (parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") {
          throw new Error("invalid protocol");
        }
      } catch (_urlErr) {
        sendJson(res, 400, {
          error: "Link đích (target_url) phải bắt đầu bằng http:// hoặc https://."
        });
        return;
      }
    }

    const effectiveKey = await resolveEffectiveAccessKey(req);

    if (!effectiveKey) {
      sendJson(res, 400, {
        error: "Chưa có Access Key. Vui lòng dán Access Key của bạn trong mục Cài đặt."
      });
      return;
    }

    try {
      const result = await createAccessTradeTrackingLink({
        campaignId,
        targetUrl,
        accessKey: effectiveKey
      });
      sendJson(res, 200, result);
    } catch (err) {
      const status = err && err.statusCode ? err.statusCode : 502;
      const safeMessage =
        err && typeof err.message === "string"
          ? err.message
          : "Lỗi khi gọi API tạo link AccessTrade.";
      console.error("[API /api/create-link] Lỗi:", safeMessage);
      sendJson(res, status, { error: safeMessage });
    }
    return;
  }

  if (reqMethod === "POST" && pathname === "/api/resolve-short-link") {
    if (!requireAdminAuth(req, res)) return;
    let body;
    try {
      body = await readJsonBody(req, 8192);
    } catch (readErr) {
      sendJson(res, readErr && readErr.statusCode ? readErr.statusCode : 400, {
        error: readErr && readErr.message ? readErr.message : "Dữ liệu không hợp lệ."
      });
      return;
    }

    const shortUrl = typeof body.url === "string" ? body.url.trim() : "";
    if (!shortUrl) {
      sendJson(res, 400, { error: "Vui lòng gửi kèm link rút gọn cần giải mã." });
      return;
    }

    try {
      const resolved = await resolveAccessTradeShortLink(shortUrl, resolveRequestOrigin(req));
      sendJson(res, 200, resolved);
    } catch (err) {
      const status = err && err.statusCode ? err.statusCode : 502;
      const safeMessage =
        err && typeof err.message === "string"
          ? err.message
          : "Không thể giải mã link rút gọn.";
      console.error("[API /api/resolve-short-link] Lỗi:", safeMessage);
      sendJson(res, status, { error: safeMessage });
    }
    return;
  }

  if (reqMethod === "POST" && pathname === "/api/shorten-link") {
    if (!requireAdminAuth(req, res)) return;
    let body;
    try {
      body = await readJsonBody(req, 16384);
    } catch (readErr) {
      sendJson(res, readErr && readErr.statusCode ? readErr.statusCode : 400, {
        error: readErr && readErr.message ? readErr.message : "Dữ liệu không hợp lệ."
      });
      return;
    }

    const fullUrl = typeof body.full_url === "string" ? body.full_url.trim() : "";
    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "auto";
    const campaignId = typeof body.campaign_id === "string" ? body.campaign_id.trim() : "";
    const targetUrl = typeof body.target_url === "string" ? body.target_url.trim() : "";
    const rawSubField = typeof body.sub_field === "string" ? body.sub_field.trim().toLowerCase() : "sub2";
    const subField =
      rawSubField === "sub1" || rawSubField === "sub2" || rawSubField === "sub3" || rawSubField === "sub4"
        ? rawSubField
        : "sub2";
    const subValue = typeof body.sub_value === "string" ? body.sub_value.trim() : "";
    const projectKey = typeof body.project_key === "string" ? body.project_key.trim().toLowerCase() : "";
    const forceRefresh = body.force_refresh === true;

    if (!fullUrl) {
      sendJson(res, 400, { error: "Thiếu link bán hàng đầy đủ (full_url) để rút gọn." });
      return;
    }

    const effectiveKey = await resolveEffectiveAccessKey(req);

    try {
      const shortened = await createShortTrackingLink({
        fullUrl,
        provider,
        campaignId,
        targetUrl,
        subField,
        subValue,
        projectKey,
        accessKey: effectiveKey,
        forceRefresh
      });
      sendJson(res, 200, shortened);
    } catch (err) {
      const status = err && err.statusCode ? err.statusCode : 502;
      const safeMessage =
        err && typeof err.message === "string"
          ? err.message
          : "Không thể tạo link rút gọn cho CTV.";
      console.error("[API /api/shorten-link] Lỗi:", safeMessage);
      sendJson(res, status, { error: safeMessage });
    }
    return;
  }

  sendJson(res, 404, { error: "Không tìm thấy đường dẫn yêu cầu." });
});

if (!process.env.VERCEL && require.main === module) {
  server.listen(PORT, "0.0.0.0", () => {
    console.log("Dasboard Fin đang chạy tại http://localhost:" + PORT);
  });
}

server.maskOrderId = maskOrderId;
module.exports = server;
