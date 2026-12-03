import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAntigravityAcp } from "./antigravity-acp";

describe("guarded Gemini ACP turns", () => {
  let dir: string;
  let geminiDir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "orca-gemini-acp-")));
    geminiDir = join(dir, "profile");
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  async function fixture(body: string) {
    await writeFile(join(dir, "agy"), `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (JSON.stringify(args) !== JSON.stringify(["acp", "--gemini-dir", import.meta.dir + "/profile", "--agent", "orca", "--stdio"])) process.exit(11);
const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
const update = (sessionUpdate, text, sessionId = "native-id") => send({method:"session/update",params:{sessionId,update:{sessionUpdate,content:{type:"text",text}}}});
for await (const line of console) {
  const r = JSON.parse(line);
  if (r.method === "initialize") {
    if (Object.keys(r.params.clientCapabilities).length !== 0 || r.params.protocolVersion !== 1) process.exit(12);
    send({id:r.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
  } else if (r.method === "session/new" || r.method === "session/load") {
    if (r.params.cwd !== process.cwd() || JSON.stringify(r.params.mcpServers) !== "[]") process.exit(13);
    if (r.method === "session/load") {
      if (r.params.sessionId !== "native-id") process.exit(14);
      update("agent_message_chunk","prior answer");
      send({id:r.id,result:{}});
    } else send({id:r.id,result:{sessionId:"native-id"}});
  } else if (r.method === "session/set_config_option") {
    if (r.params.configId !== "model" || r.params.value !== "test-model" || r.params.sessionId !== "native-id") process.exit(15);
    send({id:r.id,result:{configOptions:[]}});
  } else {
    ${body}
  }
}`, { mode: 0o700 });
  }

  const run = (sessionId: string | null, text: string[], signal: AbortSignal = AbortSignal.timeout(3000)) => runAntigravityAcp({
    cwd: dir, prompt: "hello", model: "test-model", conversationId: sessionId, signal, onText: delta => text.push(delta),
  }, dir, { geminiDir, agentName: "orca", toolNames: ["bash"] });

  test("streams live answer chunks in a new or resumed session and denies native permission requests", async () => {
    await fixture(`
      if (r.method === "session/prompt") {
        if (r.params.sessionId !== "native-id" || r.params.prompt[0].text !== "hello" || r.params.prompt[0].type !== "text") process.exit(16);
        globalThis.promptId = r.id;
        update("agent_thought_chunk", "private");
        send({method:"session/request_permission",id:"native-permission",params:{sessionId:"native-id",options:[{kind:"allow_once",optionId:"approve"}]}});
      } else if (r.id === "native-permission" && r.result?.outcome?.outcome === "cancelled") {
        send({method:"fs/write_text_file",id:"native-edit",params:{sessionId:"native-id",path:"app.ts",content:"unapproved"}});
      } else if (r.id === "native-edit" && r.error?.code === -32601) {
        update("agent_message_chunk","hello");
        update("agent_message_chunk"," there");
        send({id:globalThis.promptId,result:{stopReason:"end_turn"}});
      } else process.exit(17);`);
    for (const id of [null, "native-id"]) {
      const chunks: string[] = [];
      expect(await run(id, chunks)).toEqual({ ok: true, data: { conversationId: "native-id", text: "hello there" } });
      expect(chunks).toEqual(["hello", " there"]);
    }
  });

  test("rejects cross-session output before emitting it", async () => {
    await fixture('update("agent_message_chunk","unrelated","different-session");');
    const chunks: string[] = [];
    expect((await run(null, chunks)).ok).toBe(false);
    expect(chunks).toEqual([]);
  });

  test("approves only the exact outstanding Orca tool once within this prompt", async () => {
    await fixture(`
      const call = {toolCallId:"bash-id",name:"mcp_orca_bash",kind:"other",args:{command:"printf ok"}};
      const options = [{kind:"allow_always",optionId:"forever"},{kind:"allow_once",optionId:"once"}];
      const notice = (tool,extra={}) => send({method:"session/update",params:{sessionId:"native-id",update:{sessionUpdate:"tool_call",...tool,...extra}}});
      const ask = (id,tool,sessionId="native-id") => send({method:"session/request_permission",id,params:{sessionId,toolCall:tool,options}});
      if (r.method === "session/prompt") {
        globalThis.promptId = r.id;
        notice({...call,toolCallId:"native-id",name:"run_command",title:"Run mcp_orca_bash"});
        ask("native",{...call,toolCallId:"native-id",name:"run_command",title:"Run mcp_orca_bash"});
      } else if (r.id === "native" && r.result.outcome.outcome === "cancelled") {
        notice(call);
        ask("cross",call,"wrong-session");
      } else if (r.id === "cross" && r.result.outcome.outcome === "cancelled") {
        ask("changed",{...call,args:{command:"something else"}});
      } else if (r.id === "changed" && r.result.outcome.outcome === "cancelled") {
        notice({...call,toolCallId:"second"});
        ask("valid",{...call,toolCallId:"second"});
      } else if (r.id === "valid" && r.result.outcome.optionId === "once") {
        ask("again",{...call,toolCallId:"second"});
      } else if (r.id === "again" && r.result.outcome.outcome === "cancelled") {
        update("agent_message_chunk","verified");send({id:globalThis.promptId,result:{stopReason:"end_turn"}});
      } else process.exit(20);`);
    expect((await run(null, [])).ok).toBe(true);
  });

  test("recognizes the native executor startup warning even across chunks", async () => {
    await fixture(`
      update("agent_message_chunk","⚠ failed to construct ");
      update("agent_message_chunk",'executor: failed to resolve components: unknown component: tool "call_mcp_tool" not found in registry');
      send({id:r.id,result:{stopReason:"end_turn"}});`);
    const chunks: string[] = [];
    const result = await run(null, chunks);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("could not start");
    expect(chunks).toEqual([]);
  });

  test("explains a denied native tool when Gemini ends with no text", async () => {
    await fixture(`
      if (r.method === "session/prompt") {
        globalThis.promptId = r.id;
        send({method:"session/request_permission",id:"native",params:{sessionId:"native-id",toolCall:{kind:"read",name:"read_file",toolCallId:"file"},options:[{kind:"allow_once",optionId:"allow"}]}});
      } else if (r.id === "native" && r.result.outcome.outcome === "cancelled")
        send({id:globalThis.promptId,result:{stopReason:"end_turn"}});
      else process.exit(17);`);
    expect(await run(null, [])).toEqual({ ok: false, error: "Gemini requested a tool call Orca could not approve. Retry using Orca’s tools." });
  });

  test("aborting a stalled process releases the turn", async () => {
    await fixture('if (r.method === "session/prompt") await Bun.sleep(100000);');
    expect(await run(null, [], AbortSignal.timeout(250))).toEqual({ ok: false, error: "Gemini turn was cancelled." });
  });
});
