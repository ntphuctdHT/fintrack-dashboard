import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { spawn } from "node:child_process";

const INDEX_HTML = fs.readFileSync(path.join(process.cwd(), "index.html"), "utf8");
const CTV_VIEW_HTML = fs.readFileSync(path.join(process.cwd(), "ctv-view.html"), "utf8");

test("Order detail sync merges /v1/order-list + composite transaction_id into Supabase, Admin UI, and CTV view", async () => {
  // 1. UI structure checks
  assert.match(INDEX_HTML, /id="order-detail-dialog"/);
  assert.match(INDEX_HTML, /data-open-order-detail/);
  assert.match(INDEX_HTML, /id="chk-ctv-assign-mode"/);
  assert.match(INDEX_HTML, /data-quick-lead-ctv/);
  assert.match(INDEX_HTML, /id="btn-detail-modal-save-ctv"/);
  assert.doesNotMatch(INDEX_HTML, /Chỉnh rủi ro/);
  assert.doesNotMatch(INDEX_HTML, /Phần của tôi/);
  assert.doesNotMatch(INDEX_HTML, /Tổng phần của tôi/);
  assert.match(INDEX_HTML, /<span class="stat-label">Chênh lệch<\/span>/);
  assert.match(INDEX_HTML, /Tổng chênh lệch/);
  assert.match(INDEX_HTML, /id="orders-stat-supabase-box"[^>]*\bhidden\b/);
  assert.doesNotMatch(INDEX_HTML, /<span>CTV:[\s\S]{0,120}<span>Tôi:/);
  assert.doesNotMatch(INDEX_HTML, /· CTV:[\s\S]{0,80}· Tôi:/);
  assert.doesNotMatch(INDEX_HTML, /split\.ctvRate\.toFixed\(2\)[\s\S]{0,60}Gốc/);
  assert.doesNotMatch(INDEX_HTML, /\(chỉ chủ thấy\)/);
  assert.doesNotMatch(INDEX_HTML, /Cấu hình hoa hồng/);
  assert.doesNotMatch(INDEX_HTML, /Bảng tỉ lệ AccessTrade/);
  assert.match(INDEX_HTML, /Chính sách AFF Pub/);
  assert.match(INDEX_HTML, /Chính sách Aff gốc/);
  assert.match(INDEX_HTML, /Chính sách AFF cho Pub và CTV/);
  assert.match(INDEX_HTML, /id="input-at-tnex"/);
  assert.match(INDEX_HTML, /id="input-ctv-tnex"/);
  assert.match(INDEX_HTML, /id="input-at-other"/);
  assert.match(INDEX_HTML, /id="input-ctv-other"/);
  assert.match(INDEX_HTML, /<th>Sales time<\/th>[\s\S]*?<th>Order ID<\/th>[\s\S]*?<th>Order Value<\/th>[\s\S]*?<th>Advertiser<\/th>[\s\S]*?<th>Category ID<\/th>[\s\S]*?<th>Commission<\/th>/);
  assert.match(INDEX_HTML, /id="toggle-ctv-assign-label"/);
  assert.match(INDEX_HTML, /function maskPhoneClient/);
  assert.match(INDEX_HTML, /Thiết lập chung &amp; Nhận diện CTV/);
  assert.doesNotMatch(INDEX_HTML, /Cấu hình chia hoa hồng CTV/);
  assert.match(INDEX_HTML, /Điều chỉnh &amp; Thưởng KPI/);
  assert.doesNotMatch(INDEX_HTML, /Thêm số liệu vào dashboard/);
  assert.match(INDEX_HTML, /class="project-cards-grid"/);
  assert.match(INDEX_HTML, /id="project-panel-tnex" class="project-card project-config-subpanel">/);
  assert.match(INDEX_HTML, /repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(INDEX_HTML, /function ensureMissingShortLinksForCtv/);
  const agentsRule = fs.readFileSync(path.join(process.cwd(), "AGENTS.md"), "utf8");
  const protectSkill = fs.readFileSync(path.join(process.cwd(), ".agents", "skills", "protect-sales-links", "SKILL.md"), "utf8");
  assert.match(agentsRule, /ctvShortLinks/);
  assert.match(agentsRule, /protect-sales-links/);
  assert.match(protectSkill, /name:\s*protect-sales-links/);
  assert.match(protectSkill, /appendParallelUtmToRedirectUrl/);
  assert.match(INDEX_HTML, /Estimation approved date/);
  assert.match(INDEX_HTML, /Rejection reason/);
  assert.match(CTV_VIEW_HTML, /<th>Time<\/th>[\s\S]*?<th>Đơn hàng<\/th>[\s\S]*?<th>Giá trị<\/th>[\s\S]*?<th>Phân loại \(risk\)<\/th>[\s\S]*?<th>Hoa hồng<\/th>/);
  assert.match(INDEX_HTML, /<th>Time<\/th><th>Đơn hàng<\/th><th[^>]*>Giá trị<\/th><th>Phân loại \(risk\)<\/th><th[^>]*>Hoa hồng<\/th>/);
  assert.match(CTV_VIEW_HTML, /order\.statusDetail/);
  assert.doesNotMatch(CTV_VIEW_HTML, /<div class="order-details-drawer/);
  assert.doesNotMatch(CTV_VIEW_HTML, /Lý do từ chối:/);
  assert.doesNotMatch(CTV_VIEW_HTML, /Thời gian nhấp:/);
  assert.doesNotMatch(CTV_VIEW_HTML, /Dự kiến đối soát:/);

  const conversionsDb = new Map();
  const syncStateDb = {};
  const appSettingsDb = new Map();
  const ctvsDb = [
    { id: "c1", name: "Minh", ref: "aa001", view_code: "aa001viewcode998877", active: true }
  ];
  let lastTxQuery = null;

  const mockUpstream = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    if (req.method === "GET" && pathname === "/v1/transactions") {
      lastTxQuery = Object.fromEntries(reqUrl.searchParams.entries());
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          data: [
            {
              conversion_id: 496157095,
              transaction_id: "tnex_vay_496157095_nguyenthikimphuong039*******_khoan vay bi tu choi (rejected)",
              order_id: "nguyenthikimphuong039*******",
              transaction_time: "2026-11-27 16:04:00",
              transaction_value: 0,
              merchant: "tnex_vay",
              commission: 0,
              status: 2,
              is_confirmed: 0,
              _extra: { sub2: "aa001", utm_campaign: "aa001", device_brand: "PC" }
            },
            {
              conversion_id: 495124535,
              transaction_id: "tnex_vay_495124535_nguyenvananh094*******_da dien form",
              transaction_time: "2026-11-26 00:00:00",
              transaction_value: 0,
              merchant: "tnex_vay",
              commission: 0,
              status: 1,
              is_confirmed: 0,
              _extra: { sub2: "aa001" }
            },
            {
              conversion_id: 495080793,
              transaction_id: "vcredit2026_495080793_130113733F3_MQp6Ds23mzaLSnTslDIludEMUIlotl6GDP7xpEW1795673102@vcredit2026@loan",
              order_id: "130113733F3",
              transaction_time: "2026-11-26 13:32:26",
              transaction_value: 15000000,
              merchant: "vcredit2026",
              commission: 289500,
              status: 1,
              is_confirmed: 0,
              _extra: { sub2: "aa001" }
            }
          ]
        })
      );
      return;
    }

    if (req.method === "GET" && pathname === "/v1/order-list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          data: [
            {
              order_id: "nguyenthikimphuong039*******",
              merchant: "tnex_vay",
              category_id: "None",
              click_time: "2026-11-27 16:07:57",
              confirmed_time: "18/12/2026",
              device_type: "pc",
              browser: "Other",
              reason_rejected: "Hồ sơ chưa đủ điều kiện",
              products: [
                {
                  product_id: "khoan vay bi tu choi (rejected)",
                  product_name: "TNEX Vay",
                  qty: 1
                }
              ]
            },
            {
              order_id: "130113733F3",
              merchant: "vcredit2026",
              category_id: "Medium",
              click_time: "2026-11-26 13:20:00",
              confirmed_time: "18/12/2026",
              device_type: "mobile",
              browser: "Chrome"
            }
          ]
        })
      );
      return;
    }

    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      if (pathname === "/rest/v1/sync_state") {
        if (req.method === "GET") {
          const keyFilter = reqUrl.searchParams.get("key") || "eq.conversions_sync";
          const k = keyFilter.replace(/^eq\./, "");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(syncStateDb[k] ? [{ key: k, value: syncStateDb[k] }] : []));
          return;
        }
        if (req.method === "POST") {
          const body = JSON.parse(rawBody);
          syncStateDb[body.key] = body.value;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([body]));
          return;
        }
      }

      if (pathname === "/rest/v1/conversions") {
        if (req.method === "POST") {
          const rows = JSON.parse(rawBody);
          for (const r of rows) conversionsDb.set(String(r.conversion_id), r);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(rows));
          return;
        }
        if (req.method === "GET") {
          const list = Array.from(conversionsDb.values());
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Range": `0-${Math.max(0, list.length - 1)}/${list.length}`
          });
          res.end(JSON.stringify(list));
          return;
        }
      }

      if (pathname === "/rest/v1/ctvs") {
        if (req.method === "POST") {
          const payload = JSON.parse(rawBody);
          const rows = Array.isArray(payload) ? payload : [payload];
          for (const r of rows) {
            if (!r || !r.ref) continue;
            const idx = ctvsDb.findIndex((c) => c.ref === r.ref);
            if (idx >= 0) ctvsDb[idx] = { ...ctvsDb[idx], ...r };
            else ctvsDb.push(r);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(rows));
          return;
        }
        const viewFilter = reqUrl.searchParams.get("view_code") || "";
        const refFilter = reqUrl.searchParams.get("ref") || "";
        let list = ctvsDb;
        if (viewFilter.startsWith("eq.")) {
          list = list.filter((c) => c.view_code === viewFilter.slice(3));
        }
        if (refFilter.startsWith("eq.")) {
          list = list.filter((c) => c.ref === refFilter.slice(3));
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(list));
        return;
      }

      if (pathname === "/rest/v1/app_settings") {
        if (req.method === "POST") {
          const payload = JSON.parse(rawBody);
          const rows = Array.isArray(payload) ? payload : [payload];
          for (const r of rows) {
            if (r && r.key) appSettingsDb.set(r.key, r.value);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(rows));
          return;
        }
        if (req.method === "GET") {
          const keyFilter = reqUrl.searchParams.get("key") || "eq.ctv_config";
          const k = keyFilter.replace(/^eq\./, "");
          const val = appSettingsDb.get(k);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(val ? [{ key: k, value: val }] : []));
          return;
        }
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([]));
    });
  });

  await new Promise((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
  const mockPort = mockUpstream.address().port;

  const child = spawn(process.execPath, ["server.js"], {
    env: {
      ...process.env,
      PORT: "0",
      AT_BASE: `http://127.0.0.1:${mockPort}`,
      SUPABASE_URL: `http://127.0.0.1:${mockPort}`,
      SUPABASE_KEY: "mock-anon-key",
      SUPABASE_SERVICE_ROLE_KEY: "mock-service-role-key",
      ACCESSTRADE_KEY: "secret-at-token-order-detail",
      SYNC_SECRET: "manual-sync-secret-od",
      CRON_SECRET: "cron-auto-secret-od",
      SYNC_PACE_MS: "10",
      SYNC_TEST_FAST: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let serverPort = null;
  const started = new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => {
      const m = d.toString().match(/http:\/\/localhost:(\d+)/i);
      if (m && !serverPort) {
        serverPort = Number(m[1]);
        resolve();
      }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("server.js timed out")), 10000);
  });

  try {
    await started;

    // Trigger sync
    const syncRes = await fetch(`http://127.0.0.1:${serverPort}/api/conversions/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Sync-Secret": "manual-sync-secret-od" },
      body: JSON.stringify({ mode: "incremental", limit: 200 })
    });
    assert.equal(syncRes.status, 200);
    const syncJson = await syncRes.json();
    assert.equal(syncJson.upsertedCount, 3);

    // Check stored conversion rows in Supabase
    const tnexReject = conversionsDb.get("496157095");
    assert.equal(tnexReject.order_id, "ng*****uong039*******");
    assert.equal(tnexReject.tracking.category_id, "None");
    assert.equal(tnexReject.tracking.product_id, "khoan vay bi tu choi (rejected)");
    assert.equal(tnexReject.tracking.status_detail, "❌ Hồ sơ bị từ chối");
    assert.equal(tnexReject.tracking.click_time, "2026-11-27T16:07:57+07:00");
    assert.equal(tnexReject.tracking.est_approved_date, "18/12/2026");
    assert.equal(tnexReject.tracking.rejection_reason, "Hồ sơ chưa đủ điều kiện");
    assert.equal(tnexReject.tracking.device_type, "pc");
    assert.equal(tnexReject.tracking.browser, "Other");
    assert.equal("extra" in tnexReject.tracking, false);

    const tnexForm = conversionsDb.get("495124535");
    assert.equal(tnexForm.order_id, "ng*****vanh094*******".replace("vanh", "nanh")); // nguyenvananh094 -> ng*****nanh094*******
    assert.equal(tnexForm.tracking.product_id, "da dien form");
    assert.equal(tnexForm.tracking.status_detail, "📝 Đã điền form");

    const vcMed = conversionsDb.get("495080793");
    assert.equal(vcMed.tracking.category_id, "Medium");
    assert.equal(vcMed.tracking.api_risk_level, "medium");

    // Check /api/orders endpoint
    const ordRes = await fetch(`http://127.0.0.1:${serverPort}/api/orders?since=2026-11-20&until=2026-11-28`);
    assert.equal(ordRes.status, 200);
    const ordJson = await ordRes.json();
    assert.equal(ordJson.data.length, 2);
    assert.equal(ordJson.data[0].order_id, "ng*****uong039*******");
    assert.equal(ordJson.data[0].status_detail, "❌ Hồ sơ bị từ chối");

    // Check CTV /api/view/:code payload preserves privacy & computes Medium commission (289500 * 1.28 / 1.93 = 192000)
    await fetch(`http://127.0.0.1:${serverPort}/api/ctv-bridge/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "real",
        ctvList: [{ id: "c1", name: "Minh", ref: "aa001", view: "aa001viewcode998877", active: true }]
      })
    });

    const viewRes = await fetch(`http://127.0.0.1:${serverPort}/api/view/aa001viewcode998877`);
    assert.equal(viewRes.status, 200);
    const viewJson = await viewRes.json();
    assert.equal(viewJson.totals.total, 3);
    assert.equal(viewJson.totals.commission, 192000, "Medium category_id must apply 1.28/1.93 split automatically");

    const vcViewOrder = viewJson.orders.find((o) => o.campaign === "vcredit2026");
    assert.equal(vcViewOrder.category_id, "Medium");
    assert.equal(vcViewOrder.customer_risk_rating, "Medium");
    assert.equal(vcViewOrder.commission, 192000, "Per-order commission on CTV payload must reflect CTV divided share (192000), not owner share (289500)");
    assert.notEqual(vcViewOrder.commission, 289500);
    assert.equal(vcViewOrder.device_type, undefined, "Device info must stay hidden from CTV");
    assert.equal(vcViewOrder.click_time, undefined, "Order detail click_time must NOT be exposed on CTV view");
    assert.equal(vcViewOrder.est_approved_date, undefined, "Order detail est_approved_date must NOT be exposed on CTV view");

    const tnexRejectView = viewJson.orders.find((o) => o.id === "ng*****uong039*******");
    assert.equal(tnexRejectView.status_detail, "❌ Hồ sơ bị từ chối");
    assert.equal(tnexRejectView.customer_risk_rating, "");
    assert.equal(tnexRejectView.commission, 0);
    assert.equal(tnexRejectView.rejection_reason, undefined, "Order detail rejection_reason must NOT be exposed on CTV view");
    assert.equal(tnexRejectView.click_time, undefined);
    assert.equal(tnexRejectView.est_approved_date, undefined);

    // Also verify Admin bridge sync leads (including orderId, orderValue, categoryId, statusDetail) merge seamlessly with conversions DB on CTV view
    await fetch(`http://127.0.0.1:${serverPort}/api/ctv-bridge/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "real",
        ctvList: [{ id: "c1", name: "Minh", ref: "aa001", view: "aa001viewcode998877", active: true }],
        leads: [
          {
            conversionId: "8888881",
            orderId: "130999888F1",
            orderValue: 30000000,
            campaignName: "vcredit2026",
            timeRaw: "2026-11-28T10:00:00+07:00",
            commission: 735000,
            statusKey: "approved",
            ctvRef: "aa001",
            subs: { sub2: "aa001" },
            categoryId: "Low",
            apiRiskLevel: "low"
          }
        ]
      })
    });
    const mergedViewRes = await fetch(`http://127.0.0.1:${serverPort}/api/view/aa001viewcode998877`);
    assert.equal(mergedViewRes.status, 200);
    const mergedViewJson = await mergedViewRes.json();
    assert.equal(mergedViewJson.totals.total, 4, "CTV view must merge Admin snapshot leads + Supabase conversions without dropping either");
    const extraBridgeOrder = mergedViewJson.orders.find((o) => o.id === "13*****88F1" || o.order_value === 30000000);
    assert.ok(extraBridgeOrder, "Bridge-synced order must appear on CTV view with accurate order_value and Customer Risk Rating");

    // Verify /api/transactions expands bare YYYY-MM-DD until into full end-of-day T23:59:59Z
    const txRangeRes = await fetch(`http://127.0.0.1:${serverPort}/api/transactions?since=2026-11-04&until=2026-12-03`);
    assert.equal(txRangeRes.status, 200);
    assert.equal(lastTxQuery.since, "2026-11-04T00:00:00Z");
    assert.equal(lastTxQuery.until, "2026-12-03T23:59:59Z");
    assert.equal(extraBridgeOrder.customer_risk_rating, "Low");

    // Verify Admin manual CTV assignment (policy.leadCtvMap) syncs unassigned AccessTrade leads to CTV view (AA002)
    await fetch(`http://127.0.0.1:${serverPort}/api/ctv-bridge/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "real",
        ctvList: [
          { id: "c1", name: "Minh", ref: "aa001", view: "aa001viewcode998877", active: true },
          { id: "c2", name: "AA002", ref: "4y4a8bkx", view: "pp5byw2vngpj6edku2cdk7de", active: true }
        ],
        policy: {
          ownerName: "Dasboard Fin",
          ctvField: "sub2",
          defaultRisk: "high",
          atRates: { low: 2.45, medium: 1.93, high: 1.58 },
          ctvRates: { low: 1.8, medium: 1.28, high: 1.0 },
          leadRisks: { "999111222": "low" },
          leadCtvMap: { "999111222": "4y4a8bkx" }
        },
        leads: [
          {
            conversionId: "999111222",
            orderId: "130555666F2",
            orderValue: 15000000,
            campaignName: "vcredit2026",
            timeRaw: "2026-11-29T08:30:00+07:00",
            commission: 367500,
            statusKey: "approved",
            ctvRef: "",
            subs: { sub1: "", sub2: "", sub3: "", sub4: "", utm_campaign: "" },
            categoryId: ""
          },
          {
            conversionId: "999111333",
            orderId: "ng*****hanh090*******",
            orderValue: 0,
            campaignName: "tnex_vay",
            timeRaw: "2026-11-29T09:00:00+07:00",
            commission: 0,
            statusKey: "pending",
            ctvRef: "",
            subs: { sub1: "", sub2: "", sub3: "", sub4: "", utm_source: "4y4a8bkx", utm_campaign: "" },
            categoryId: "None",
            statusDetail: "📝 Đã điền form",
            statusDetailKey: "form_filled"
          }
        ]
      })
    });
    const aa002Res = await fetch(`http://127.0.0.1:${serverPort}/api/view/pp5byw2vngpj6edku2cdk7de`);
    assert.equal(aa002Res.status, 200);
    const aa002Json = await aa002Res.json();
    assert.equal(aa002Json.totals.total, 2, "AA002 must see both manually-assigned and utm_source-matched orders");
    const aa002Vc = aa002Json.orders.find((o) => o.campaign === "vcredit2026");
    assert.equal(aa002Vc.customer_risk_rating, "Low", "Manual leadRisks must map to Customer Risk Rating on CTV view");
    const aa002Tnex = aa002Json.orders.find((o) => o.campaign === "tnex_vay");
    assert.equal(aa002Tnex.status_detail, "📝 Đã điền form");
    assert.equal(aa002Tnex.customer_risk_rating, "");

    // Verify dynamic Chính sách AFF cho Pub và CTV per project updates Hoa hồng dự kiến immediately
    await fetch(`http://127.0.0.1:${serverPort}/api/ctv-bridge/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "real",
        ctvList: [
          { id: "c1", name: "Minh", ref: "aa001", view: "aa001viewcode998877", active: true },
          { id: "c2", name: "AA002", ref: "4y4a8bkx", view: "pp5byw2vngpj6edku2cdk7de", active: true }
        ],
        policy: {
          ownerName: "Dasboard Fin",
          ctvField: "sub2",
          defaultRisk: "high",
          atRates: { low: 2.45, medium: 1.93, high: 1.58 },
          ctvRates: { low: 2.0, medium: 1.28, high: 1.0 },
          projectPolicies: {
            vietcredit: {
              atRates: { low: 2.45, medium: 1.93, high: 1.58 },
              ctvRates: { low: 2.0, medium: 1.28, high: 1.0 }
            },
            tnex: { atRate: 2.5, ctvRate: 1.75 },
            other: { atRate: 2.5, ctvRate: 1.5 }
          },
          leadRisks: { "999111222": "low" },
          leadCtvMap: { "999111222": "4y4a8bkx", "999111333": "4y4a8bkx" }
        },
        leads: [
          {
            conversionId: "999111222",
            orderId: "130555666F2",
            orderValue: 15000000,
            campaignName: "vcredit2026",
            timeRaw: "2026-11-29T08:30:00+07:00",
            commission: 367500,
            statusKey: "approved",
            ctvRef: "",
            subs: { sub1: "", sub2: "", sub3: "", sub4: "", utm_campaign: "" },
            categoryId: ""
          },
          {
            conversionId: "999111333",
            orderId: "ng*****hanh090*******",
            orderValue: 10000000,
            campaignName: "tnex_vay",
            timeRaw: "2026-11-29T09:00:00+07:00",
            commission: 1000000,
            statusKey: "approved",
            ctvRef: "",
            subs: { sub1: "", sub2: "", sub3: "", sub4: "", utm_source: "4y4a8bkx", utm_campaign: "" },
            categoryId: "None",
            statusDetail: "📝 Đã điền form",
            statusDetailKey: "form_filled"
          }
        ]
      })
    });
    const updatedPolicyViewRes = await fetch(`http://127.0.0.1:${serverPort}/api/view/pp5byw2vngpj6edku2cdk7de`);
    assert.equal(updatedPolicyViewRes.status, 200);
    const updatedPolicyViewJson = await updatedPolicyViewRes.json();
    // VietCredit Low: 15,000,000 * 2.00% = 300,000; TNEX: 10,000,000 * 1.75% = 175,000 -> total 475,000
    assert.equal(
      updatedPolicyViewJson.totals.commission,
      300000 + 175000,
      "Hoa hồng dự kiến must calculate directly from order_value * CTV% per project"
    );

    // Verify campaignHistory keeps previous campaign IDs when Admin swaps project link, keeping CTV links & attribution intact
    await fetch(`http://127.0.0.1:${serverPort}/api/ctv-bridge/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "real",
        ctvList: [{ id: "c2", name: "AA002", ref: "4y4a8bkx", view: "pp5byw2vngpj6edku2cdk7de", active: true }],
        ctvLinkConfig: {
          trackClicks: true,
          salesLinkMode: "short_auto",
          projects: {
            tnex: {
              publisher: "4876420781540702864",
              campaign: "7091882757562927591",
              targetUrl: "https://vaytinchap.caiapp.online/",
              baseSalesLink: "https://go.isclix.com/deep_link/v6/4876420781540702864/7091882757562927591?url=https%3A%2F%2Fvaytinchap.caiapp.online%2F"
            }
          }
        }
      })
    });
    await fetch(`http://127.0.0.1:${serverPort}/api/ctv-bridge/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "real",
        ctvList: [{ id: "c2", name: "AA002", ref: "4y4a8bkx", view: "pp5byw2vngpj6edku2cdk7de", active: true }],
        ctvLinkConfig: {
          trackClicks: true,
          salesLinkMode: "short_auto",
          projects: {
            tnex: {
              publisher: "4876420781540702864",
              campaign: "8888999900001111222",
              targetUrl: "https://vaytinchap.caiapp.online/",
              baseSalesLink: "https://go.isclix.com/deep_link/v6/4876420781540702864/8888999900001111222?url=https%3A%2F%2Fvaytinchap.caiapp.online%2F"
            }
          }
        }
      })
    });
    const bootRes = await fetch(`http://127.0.0.1:${serverPort}/api/admin/bootstrap`);
    assert.equal(bootRes.status, 200);
    const bootJson = await bootRes.json();
    const tnexHist = bootJson.settings.ctvLinkConfig.projects.tnex.campaignHistory;
    assert.ok(tnexHist.includes("7091882757562927591"), "Old TNEX campaign ID must remain in campaignHistory");
    assert.ok(tnexHist.includes("8888999900001111222"), "New TNEX campaign ID must be saved in campaignHistory");
    const redirAfterSwap = await fetch(`http://127.0.0.1:${serverPort}/l/4y4a8bkx/tnex`, { redirect: "manual" });
    assert.equal(redirAfterSwap.status, 302);
    assert.match(redirAfterSwap.headers.get("location"), /8888999900001111222[\s\S]*sub2=4y4a8bkx/);

    // Verify historical campaign ID from campaignHistory still maps to TNEX and uses TNEX policy, AND Medium 30M pays exactly 384,000 (not 487,461)
    await fetch(`http://127.0.0.1:${serverPort}/api/ctv-bridge/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "real",
        ctvList: [{ id: "c2", name: "AA002", ref: "4y4a8bkx", view: "pp5byw2vngpj6edku2cdk7de", active: true }],
        policy: {
          ownerName: "Dasboard Fin",
          ctvField: "sub2",
          defaultRisk: "high",
          projectPolicies: {
            vietcredit: { atRates: { low: 2.45, medium: 1.93, high: 1.58 }, ctvRates: { low: 1.8, medium: 1.28, high: 1.0 } },
            tnex: { atRate: 2.5, ctvRate: 1.75 },
            other: { atRate: 2.5, ctvRate: 2.0 }
          },
          leadCtvMap: { "999222444": "4y4a8bkx", "498691985": "4y4a8bkx" }
        },
        leads: [
          {
            conversionId: "999222444",
            orderId: "ng*****anh091*******",
            orderValue: 0,
            campaignName: "campaign_7091882757562927591",
            timeRaw: "2026-12-02T10:00:00+07:00",
            commission: 1000000,
            statusKey: "approved",
            ctvRef: "",
            subs: { sub2: "4y4a8bkx" },
            categoryId: "None"
          },
          {
            conversionId: "498691985",
            orderId: "13*****1OIJ",
            orderValue: 30000000,
            campaignName: "vcredit2026",
            timeRaw: "2026-12-02T15:08:16+07:00",
            commission: 735000,
            statusKey: "approved",
            ctvRef: "",
            subs: { sub2: "" },
            categoryId: "Medium",
            apiRiskLevel: "medium"
          }
        ]
      })
    });
    const histViewRes = await fetch(`http://127.0.0.1:${serverPort}/api/view/pp5byw2vngpj6edku2cdk7de`);
    assert.equal(histViewRes.status, 200);
    const histViewJson = await histViewRes.json();
    const histOrder = histViewJson.orders.find((o) => o.campaign === "campaign_7091882757562927591");
    assert.ok(histOrder);
    assert.equal(histOrder.commission, 700000, "Zero order_value must fallback to commission * (ctvRate / atRate) using TNEX 70% policy via campaignHistory");
    const vcMedium30m = histViewJson.orders.find((o) => o.id === "13*****1OIJ");
    assert.ok(vcMedium30m);
    assert.equal(vcMedium30m.customer_risk_rating, "Medium");
    assert.equal(vcMedium30m.commission, 384000, "30M Medium order must pay exactly 30,000,000 * 1.28% = 384,000 even when AT paid 735,000");
  } finally {
    child.kill();
    mockUpstream.close();
  }
});

test("index.html and ctv-view.html client normalization handles Category ID and TNEX product_id step labels", () => {
  const indexMatch = INDEX_HTML.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(indexMatch);
  const idxCtx = vm.createContext({
    __FINTRACK_TEST_HOOK__: null,
    window: {
      location: { protocol: "https:", origin: "https://example.vn", pathname: "/", search: "", hash: "" },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      addEventListener() {},
      setInterval: () => 0
    },
    document: {
      visibilityState: "visible",
      getElementById: () => null,
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener() {}
    },
    Intl, Date, Number, String, Array, Math, URL, URLSearchParams, JSON, Object,
    encodeURIComponent, decodeURIComponent
  });

  // Expose normalizeLead and computeLeadSplit cleanly
  const hookScript = indexMatch[1].replace(
    "applyBranding();",
    "globalThis.__IDX_API__ = { normalizeLead, computeLeadSplit }; return;"
  );
  vm.runInContext(hookScript, idxCtx);
  const idxApi = idxCtx.__IDX_API__;

  const leadVc = idxApi.normalizeLead({
    conversion_id: "1001",
    order_id: "130113733F3",
    advertiser: "vcredit2026",
    category_id: "Low",
    order_value: 20000000,
    commission: 490000,
    status: 1,
    click_time: "2026-11-26 13:20:00",
    sales_time: "2026-11-26 13:32:26"
  }, 0);
  assert.equal(leadVc.categoryId, "Low");
  assert.equal(leadVc.apiRiskLevel, "low");
  assert.equal(leadVc.clickTimeDisplay.length > 0, true);
  const splitVc = idxApi.computeLeadSplit(leadVc, {
    atRates: { low: 2.45, medium: 1.93, high: 1.58 },
    ctvRates: { low: 1.8, medium: 1.28, high: 1.0 }
  });
  assert.equal(splitVc.ctvCommission, 360000);

  const leadTnex = idxApi.normalizeLead({
    conversion_id: "1002",
    transaction_id: "tnex_vay_495124535_nguyenvananh094*******_da dien form",
    advertiser: "tnex_vay",
    status: 1
  }, 1);
  assert.equal(leadTnex.orderId, "nguyenvananh094*******");
  assert.equal(leadTnex.productId, "da dien form");
  assert.equal(leadTnex.statusDetail, "📝 Đã điền form");

  const leadTnexPhone = idxApi.normalizeLead({
    conversion_id: "1003",
    order_id: "0984174378",
    category_id: "0984174378",
    advertiser: "tnex_vay",
    status: 0
  }, 2);
  assert.equal(leadTnexPhone.orderId, "09****378");
  assert.equal(leadTnexPhone.categoryId, "09****378");

  const leadTempReject = idxApi.normalizeLead({
    conversion_id: "1004",
    order_id: "0912345678",
    advertiser: "tnex_vay",
    product_id: "bi tu choi, cho dang ky lai (temp_reject)",
    status: 0
  }, 3);
  assert.equal(leadTempReject.statusInfo.key, "pending");
  assert.equal(leadTempReject.statusDetailKey, "temp_rejected");
  assert.equal(leadTempReject.statusDetail, "⏳ Tạm từ chối (chờ đăng ký lại)");

  assert.ok(INDEX_HTML.includes('id="chk-ctv-assign-mode"'), "Orders toolbar must expose the CTV assign toggle checkbox");
  assert.ok(!INDEX_HTML.includes('trackingTags.push("utm_campaign: "'), "Main Advertiser cell must not render utm_campaign debug strings");
  assert.ok(!INDEX_HTML.includes('(isEditingCtv ? "Đóng gán" : (matchedCtv ? "Đổi CTV" : "Gán CTV"))'), "Main Advertiser cell must not render Đổi CTV / Gán CTV buttons by default");

  // Also check ctv-view.html normalizeBridgePayload extracts new order detail fields
  const ctvMatch = CTV_VIEW_HTML.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(ctvMatch);
  let ctvApi = null;
  const noopEl = () => ({
    textContent: "", innerHTML: "", hidden: false, href: "", value: "", style: {},
    setAttribute() {}, getAttribute() { return ""; }, addEventListener() {}, appendChild() {}, focus() {}, select() {}, setSelectionRange() {}
  });
  const ctvCtx = vm.createContext({
    __CTV_VIEW_TEST_HOOK__: (api) => { ctvApi = api; },
    window: { location: { protocol: "https:", pathname: "/", search: "", hash: "", href: "https://viewer.example.vn/" }, history: { replaceState() {} }, setTimeout, clearTimeout, setInterval: () => 0, fetch: async () => { throw new Error("unexpected fetch"); } },
    document: { visibilityState: "visible", getElementById: noopEl, querySelectorAll: () => [], createElement: noopEl },
    navigator: {}, Intl, Date, Number, String, Array, Math, URL, URLSearchParams, JSON, encodeURIComponent, decodeURIComponent
  });
  vm.runInContext(ctvMatch[1], ctvCtx);
  const ctvPayload = ctvApi.normalizeBridgePayload({
    name: "An",
    orders: [
      {
        id: "ng*****uong039*******",
        campaign: "tnex_vay",
        order_value: 0,
        time: "2026-11-27T16:04:00+07:00",
        category_id: "None",
        status: "cancelled",
        status_detail: "❌ Hồ sơ bị từ chối",
        status_detail_key: "rejected"
      },
      {
        id: "13*****33F3",
        campaign: "vcredit2026",
        order_value: 15000000,
        time: "2026-11-26T13:32:26+07:00",
        category_id: "High",
        customer_risk_rating: "High",
        status: "pending"
      }
    ]
  });
  assert.equal(ctvPayload.orders[0].customerRiskRating, ""); // "None" omitted cleanly on CTV UI
  assert.equal(ctvPayload.orders[0].statusDetail, "❌ Hồ sơ bị từ chối");
  assert.equal(ctvPayload.orders[0].clickTimeText, undefined);
  assert.equal(ctvPayload.orders[0].rejectionReason, undefined);
  assert.equal(ctvPayload.orders[1].customerRiskRating, "High");

  // Even when orders is empty ([]), CTV page must still render the 5-column table header
  const renderedNodes = new Map();
  const makeMockEl = (id) => {
    const node = { id, innerHTML: "", textContent: "", hidden: false, style: {}, setAttribute() {}, querySelectorAll: () => [] };
    renderedNodes.set(id, node);
    return node;
  };
  let ctvDomApi = null;
  const ctvDomCtx = vm.createContext({
    __CTV_VIEW_TEST_HOOK__: (api) => { ctvDomApi = api; },
    window: { location: { protocol: "https:", pathname: "/", search: "", hash: "", href: "https://viewer.example.vn/" }, history: { replaceState() {} }, setTimeout, clearTimeout, setInterval: () => 0, fetch: async () => { throw new Error("unexpected fetch"); } },
    document: {
      visibilityState: "visible",
      getElementById: (id) => renderedNodes.get(id) || makeMockEl(id),
      querySelectorAll: () => [],
      createElement: () => makeMockEl("tmp")
    },
    navigator: {}, Intl, Date, Number, String, Array, Math, URL, URLSearchParams, JSON, encodeURIComponent, decodeURIComponent
  });
  vm.runInContext(ctvMatch[1], ctvDomCtx);
  const emptyPayload = ctvDomApi.normalizeBridgePayload({ name: "AA002", orders: [] });
  ctvDomApi.getState().data = emptyPayload;
  ctvDomApi.getState().filterStatus = "all";
  ctvDomApi.renderOrdersList();
  const emptyHtml = renderedNodes.get("order-list-box").innerHTML;
  for (const col of ["Time", "Đơn hàng", "Giá trị", "Phân loại (risk)", "Hoa hồng"]) {
    assert.ok(emptyHtml.includes(`<th>${col}</th>`), `empty CTV view missing header column: ${col}`);
  }
  assert.ok(emptyHtml.includes("Chưa có hồ sơ nào phát sinh."));
});

test("/l/:ref attaches parallel UTM params while preserving sub2, deep tracking extracts stringified _extra & aliases, and CTV view auto-refreshes expired snapshot even when conversions DB has rows", async () => {
  const secret = "test-admin-secret-utm-sync";
  const ctvRef = "b34mwkyu";
  const ctvView = "zz99viewcode88776655";
  const expiredAt = new Date(Date.now() - 60000).toISOString();
  let savedSnapshotExpiresAt = "";
  let atTxCalls = 0;

  // Mock AccessTrade upstream returning stringified _extra on /v1/transactions and sub2 via /v1/order-list
  const mockAt = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/v1/transactions") {
      atTxCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        data: [
          {
            conversion_id: 500001,
            order_id: "13*****NEW1",
            merchant: "vcredit2026",
            campaign_id: "6997817930567730686",
            category_id: "Low",
            order_value: 20000000,
            commission: 490000,
            status: 1,
            sales_time: "2026-12-04T15:00:00+07:00",
            _extra: JSON.stringify({ pub_sub4: "oneatweb", parameters: { pub_sub2: ctvRef } })
          },
          {
            conversion_id: 500002,
            order_id: "0998877665",
            merchant: "tnex_vay",
            campaign_id: "7091882757562927591",
            category_id: "0998877665",
            order_value: 0,
            commission: 0,
            status: 0,
            sales_time: "2026-12-04T15:05:00+07:00"
          }
        ]
      }));
      return;
    }
    if (u.pathname === "/v1/order-list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        data: [
          {
            order_id: "0998877665",
            advertiser: "tnex_vay",
            extra: { utm_source: ctvRef, aff_sub4: "oneatweb" }
          }
        ]
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Mock Supabase with 1 existing conversion row in DB and 1 expired at_leads_cache snapshot
  const storedSettings = {
    ctv_dashboard_state_v1: {
      mode: "real",
      ctvList: [{ id: "c_aa010", name: "AA010", ref: ctvRef, view: ctvView, active: true }],
      ctvLinkConfig: {
        trackClicks: true,
        defaultProject: "vietcredit",
        projects: {
          vietcredit: {
            id: "vietcredit",
            name: "VietCredit",
            publisher: "4876420781540702864",
            campaign: "6997817930567730686",
            targetUrl: "https://tinvay.vietcredit.com.vn/",
            enabled: true
          },
          tnex: {
            id: "tnex",
            name: "TNEX",
            publisher: "4876420781540702864",
            campaign: "7091882757562927591",
            targetUrl: "https://www.tnex.com.vn/",
            enabled: true
          }
        }
      },
      policy: {
        ownerName: "Dasboard Fin",
        ctvField: "sub2",
        defaultRisk: "high",
        atRates: { low: 2.45, medium: 1.93, high: 1.58 },
        ctvRates: { low: 1.8, medium: 1.28, high: 1.0 },
        projectPolicies: {
          vietcredit: { mode: "risk_tier", atRates: { low: 2.45, medium: 1.93, high: 1.58 }, ctvRates: { low: 1.8, medium: 1.28, high: 1.0 } },
          tnex: { mode: "flat_percent", ctvSharePercent: 70 },
          other: { mode: "flat_percent", ctvSharePercent: 70 }
        }
      },
      leadCtvMap: {}
    },
    at_leads_cache: {
      updated_at: new Date(Date.now() - 120000).toISOString(),
      expires_at: expiredAt,
      leads: []
    }
  };

  const mockSupabase = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname.includes("app_settings")) {
      if (req.method === "GET") {
        const keyParam = u.searchParams.get("key") || "";
        const key = keyParam.replace(/^eq\./, "");
        if (key && storedSettings[key]) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([{ key, value: storedSettings[key] }]));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            if (parsed && parsed.key) {
              storedSettings[parsed.key] = parsed.value;
              if (parsed.key === "at_leads_cache" && parsed.value && parsed.value.expires_at) {
                savedSnapshotExpiresAt = parsed.value.expires_at;
              }
            }
          } catch (_e) {}
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
    }
    if (u.pathname.includes("/rest/v1/conversions")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([
        {
          conversion_id: 500000,
          order_id: "13*****OLD0",
          advertiser: "vcredit2026",
          campaign_id: "6997817930567730686",
          ctv_ref: ctvRef,
          sub2: ctvRef,
          category_id: "High",
          order_value: 10000000,
          commission: 158000,
          status: 1,
          sales_time: "2026-12-01T10:00:00+07:00"
        }
      ]));
      return;
    }
    if (u.pathname.includes("ctvs")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ id: "c_aa010", name: "AA010", ref: ctvRef, view: ctvView, active: true }]));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify([]));
  });

  await Promise.all([
    new Promise((r) => mockAt.listen(0, "127.0.0.1", r)),
    new Promise((r) => mockSupabase.listen(0, "127.0.0.1", r))
  ]);
  const atPort = mockAt.address().port;
  const sbPort = mockSupabase.address().port;

  const child = spawn(process.execPath, ["server.js"], {
    env: {
      ...process.env,
      PORT: "0",
      AT_BASE: `http://127.0.0.1:${atPort}`,
      ACCESSTRADE_KEY: "test_server_key_999999",
      ADMIN_SECRET: secret,
      SUPABASE_URL: `http://127.0.0.1:${sbPort}`,
      SUPABASE_KEY: "mock-sb-key"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let serverPort = null;
  const started = new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => {
      const m = d.toString().match(/http:\/\/localhost:(\d+)/i);
      if (m && !serverPort) {
        serverPort = Number(m[1]);
        resolve();
      }
    });
    child.stderr.on("data", () => {});
    child.on("error", reject);
    setTimeout(() => reject(new Error("server.js timed out")), 10000);
  });

  try {
    await started;

    // 1. /l/:ref and /l/:ref/tnex must keep sub2 AND add parallel UTM tags without changing the /l/:ref path
    const vcRedirectRes = await fetch(`http://127.0.0.1:${serverPort}/l/${ctvRef}`, { redirect: "manual" });
    assert.equal(vcRedirectRes.status, 302);
    const vcLoc = new URL(vcRedirectRes.headers.get("location"));
    assert.equal(vcLoc.searchParams.get("sub2"), ctvRef);
    assert.equal(vcLoc.searchParams.get("utm_campaign"), ctvRef);
    assert.equal(vcLoc.searchParams.get("utm_source"), ctvRef);
    assert.equal(vcLoc.searchParams.get("utm_content"), "vietcredit");

    const tnexRedirectRes = await fetch(`http://127.0.0.1:${serverPort}/l/${ctvRef}/tnex`, { redirect: "manual" });
    assert.equal(tnexRedirectRes.status, 302);
    const tnexLoc = new URL(tnexRedirectRes.headers.get("location"));
    assert.equal(tnexLoc.searchParams.get("sub2"), ctvRef);
    assert.equal(tnexLoc.searchParams.get("utm_campaign"), ctvRef);
    assert.equal(tnexLoc.searchParams.get("utm_source"), ctvRef);
    assert.equal(tnexLoc.searchParams.get("utm_content"), "tnex");

    // 2. /api/view/:code refreshes expired snapshot from AT + /v1/order-list EVEN when conversions DB already returned row 500000
    const beforeCallMs = Date.now();
    const viewRes = await fetch(`http://127.0.0.1:${serverPort}/api/view/${ctvView}`);
    assert.equal(viewRes.status, 200);
    const viewJson = await viewRes.json();
    assert.ok(atTxCalls >= 1, "Expired snapshot must refresh from AccessTrade even with existing conversions DB rows");
    const ids = viewJson.orders.map((o) => o.id);
    assert.ok(ids.includes("13*****OLD0"), "Existing Supabase DB order must be preserved, got: " + JSON.stringify(ids));
    assert.ok(ids.includes("13*****NEW1"), "New VietCredit order with stringified _extra.parameters.pub_sub2 must appear for CTV, got: " + JSON.stringify(ids));
    assert.ok(
      ids.includes("09****665"),
      "New TNEX phone order matched via /v1/order-list utm_source must mask as 09****665 on CTV view, got: " + JSON.stringify(ids)
    );

    // Wait briefly for async saveLeadsSnapshotToSupabase POST and verify 3-minute TTL
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(savedSnapshotExpiresAt, "Refreshed snapshot should persist updated expires_at");
    const ttlMs = new Date(savedSnapshotExpiresAt).getTime() - beforeCallMs;
    assert.ok(ttlMs > 120000 && ttlMs <= 210000, `Expected ~3m snapshot TTL, got ${ttlMs}ms`);

    // 3. /api/transactions exposes normalized flat sub2/sub4 from stringified _extra for index.html
    const txRes = await fetch(`http://127.0.0.1:${serverPort}/api/transactions?since=2026-12-01&until=2026-12-04`, {
      headers: { "x-admin-secret": secret }
    });
    assert.equal(txRes.status, 200);
    const txJson = await txRes.json();
    const vcTx = txJson.data.find((d) => String(d.conversion_id) === "500001");
    assert.ok(vcTx);
    assert.equal(vcTx.sub2, ctvRef);
    assert.equal(vcTx.sub4, "oneatweb");
  } finally {
    child.kill();
    mockAt.close();
    mockSupabase.close();
  }
});

