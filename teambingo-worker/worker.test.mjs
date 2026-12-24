import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "./worker.mjs";

const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
const ORDERS = { prepare(sql) { return { bind(...args) { return {
  async run() { return db.prepare(sql).run(...args); },
  async first() { return db.prepare(sql).get(...args) || null; }
}; } }; } };
const env = { MODE: "test", STRIPE_PAYMENT_LINK_ID: "plink_testfixture",
  STRIPE_WEBHOOK_SECRET: "whsec_fixture", RESEND_API_KEY: "fixture-only",
  TEST_RECIPIENT: "delivered@resend.dev", ORDERS };
const fixture = () => ({type:"checkout.session.completed",livemode:false,data:{object:{
  object:"checkout.session", id:"cs_test_123", livemode:false, mode:"payment",
  payment_status:"paid",payment_link:"plink_testfixture",amount_total:2900,currency:"myr",
  customer_details:{email:"not-a-real-recipient@example.com"}}}});
function req(event, secret=env.STRIPE_WEBHOOK_SECRET, offset=0) {
  const raw=JSON.stringify(event); const t=Math.floor(Date.now()/1000)+offset;
  const sig=createHmac("sha256",secret).update(t+"."+raw).digest("hex");
  return new Request("https://worker.example/stripe/webhook",{method:"POST",body:raw,headers:{"Stripe-Signature":`t=${t},v1=${sig}`}});
}
test("health endpoint and fail-closed configuration", async()=>{
  assert.equal((await worker.fetch(new Request("https://worker.example/health"),{})).status,200);
  assert.equal((await worker.fetch(req(fixture()),{})).status,503);
});
test("invalid and expired Stripe signatures rejected",async()=>{
  assert.equal((await worker.fetch(req(fixture(),"wrong"),env)).status,400);
  assert.equal((await worker.fetch(req(fixture(),env.STRIPE_WEBHOOK_SECRET,-400),env)).status,400);
});
test("unrelated, unpaid, wrong price, and live events ignored",async()=>{
  for (const patch of [{payment_link:"plink_other"},{payment_status:"unpaid"},{amount_total:100},{currency:"usd"},{livemode:true}]){
    const e=fixture(); Object.assign(e.data.object,patch);
    assert.equal((await (await worker.fetch(req(e),env)).json()).result,"ignored");
  }
});
test("test send gets template, redirected recipient and persistent duplicate guard",async()=>{
  const originalFetch=globalThis.fetch; let calls=0;
  globalThis.fetch=async(url,options)=>{
    calls++; assert.equal(url,"https://api.resend.com/emails");
    assert.equal(options.headers["Idempotency-Key"],"teambingo-confirmation/cs_test_123");
    assert.deepEqual(JSON.parse(options.body).to,["delivered@resend.dev"]);
    assert.match(JSON.parse(options.body).subject,/^\[TEST\]/);
    return Response.json({id:"fake_email_id"});
  };
  try {
    assert.equal((await (await worker.fetch(req(fixture()),env)).json()).result,"sent");
    assert.equal((await (await worker.fetch(req(fixture()),env)).json()).result,"already_sent");
    assert.equal(calls,1);
  }finally{globalThis.fetch=originalFetch;}
});
test("old uncertain delivery is refused; no blind resend",async()=>{
  const e=fixture(); e.data.object.id="cs_test_old";
  db.prepare("INSERT INTO confirmations VALUES (?, ?, 'pending', 0, NULL)").run("cs_test_old",Math.floor(Date.now()/1000)-24*3600);
  assert.equal((await (await worker.fetch(req(e),env)).json()).result,"review_required");
});
