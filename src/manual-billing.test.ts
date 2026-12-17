import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppConfig } from "./config.js";
import { handleBillingRequest } from "./billing.js";

test("manual billing fails closed when license engine disabled; never requests a provider", async (t) => {
  const old=process.env.MBWAY_LICENSE_ENGINE_V2;
  process.env.MBWAY_LICENSE_ENGINE_V2="false";
  t.after(()=>{if(old===undefined) delete process.env.MBWAY_LICENSE_ENGINE_V2;else process.env.MBWAY_LICENSE_ENGINE_V2=old;});
  t.mock.method(globalThis,"fetch",async()=>{throw new Error("Unexpected network call");});
  for(const [method,path,status] of [
    ["POST","/api/billing/checkout",503],
    ["POST","/api/admin/billing/confirm-manual",503],
    ["GET","/api/billing/rails",200],
  ] as const){
    let actual=0;let body="";
    const req={method,headers:{}} as IncomingMessage;
    const res={writeHead(n:number){actual=n;return this;},end(s:string){body=s;return this;}} as unknown as ServerResponse;
    assert.equal(await handleBillingRequest(req,res,{} as AppConfig,new URL(path,"https://example.test")),true);
    assert.equal(actual,status);
    if(method==="GET") assert.deepEqual(JSON.parse(body),{data:[]});
  }
});
