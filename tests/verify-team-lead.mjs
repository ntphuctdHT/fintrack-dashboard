import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

test("Team Lead hierarchy: password gate, strict team isolation, CTV+TL<=base cap, canCreateCtv toggle, AAxxx validation, and 15 active CTV limit", async () => {
  const child = spawn(process.execPath, ["server.js"], {
    env: {
      ...process.env,
      SUPABASE_URL: "",
      SUPABASE_KEY: "",
      ADMIN_SECRET: "",
      PORT: "0"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let serverPort = null;
  const started = new Promise((resolve, reject) => {
    child.stdout.on("data", (data) => {
      const str = data.toString();
      const m = str.match(/http:\/\/localhost:(\d+)/i) || str.match(/port\s+(\d+)/i);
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
    const base = `http://127.0.0.1:${serverPort}`;

    // 1. Reject invalid TL commission exceeding base AT rate (CTV 1.80 + TL 1.00 = 2.80 > AT 2.45)
    const badPolicyRes = await fetch(`${base}/api/ctv-bridge/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "demo",
        ctvList: [],
        teamLeads: [],
        policy: {
          atRates: { low: 2.45, medium: 1.93, high: 1.58 },
          ctvRates: { low: 1.8, medium: 1.28, high: 1.0 },
          tlCommission: { vietcredit: { low: 1.0, medium: 0.2, high: 0.2 }, tnex: 0, other: 0 }
        }
      })
    });
    assert.equal(badPolicyRes.status, 400, "CTV + TL exceeding AT rate must be rejected with 400");

    // 2. Sync valid Team Leads (TL01 canCreateCtv=true, TL02 canCreateCtv=false), CTVs, and leads
    const syncRes = await fetch(`${base}/api/ctv-bridge/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "demo",
        teamLeads: [
          { id: "tl_1", code: "TL01", name: "Team Minh", password: "pass1111", active: true, canCreateCtv: true, maxCtv: 15 },
          { id: "tl_2", code: "TL02", name: "Team Lan", password: "pass2222", active: true, canCreateCtv: false, maxCtv: 15 }
        ],
        ctvList: [
          { id: "c1", name: "AA001", ref: "refaa001", view: "viewaa001abcdefgh1234", active: true, teamLeadId: "tl_1" },
          { id: "c2", name: "AA002", ref: "refaa002", view: "viewaa002abcdefgh1234", active: true, teamLeadId: "tl_2" }
        ],
        policy: {
          ownerName: "Dasboard PUB",
          ctvField: "sub2",
          defaultRisk: "high",
          atRates: { low: 2.45, medium: 1.93, high: 1.58 },
          ctvRates: { low: 1.8, medium: 1.28, high: 1.0 },
          tlCommission: { vietcredit: { low: 0.3, medium: 0.25, high: 0.2 }, tnex: 0.2, other: 0.2 },
          ctvRateOverrides: {}
        },
        leads: [
          {
            conversionId: "9001",
            orderId: "141102655W2",
            orderValue: 30000000,
            campaignName: "vcredit2026",
            timeRaw: "2026-12-10T10:00:00+07:00",
            commission: 735000,
            statusKey: "approved",
            ctvRef: "refaa001",
            subs: { sub2: "refaa001" },
            apiRiskLevel: "low",
            categoryId: "Low"
          },
          {
            conversionId: "9002",
            orderId: "141109999X9",
            orderValue: 20000000,
            campaignName: "vcredit2026",
            timeRaw: "2026-12-10T11:00:00+07:00",
            commission: 386000,
            statusKey: "approved",
            ctvRef: "refaa002",
            subs: { sub2: "refaa002" },
            apiRiskLevel: "medium",
            categoryId: "Medium"
          }
        ]
      })
    });
    assert.equal(syncRes.status, 200);
    const syncBody = await syncRes.json();
    assert.equal(syncBody.teamLeads.length, 2);
    const tl1 = syncBody.teamLeads.find((t) => t.id === "tl_1");
    const tl2 = syncBody.teamLeads.find((t) => t.id === "tl_2");
    assert.ok(tl1 && tl1.viewCode && tl1.hasPassword === true);
    assert.equal(tl1.passwordHash, undefined, "passwordHash must never be leaked to client");
    assert.ok(tl2 && tl2.viewCode && tl2.hasPassword === true);

    // 3. Portal HTML served at /tl/:code with updated legal note & VPBank label
    const htmlRes = await fetch(`${base}/tl/${tl1.viewCode}`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.ok(htmlText.includes("tl-login-gate"));
    assert.ok(htmlText.includes("app-sidebar"), "PC sidebar must exist in tl-view.html");
    assert.ok(htmlText.includes("--c-sidebar: #475569"), "System 9-color palette must be used in tl-view.html");
    assert.ok(htmlText.includes("không thu thập dữ liệu cá nhân khách hàng và không phải tổ chức tín dụng hay bên cho vay"));
    assert.ok(htmlText.includes("Tạo VPBank"));

    // 3b. Shorten allowlist accepts real /tl/:code and rejects nonexistent /tl/:code with 404
    const shortenTlRes = await fetch(`${base}/api/shorten-link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        full_url: `${base}/tl/${tl1.viewCode}`,
        provider: "auto",
        project_key: "teamlead"
      })
    });
    assert.notEqual(shortenTlRes.status, 400, "/tl/:code must pass createShortTrackingLink allowlist");
    assert.notEqual(shortenTlRes.status, 404, "Existing Team Lead /tl/:code must be found");

    const shortenFakeTlRes = await fetch(`${base}/api/shorten-link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        full_url: `${base}/tl/nonexistentcode9999`,
        provider: "auto",
        project_key: "teamlead"
      })
    });
    assert.equal(shortenFakeTlRes.status, 404, "Nonexistent /tl/:code must be rejected with 404");

    // 4. Password gate: wrong password -> 401, right password -> 200
    const badLogin = await fetch(`${base}/api/tl/${tl1.viewCode}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "wrong" })
    });
    assert.equal(badLogin.status, 401);

    const okLogin = await fetch(`${base}/api/tl/${tl1.viewCode}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "pass1111" })
    });
    assert.equal(okLogin.status, 200);

    // 5. Strict team isolation & allowlisted DTO (both ctv_commission + tl_commission, no raw PUB commission, no unmasked order_id)
    const tl1DataRes = await fetch(`${base}/api/tl/${tl1.viewCode}/data`, {
      headers: { "X-TL-Password": "pass1111" }
    });
    assert.equal(tl1DataRes.status, 200);
    const tl1Data = await tl1DataRes.json();
    assert.equal(tl1Data.ctvs.length, 1);
    assert.equal(tl1Data.ctvs[0].name, "AA001");
    assert.equal(tl1Data.ctvs[0].view_link, undefined, "Raw CTV dashboard URL must not be exposed on TL portal");
    assert.equal(tl1Data.ctvs[0].has_dashboard, true);
    assert.equal(tl1Data.ctvs[0].view_short_url, "");
    assert.equal(tl1Data.orders.length, 1, "TL01 must only see TL01 orders");
    const o1 = tl1Data.orders[0];
    assert.equal(o1.ctv_name, "AA001");
    assert.equal(o1.commission, undefined, "Raw PUB commission must never exist in TL DTO");
    assert.equal(o1.id.includes("141102655W2"), false, "Raw order_id must be masked");
    assert.equal(o1.ctv_commission, 540000); // 30,000,000 * 1.8%
    assert.equal(o1.tl_commission, 90000);   // 30,000,000 * 0.3%
    assert.ok(o1.ctv_commission + o1.tl_commission <= 735000, "CTV + TL commission must never exceed base PUB commission");
    assert.equal(tl1Data.next_suggested_code, "AA003");

    // 6. canCreateCtv toggle: TL02 (canCreateCtv=false) must be blocked with 403
    const tl2CreateRes = await fetch(`${base}/api/tl/${tl2.viewCode}/ctvs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-TL-Password": "pass2222" },
      body: JSON.stringify({ name: "AA010" })
    });
    assert.equal(tl2CreateRes.status, 403);

    // 7. AAxxx format enforcement & global duplicate check on TL01
    const badFormatRes = await fetch(`${base}/api/tl/${tl1.viewCode}/ctvs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-TL-Password": "pass1111" },
      body: JSON.stringify({ name: "Minh123" })
    });
    assert.equal(badFormatRes.status, 400);

    const dupRes = await fetch(`${base}/api/tl/${tl1.viewCode}/ctvs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-TL-Password": "pass1111" },
      body: JSON.stringify({ name: "AA002" })
    });
    assert.equal(dupRes.status, 409, "Must block duplicate AAxxx even if owned by another team");

    // 8. 15 active CTV limit: TL01 already has 1 active CTV (AA001), create 14 more (total 15), 16th must fail with 403
    for (let i = 10; i < 24; i++) {
      const code = "AA0" + String(i);
      const r = await fetch(`${base}/api/tl/${tl1.viewCode}/ctvs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-TL-Password": "pass1111" },
        body: JSON.stringify({ name: code })
      });
      assert.equal(r.status, 201, `Creating ${code} should succeed`);
    }
    const overLimitRes = await fetch(`${base}/api/tl/${tl1.viewCode}/ctvs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-TL-Password": "pass1111" },
      body: JSON.stringify({ name: "AA099" })
    });
    assert.equal(overLimitRes.status, 403, "16th active CTV for same TL must be blocked with 403");

    // 9. Per-CTV commission override: reject > base AT rate (400), apply valid override only to selected CTV, keep others default
    const badOvRes = await fetch(`${base}/api/ctv-bridge/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "demo",
        ctvList: [
          { id: "c1", name: "AA001", ref: "refaa001", view: "viewaa001abcdefgh1234", active: true, teamLeadId: "tl_1" }
        ],
        policy: {
          atRates: { low: 2.45, medium: 1.93, high: 1.58 },
          ctvRates: { low: 1.8, medium: 1.28, high: 1.0 },
          ctvRateOverrides: {
            refaa001: { enabled: true, vietcredit: { low: 3.0, medium: null, high: null }, tnex: null, other: null }
          }
        }
      })
    });
    assert.equal(badOvRes.status, 400, "Per-CTV override exceeding base AT rate must be rejected with 400");

    const okOvRes = await fetch(`${base}/api/ctv-bridge/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "demo",
        ctvList: [
          { id: "c1", name: "AA001", ref: "refaa001", view: "viewaa001abcdefgh1234", active: true, teamLeadId: "tl_1" },
          { id: "c2", name: "AA002", ref: "refaa002", view: "viewaa002abcdefgh1234", active: true, teamLeadId: "tl_2" }
        ],
        policy: {
          atRates: { low: 2.45, medium: 1.93, high: 1.58 },
          ctvRates: { low: 1.8, medium: 1.28, high: 1.0 },
          tlCommission: { vietcredit: { low: 0.3, medium: 0.25, high: 0.2 }, tnex: 0.2, other: 0.2 },
          ctvRateOverrides: {
            refaa001: { enabled: true, vietcredit: { low: 2.0, medium: null, high: null }, tnex: null, other: null }
          }
        },
        leads: [
          {
            conversionId: "9001",
            orderId: "141102655W2",
            orderValue: 30000000,
            campaignName: "vcredit2026",
            timeRaw: "2026-12-10T10:00:00+07:00",
            commission: 735000,
            statusKey: "approved",
            ctvRef: "refaa001",
            subs: { sub2: "refaa001" },
            apiRiskLevel: "low",
            categoryId: "Low"
          },
          {
            conversionId: "9002",
            orderId: "141109999X9",
            orderValue: 20000000,
            campaignName: "vcredit2026",
            timeRaw: "2026-12-10T11:00:00+07:00",
            commission: 386000,
            statusKey: "approved",
            ctvRef: "refaa002",
            subs: { sub2: "refaa002" },
            apiRiskLevel: "medium",
            categoryId: "Medium"
          }
        ]
      })
    });
    assert.equal(okOvRes.status, 200);

    // AA001 (overridden low=2.0% on 30,000,000 -> 600,000) reflected on CTV view AND TL view
    const ctv1ViewRes = await fetch(`${base}/api/view/viewaa001abcdefgh1234`);
    assert.equal(ctv1ViewRes.status, 200);
    const ctv1View = await ctv1ViewRes.json();
    assert.equal(ctv1View.orders[0].commission, 600000, "CTV view must use overridden low=2.0%");

    const tl1AfterOvRes = await fetch(`${base}/api/tl/${tl1.viewCode}/data`, {
      headers: { "X-TL-Password": "pass1111" }
    });
    assert.equal(tl1AfterOvRes.status, 200);
    const tl1AfterOv = await tl1AfterOvRes.json();
    assert.equal(tl1AfterOv.orders[0].ctv_commission, 600000, "TL view must reflect CTV override");
    assert.ok(
      tl1AfterOv.orders[0].ctv_commission + tl1AfterOv.orders[0].tl_commission <= 735000,
      "CTV override + TL commission must stay capped by base PUB commission"
    );

    // AA002 (not overridden) stays at system default medium=1.28% on 20,000,000 -> 256,000
    const ctv2ViewRes = await fetch(`${base}/api/view/viewaa002abcdefgh1234`);
    assert.equal(ctv2ViewRes.status, 200);
    const ctv2View = await ctv2ViewRes.json();
    assert.equal(ctv2View.orders[0].commission, 256000, "Non-overridden CTV must stay on default system rate");
  } finally {
    child.kill();
  }
});