test("Admin loadData merges live AT orders with Supabase conversions, /api/ctv-bridge/sync never drops newer snapshot leads, and server upserts new AT orders into conversions in background", async () => {
  // 1. Verify index.html loadData + mergeNormalizedLeadsLists preserves history and updates from live AT
  assert.ok(!/if\s*\(!forceLiveRefresh\)\s*\{\s*state\.leads\s*=\s*normalizeAndSortLeads\(dbPayload\.rows\);[\s\S]{0,300}return\s+\{\s*ok:\s*true\s*\}/m.test(INDEX_HTML),
    "loadData must not return early after loading cached conversions DB rows without fetching live AT");

  const indexMatch = INDEX_HTML.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(indexMatch);
  const idxCtx = vm.createContext({
    window: {
      location: { protocol: "https:", origin: "https://example.vn", pathname: "/", search: "", hash: "" },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      addEventListener() {},
      setInterval: () => 0
    },
    document: {
      visibilityState: "visible",
      getElementById: () => null,
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener() {}
    },
    Intl, Date, Number, String, Array, Math, URL, URLSearchParams, JSON, Object,
    encodeURIComponent, decodeURIComponent
  });
  const hookScript = indexMatch[1].replace(
    "applyBranding();",
    "globalThis.__MERGE_API__ = { normalizeLead, mergeNormalizedLeadsLists }; return;"
  );
  vm.runInContext(hookScript, idxCtx);
  const { normalizeLead, mergeNormalizedLeadsLists } = idxCtx.__MERGE_API__;

  const oldDbLead = normalizeLead({
    conversion_id: "700001",
    order_id: "12*****OLD1",
    advertiser: "vcredit2026",
    order_value: 15000000,
    commission: 367500,
    status: 1,
    sales_time: "2026-11-10T10:00:00+07:00",
    sub2: "w79kfna7"
  }, 0);
  const overlapDbLead = normalizeLead({
    conversion_id: "700002",
    order_id: "0984174378",
    advertiser: "tnex_vay",
    status: 0,
    sales_time: "2026-12-03T19:00:00+07:00",
    utm_source: "w79kfna7"
  }, 1);
  const liveOverlapLead = normalizeLead({
    conversion_id: "700002",
    order_id: "0984174378",
    advertiser: "tnex_vay",
    status: 2,
    sales_time: "2026-12-03T19:00:00+07:00"
  }, 0);
  const liveNewLead = normalizeLead({
    conversion_id: "700003",
    order_id: "13*****NEW4",
    advertiser: "vcredit2026",
    order_value: 20000000,
    commission: 490000,
    status: 1,
    sales_time: "2026-12-04T16:26:11+07:00",
    utm_campaign: "w79kfna7"
  }, 1);

  const mergedClient = mergeNormalizedLeadsLists([liveOverlapLead, liveNewLead], [oldDbLead, overlapDbLead]);
  assert.equal(mergedClient.length, 3);
  assert.equal(mergedClient[0].conversionId, "700003", "Newest live lead must sort first");
  const updatedOverlap = mergedClient.find((x) => x.conversionId === "700002");
  assert.equal(updatedOverlap.statusInfo.key, "cancelled", "Live AT status update must override older DB status");
  assert.equal(updatedOverlap.subs.utm_source, "w79kfna7", "Existing DB tracking must be preserved on merge");
  assert.ok(mergedClient.some((x) => x.conversionId === "700001"), "Older DB history beyond 30 days must remain");

  // 2. Server test: /api/ctv-bridge/sync preserves newer snapshot leads + /api/view auto-upserts to conversions
  const secret = "test-bg-conv-upsert";
  const ctvRef = "w79kfna7";
  const ctvView = "aa001bgconvview998877";
  const upsertedConversions = new Map();
  upsertedConversions.set("710001", {
    conversion_id: 710001,
    order_id: "12*****MAN1",
    advertiser: "vcredit2026",
    ctv_ref: ctvRef,
    ctv_source: "manual_map",
    status: 1,
    sales_time: "2026-11-27T10:00:00+07:00"
  });
  upsertedConversions.set("710002", {
    conversion_id: 710002,
    order_id: "09****378",
    advertiser: "tnex_vay",
    ctv_ref: ctvRef,
    ctv_source: "utm_source",
    status: 0,
    sales_time: "2026-12-04T16:26:11+07:00"
  });

  const storedSettings = {
    ctv_dashboard_state_v1: {
      mode: "real",
      ctvList: [{ id: "c1", name: "AA001", ref: ctvRef, view: ctvView, active: true }],
      ctvLinkConfig: {
        defaultProject: "vietcredit",
        projects: {
          tnex: { id: "tnex", name: "TNEX", publisher: "4876420781540702864", campaign: "7091882757562927591", targetUrl: "https://www.tnex.com.vn/", enabled: true }
        }
      },
      policy: { ownerName: "Dasboard Fin", ctvField: "sub2", defaultRisk: "high", leadCtvMap: {} }
    },
    at_leads_cache: {
      updated_at: new Date(Date.now() - 300000).toISOString(),
      expires_at: new Date(Date.now() - 60000).toISOString(),
      total_leads: 2,
      leads: [
        { conversionId: "710001", orderId: "12*****MAN1", campaignName: "vcredit2026", timeRaw: "2026-11-27T10:00:00+07:00", statusKey: "approved", ctvRef },
        { conversionId: "710002", orderId: "0984174378", campaignName: "tnex_vay", timeRaw: "2026-12-04T16:26:11+07:00", statusKey: "pending", ctvRef, subs: { utm_source: ctvRef } }
      ]
    }
  };

  const mockAt = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/v1/transactions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        data: [
          {
            conversion_id: 710001,
            order_id: "12*****MAN1",
            merchant: "vcredit2026",
            status: 1,
            sales_time: "2026-11-27T10:00:00+07:00"
          },
          {
            conversion_id: 710002,
            order_id: "0984174378",
            merchant: "tnex_vay",
            status: 2,
            sales_time: "2026-12-04T16:26:11+07:00",
            utm_source: ctvRef,
            utm_content: "tnex"
          }
        ]
      }));
      return;
    }
    if (u.pathname === "/v1/order-list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const mockSupabase = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname.includes("app_settings")) {
      if (req.method === "GET") {
        const key = (u.searchParams.get("key") || "").replace(/^eq\./, "");
        if (key && storedSettings[key]) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([{ key, value: storedSettings[key] }]));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          try {
            const p = JSON.parse(body);
            if (p && p.key) storedSettings[p.key] = p.value;
          } catch (_e) {}
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
    }
    if (u.pathname.includes("/rest/v1/conversions")) {
      if (req.method === "GET") {
        const inParam = u.searchParams.get("conversion_id") || "";
        let rows = Array.from(upsertedConversions.values());
        if (inParam.startsWith("in.(")) {
          const idSet = new Set(inParam.slice(4, -1).split(","));
          rows = rows.filter((r) => idSet.has(String(r.conversion_id)));
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(rows));
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          try {
            const rows = JSON.parse(body);
            if (Array.isArray(rows)) {
              for (const r of rows) upsertedConversions.set(String(r.conversion_id), r);
            }
          } catch (_e) {}
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
    }
    if (u.pathname.includes("ctvs")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ id: "c1", name: "AA001", ref: ctvRef, view: ctvView, active: true }]));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify([]));
  });

  await Promise.all([
    new Promise((r) => mockAt.listen(0, "127.0.0.1", r)),
    new Promise((r) => mockSupabase.listen(0, "127.0.0.1", r))
  ]);
  const atPort = mockAt.address().port;
  const sbPort = mockSupabase.address().port;

  const child = spawn(process.execPath, ["server.js"], {
    env: {
      ...process.env,
      PORT: "0",
      AT_BASE: `http://127.0.0.1:${atPort}`,
      ACCESSTRADE_KEY: "test_server_key_bg_upsert",
      ADMIN_SECRET: secret,
      SUPABASE_URL: `http://127.0.0.1:${sbPort}`,
      SUPABASE_KEY: "mock-anon",
      SUPABASE_SERVICE_ROLE_KEY: "mock-service-role"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let serverPort = null;
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => {
      const m = d.toString().match(/http:\/\/localhost:(\d+)/i);
      if (m && !serverPort) {
        serverPort = Number(m[1]);
        resolve();
      }
    });
    child.stderr.on("data", () => {});
    child.on("error", reject);
    setTimeout(() => reject(new Error("server.js timed out")), 10000);
  });

  try {
    // 2a. Stale Admin /api/ctv-bridge/sync with only 710001 MUST NOT delete 710002 from at_leads_cache
    const staleSyncRes = await fetch(`http://127.0.0.1:${serverPort}/api/ctv-bridge/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-admin-secret": secret },
      body: JSON.stringify({
        mode: "real",
        ctvList: [{ id: "c1", name: "AA001", ref: ctvRef, view: ctvView, active: true }],
        policy: { ownerName: "Dasboard Fin", ctvField: "sub2", defaultRisk: "high" },
        leads: [{ conversionId: "710001", orderId: "12*****MAN1", campaignName: "vcredit2026", timeRaw: "2026-11-27T10:00:00+07:00", statusKey: "approved", ctvRef }]
      })
    });
    assert.equal(staleSyncRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    const snapIds = (storedSettings.at_leads_cache.leads || []).map((l) => l.conversionId);
    assert.ok(snapIds.includes("710001") && snapIds.includes("710002"),
      "at_leads_cache must keep newer order 710002 even after Admin syncs only 710001, got: " + JSON.stringify(snapIds));

    // Expire snapshot manually so /api/view triggers AccessTrade refresh + background conversions upsert
    storedSettings.at_leads_cache.expires_at = new Date(Date.now() - 60000).toISOString();
    const viewRes = await fetch(`http://127.0.0.1:${serverPort}/api/view/${ctvView}`);
    assert.equal(viewRes.status, 200);
    const viewJson = await viewRes.json();
    assert.equal(viewJson.totals.cancelled, 1, "Fresh AT status=2 must immediately override stale status=0 in conversions DB on CTV view");
    const tnexOrder = viewJson.orders.find((o) => o.id === "09****378");
    assert.ok(tnexOrder && tnexOrder.status === "cancelled", "TNEX order 710002 must show cancelled immediately on CTV view");
    await new Promise((r) => setTimeout(r, 150));

    // 2b. Background upsert must save new order 710002 with utm_source->ctv_ref AND preserve 710001 manual ctv_ref
    const row710002 = upsertedConversions.get("710002");
    const row710001 = upsertedConversions.get("710001");
    assert.ok(row710002, "New TNEX order 710002 must be upserted into conversions automatically");
    assert.equal(row710002.ctv_ref, ctvRef, "utm_source matching CTV ref must resolve ctv_ref on background upsert");
    assert.equal(row710002.status, 2, "Latest status=2 from AT must persist");
    assert.equal(row710001.ctv_ref, ctvRef, "Existing manual ctv_ref in conversions must not be overwritten with null");
  } finally {
    child.kill();
    mockAt.close();
    mockSupabase.close();
  }
});

