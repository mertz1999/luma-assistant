import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunConfig } from "@luma/shared";
import { runCodexApp } from "../src/codex-app-run.js";
import type { NativeRpc, WireMessage } from "../src/native-rpc.js";
import { nativeRequests } from "../src/native-requests.js";

const config = {
  runner: "codex", workspace: "/fixture", prompt: "Implement model downloads",
  model: "fixture", reasoningEffort: "high", sandbox: "workspace-write",
  approvalPolicy: "never", planMode: false, askMode: false,
  sessionId: "main-thread", attachments: [], skills: [], agents: [],
} as RunConfig;

type StubRpc = {
  onMessage: (message: WireMessage) => void;
  sent: WireMessage[];
  closed: number;
  beforeStartReply?: (rpc: StubRpc) => void;
  initialize(): Promise<void>;
  request(method: string): Promise<WireMessage>;
  send(message: WireMessage): void;
  close(): void;
};

async function fixture(beforeStartReply?: (rpc: StubRpc) => void) {
  const rpc = stub();
  rpc.beforeStartReply = beforeStartReply;
  const events: WireMessage[] = [];
  await runCodexApp(rpc as unknown as NativeRpc, "fixture-run", config, config.prompt, [], [], event => events.push(structuredClone(event)));
  return { rpc, events };
}

function stub(): StubRpc {
  return {
    onMessage: (_message: WireMessage) => {},
    sent: [] as WireMessage[],
    closed: 0,
    beforeStartReply: undefined,
    async initialize() {},
    async request(method: string) {
      if (method === "thread/resume" || method === "thread/start") return { thread: { id: "main-thread" } };
      assert.equal(method, "turn/start");
      this.beforeStartReply?.(this);
      return { turn: { id: "main-turn" } };
    },
    send(message: WireMessage) { this.sent.push(message); },
    close() { this.closed++; },
  };
}

function notification(method: string, params: WireMessage = {}, threadId = "main-thread", turnId = "main-turn"): WireMessage {
  return { method, params: { threadId, turnId, ...params } };
}
function completed(threadId = "main-thread", turnId = "main-turn", status = "completed"): WireMessage {
  return { method: "turn/completed", params: { threadId, turn: { id: turnId, status } } };
}

test("a reviewer cannot replace the parent's reply, usage, or completion", async () => {
  const {rpc, events} = await fixture();
  const mainItem = {id:"reply",type:"agentMessage",text:"Implementation"};
  rpc.onMessage(notification("item/started",{item:mainItem}));
  for (const message of [
    notification("item/started",{item:{...mainItem,text:"Fix the buttons"}},"review-thread","review-turn"),
    notification("item/agentMessage/delta",{itemId:"reply",delta:" child text"},"review-thread","review-turn"),
    notification("item/completed",{item:{...mainItem,text:"Fix the buttons"}},"review-thread","review-turn"),
    notification("thread/tokenUsage/updated",{tokenUsage:{last:{inputTokens:999}}},"review-thread","review-turn"),
    notification("error",{willRetry:false,error:{message:"Reviewer failed"}},"review-thread","review-turn"),
    completed("review-thread","review-turn"),
    completed("review-thread","review-turn","interrupted"),
    completed("review-thread","review-turn","failed"),
  ]) rpc.onMessage(message);
  assert.equal(rpc.closed,0,"the main agent keeps working when its reviewer finishes");
  assert.equal(events.length,2);
  rpc.onMessage(notification("item/agentMessage/delta",{itemId:"reply",delta:" finished"}));
  rpc.onMessage(notification("item/completed",{item:{...mainItem,text:"Implementation finished"}}));
  rpc.onMessage(notification("thread/tokenUsage/updated",{tokenUsage:{last:{inputTokens:123,outputTokens:45,cachedInputTokens:67}}}));
  rpc.onMessage(completed());
  assert.equal(events.at(-3)?.item.text,"Implementation finished");
  assert.deepEqual(events.at(-2),{type:"turn.usage",usage:{input_tokens:123,output_tokens:45,cached_input_tokens:67}});
  assert.deepEqual(events.at(-1),{type:"turn.completed"});
  assert.equal(rpc.closed,1);
  rpc.onMessage(completed());
  assert.equal(rpc.closed,1,"terminal notifications are idempotent");
});

test("old turns and unscoped notifications cannot finish or mutate the current turn", async () => {
  const {rpc,events} = await fixture();
  rpc.onMessage(completed("main-thread","old-turn"));
  rpc.onMessage(notification("item/completed",{item:{id:"stale",type:"agentMessage",text:"Old answer"}},"main-thread","old-turn"));
  rpc.onMessage({method:"turn/completed",params:{turn:{status:"completed"}}});
  rpc.onMessage({method:"item/completed",params:{item:{id:"unscoped",type:"agentMessage",text:"Unscoped answer"}}});
  assert.equal(rpc.closed,0);
  assert.deepEqual(events,[{type:"thread.started",thread_id:"main-thread"}]);
});

test("notifications arriving before turn/start replies are replayed with the correct scope", async () => {
  const {rpc,events} = await fixture(rpc => {
    rpc.onMessage(completed("review-thread","review-turn"));
    rpc.onMessage(notification("item/completed",{item:{id:"answer",type:"agentMessage",text:"Implemented and verified"}}));
    rpc.onMessage(completed());
    assert.equal(rpc.closed,0);
  });
  assert.deepEqual(events.map(event=>event.type),["thread.started","item.completed","turn.completed"]);
  assert.equal(events[1].item.text,"Implemented and verified");
  assert.equal(rpc.closed,1);
});

test("child approvals remain answerable while only the parent can clear them", async t => {
  const {rpc} = await fixture();
  t.after(()=>nativeRequests.removeRun("fixture-run"));
  rpc.onMessage({id:42,method:"item/commandExecution/requestApproval",params:{threadId:"review-thread",turnId:"review-turn",command:"fixture-tool"}});
  const request = nativeRequests.list().find(request=>request.runId==="fixture-run");
  assert.ok(request);
  rpc.onMessage(completed("review-thread","review-turn"));
  assert.equal(nativeRequests.list().some(value=>value.id===request.id),true);
  assert.equal(nativeRequests.answer(request.id,true,{}),true);
  assert.deepEqual(rpc.sent,[{id:42,result:{decision:"accept"}}]);
  rpc.onMessage(completed());
  assert.equal(nativeRequests.list().some(value=>value.runId==="fixture-run"),false);
});

for (const [status,expected] of [["interrupted","turn.interrupted"],["failed","turn.failed"]]) {
  test(`a matching parent ${status} event still terminates the run`, async () => {
    const {rpc,events} = await fixture();
    rpc.onMessage(completed("main-thread","main-turn",status));
    assert.equal(events.at(-1)?.type,expected);
    assert.equal(rpc.closed,1);
  });
}

test("startup notification buffering stays bounded", async () => {
  const rpc=stub();
  rpc.beforeStartReply=rpc=>{
    for(let i=0;i<300;i++)rpc.onMessage(notification("item/started",{item:{id:String(i),type:"agentMessage",text:"pending"}}));
  };
  await assert.rejects(runCodexApp(rpc as unknown as NativeRpc,"fixture-run",config,config.prompt,[],[],()=>{}),/too many events/);
  assert.equal(rpc.closed,1);
});