test("Duplicate CTV name is blocked, AA037 retired view ePUCDgql stays 404 while /l/bg84h432 merges into N38BpSjw, and buildCtvViewPayload locks is_confirmed=1 & newest update_time", async () => {
  // 1. Client unit check: createCtvRecord & validateImportedCtvList block duplicate CTV names
  const scriptMatch = INDEX_HTML.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);
  const idxCtx = vm.createContext({
    window: {
      location: { protocol: "https:", origin: "https://fintrack.example.com" },
      crypto: globalThis.crypto,
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      addEventListener() {},
      setTimeout,
      clearTimeout,
      setInterval: () => 0
    },
    crypto: globalThis.crypto,
    document: {
      visibilityState: "visible",
      documentElement: { setAttribute() {}, removeAttribute() {}, getAttribute: () => "" },
      getElementById: () => ({ addEventListener() {}, value: "", style: {}, classList: { toggle() {} }, querySelector: () => null, querySelectorAll: () => [] }),
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener() {}
    },
    navigator: {},
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Intl, Date, Number, String, Array, Object, Math, URL, URLSearchParams, JSON, encodeURIComponent, decodeURIComponent, Set, Map, RegExp
  });
  const hook = scriptMatch[1].replace(
    "applyBranding();",
    "globalThis.__CTV_GUARD_API__ = { createCtvRecord, parseAndValidateCtvBackup, getClickSummaryClient }; return;"
  );
  vm.runInContext(hook, idxCtx);
  const { createCtvRecord, parseAndValidateCtvBackup } = idxCtx.__CTV_GUARD_API__;

  const existingCtvs = [
    createCtvRecord("AA037", [])
  ];
  assert.throws(
    () => createCtvRecord("aa037  ", existingCtvs),
    /đã tồn tại/,
    "Duplicate normalized CTV nickname must be rejected"
  );
  const dupImportCheck = parseAndValidateCtvBackup(JSON.stringify([
    { id: "ctv_1", name: "AA037", ref: "r8vjezsk", active: true, view: "5r7u7bcgrrnuu5h7qe6b4hfb", created: "2026-12-06T11:27:08Z" },
    { id: "ctv_2", name: "aa037", ref: "bg84h432", active: true, view: "6as7acnjq8cqs42ygg3y9bqm", created: "2026-12-07T10:27:18Z" }
  ]));
  assert.equal(dupImportCheck.ok, false, "Import list with duplicate CTV names must be rejected");

  // 2. Server test: retired view blocked, alias ref keeps working & merges, is_confirmed=1 + update_time win, pending not counted in total commission
  const secret = "test-aa037-merge-secret";
  const ctvPrimaryRef = "r8vjezsk";
  const ctvAliasRef = "bg84h432";
  const ctvKeepView = "5r7u7bcgrrnuu5h7qe6b4hfb";
  const ctvRetiredView = "6as7acnjq8cqs42ygg3y9bqm";

  const mockConversions = [
    {
      conversion_id: 880001,
      order_id: "14156695GMQ",
      order_value: 20000000,
      advertiser: "vcredit2026",
      sales_time: "2026-12-09T09:59:05+07:00",
      update_time: "2026-12-09T11:30:00+07:00",
      commission: 490000,
      status: 1,
      is_confirmed: 1,
      sub2: ctvAliasRef,
      ctv_ref: ctvAliasRef,
      ctv_source: "manual",
      tracking: { sub2: ctvAliasRef, category_id: "Low", api_risk_level: "low" }
    },
    {
      conversion_id: 880002,
      order_id: "14999999PND",
      order_value: 30000000,
      advertiser: "vcredit2026",
      sales_time: "2026-12-09T10:15:00+07:00",
      update_time: "2026-12-09T10:20:00+07:00",
      commission: 735000,
      status: 0,
      is_confirmed: 0,
      sub2: ctvPrimaryRef,
      ctv_ref: ctvPrimaryRef,
      ctv_source: "sub2",
      tracking: { sub2: ctvPrimaryRef, category_id: "High", api_risk_level: "high" }
    }
  ];

  const storedSettings = {
    ctv_config: {
      mode: "real",
      ctvList: [
        { id: "ctv_tx4a57n34y9d", name: "AA037", ref: ctvPrimaryRef, view: ctvKeepView, active: true, aliasRefs: [ctvAliasRef] }
      ],
      ctvLinkConfig: {
        trackClicks: true,
        salesLinkMode: "short_auto",
        defaultProject: "vietcredit",
        projects: {
          vietcredit: {
            enabled: true,
            baseSalesLink: "https://go.isclix.com/deep_link/v6/4876420781540702864/6997817930567730686?sub4=oneatweb&url_enc=aHR0cHM6Ly90aW52YXkudmlldGNyZWRpdC5jb20udm4v"
          }
        }
      },
      policy: {
        ownerName: "Dasboard PUB",
        ctvField: "sub2",
        defaultRisk: "high",
        atRates: { low: 2.45, medium: 1.93, high: 1.58 },
        ctvRates: { low: 1.8, medium: 1.28, high: 1.0 }
      }
    },
    // Deliberately stale snapshot: tries to downgrade 880001 from confirmed->pending with OLDER updateTime and missing ctvRef
    at_leads_cache: {
      cached_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 600000).toISOString(),
      total_leads: 1,
      leads: [
        {
          conversionId: "880001",
          orderId: "14156695GMQ",
          orderValue: 20000000,
          campaignName: "vcredit2026",
          timeRaw: "2026-12-09T09:59:05+07:00",
          updateTime: "2026-12-09T10:00:00+07:00",
          isConfirmed: 0,
          statusKey: "pending",
          commission: 490000,
          ctvRef: "",
          subs: { sub2: "", utm_campaign: "" },
          categoryId: "Low",
          apiRiskLevel: "low"
        }
      ]
    }
  };

  const mockClicks = [
    { ref: ctvPrimaryRef, total: 6, by_day: { "2026-12-09": 4 }, last_click_at: "2026-12-09T03:38:39.082+00:00" },
    { ref: ctvAliasRef, total: 13, by_day: { "2026-12-08": 11 }, last_click_at: "2026-12-08T04:31:21.642+00:00" }
  ];

  const mockSupabase = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/rest/v1/ctvs") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ id: "ctv_tx4a57n34y9d", name: "AA037", ref: ctvPrimaryRef, view_code: ctvKeepView, active: true }]));
      return;
    }
    if (u.pathname === "/rest/v1/ctv_clicks") {
      const refEq = u.searchParams.get("ref") || "";
      const m = refEq.match(/^eq\.(.+)$/);
      const filtered = m ? mockClicks.filter((c) => c.ref === m[1]) : mockClicks;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(filtered));
      return;
    }
    if (u.pathname === "/rest/v1/app_settings") {
      const k = (u.searchParams.get("key") || "").replace(/^eq\./, "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(storedSettings[k] ? [{ key: k, value: storedSettings[k] }] : []));
      return;
    }
    if (u.pathname === "/rest/v1/conversions") {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Range": "0-1/2" });
      res.end(JSON.stringify(mockConversions));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("[]");
  });

  await new Promise((r) => mockSupabase.listen(0, "127.0.0.1", r));
  const sbPort = mockSupabase.address().port;
  let child = null;

  try {
    child = spawn(process.execPath, ["server.js"], {
      env: {
        ...process.env,
        PORT: "0",
        ADMIN_SECRET: secret,
        SUPABASE_URL: `http://127.0.0.1:${sbPort}`,
        SUPABASE_KEY: "anon-key",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
        ACCESSTRADE_KEY: ""
      },
      stdio: ["ignore", "pipe", "pipe"]
    });

    let serverPort = null;
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("server.js timed out")), 10000);
      child.stdout.on("data", (d) => {
        const m = d.toString().match(/http:\/\/localhost:(\d+)/i);
        if (m && !serverPort) {
          serverPort = Number(m[1]);
          clearTimeout(t);
          resolve();
        }
      });
      child.stderr.on("data", () => {});
      child.on("error", (err) => {
        clearTimeout(t);
        reject(err);
      });
    });

    // A. Retired AA037 view ePUCDgql must return 404
    const retiredViewRes = await fetch(`http://127.0.0.1:${serverPort}/api/view/${ctvRetiredView}`);
    assert.equal(retiredViewRes.status, 404, "Retired AA037 view 6as7acnjq8cqs42ygg3y9bqm must return 404");

    // B. Old alias sales link /l/bg84h432 still redirects 302 cleanly without breaking is.gd links
    const aliasClickRes = await fetch(`http://127.0.0.1:${serverPort}/l/${ctvAliasRef}`, {
      redirect: "manual",
      headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)" }
    });
    assert.equal(aliasClickRes.status, 302, "Alias sales link /l/bg84h432 must keep redirecting 302");
    assert.match(aliasClickRes.headers.get("location") || "", /sub2=bg84h432/);

    // C. Active AA037 view N38BpSjw aggregates clicks (6 + 13 = 19), merges both refs, locks is_confirmed=1 -> reconciled, and excludes pending from totals.commission
    const activeViewRes = await fetch(`http://127.0.0.1:${serverPort}/api/view/${ctvKeepView}`);
    assert.equal(activeViewRes.status, 200);
    const activeJson = await activeViewRes.json();
    assert.equal(activeJson.name, "AA037");
    assert.equal(activeJson.totals.clicks, 19, "Primary ref (6) + alias ref (13) clicks must sum to 19");
    assert.equal(activeJson.totals.total, 2, "Must see both alias ref order 880001 and primary ref order 880002");
    assert.equal(activeJson.totals.reconciled, 1, "Confirmed conversion 880001 must stay reconciled despite stale pending snapshot");
    assert.equal(activeJson.totals.pending, 1);
    assert.equal(
      activeJson.totals.commission,
      360000,
      "Only approved/reconciled order (20M * 1.8% = 360k) counts toward totals.commission; pending 30M must NOT be added"
    );
  } finally {
    child.kill();
    mockSupabase.close();
  }
});
