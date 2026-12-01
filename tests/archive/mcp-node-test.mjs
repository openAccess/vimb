#!/usr/bin/env node
// Drives vimb --mcp from Node, as Claude Code, Claude Desktop, Gemini CLI and
// other Node hosts launch MCP servers: Node gives a child's stdin and stdout as
// Unix socket pairs, not pipes, unlike Python's subprocess (mcp-test.py).
// Archives a page of the test site (tests/archive/site, served on
// 127.0.0.1:9445) and saves it, speaking JSON-RPC itself: nothing to install.
//
//     node tests/archive/mcp-node-test.mjs [path/to/vimb]
//
// vimb needs a display (DISPLAY, or WAYLAND_DISPLAY); set XDG_CONFIG_HOME,
// XDG_DATA_HOME and XDG_CACHE_HOME to keep it off your own profile. Exits 0 if
// all is well, else 1.

import { spawn } from "node:child_process";
import { existsSync, readlinkSync } from "node:fs";
import { createInterface } from "node:readline";

const VIMB = process.argv[2] || "src/vimb";
const SITE = process.env.VIMB_TEST_SITE || "http://127.0.0.1:9445/crawl/";
const PASSED = ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME",
                "XDG_DATA_HOME", "XDG_CACHE_HOME", "HOME", "LANG"];
const failures = [];

function check(what, ok, detail = "") {
    console.log((ok ? "ok   " : "FAIL ") + what + (detail ? `: ${detail}` : ""));
    if (!ok) failures.push(what);
}

const env = Object.fromEntries(PASSED.filter(k => k in process.env).map(k => [k, process.env[k]]));
const vimb = spawn(VIMB, ["--mcp", "--window-size", "1280x900"], {env, stdio: ["pipe", "pipe", "pipe"]});
let stderr = "";
vimb.stderr.on("data", d => { stderr += d; });

const waiting = new Map();
let next = 1;
createInterface({input: vimb.stdout}).on("line", line => {
    let message;
    try {
        message = JSON.parse(line);
    } catch {
        check("vimb writes only JSON-RPC to stdout", false, line.slice(0, 200));
        return;
    }
    const w = waiting.get(message.id);
    if (w) {
        waiting.delete(message.id);
        message.error ? w.reject(new Error(message.error.message)) : w.resolve(message.result);
    }
});
const exited = new Promise(resolve => vimb.on("exit", code => resolve(code)));

function send(message) {
    vimb.stdin.write(JSON.stringify(message) + "\n");
}

function call(method, params = {}) {
    const id = next++;
    send({jsonrpc: "2.0", id, method, params});
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${method}: no answer in 60 s`)), 60000);
        waiting.set(id, {
            resolve: r => { clearTimeout(timer); resolve(r); },
            reject: e => { clearTimeout(timer); reject(e); },
        });
    });
}

async function tool(name, args = {}) {
    const result = await call("tools/call", {name, arguments: args});
    if (result.isError) throw new Error(`${name}: ${result.content?.[0]?.text}`);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
}

async function main() {
    if (process.platform === "linux") {
        const kinds = [0, 1].map(fd => readlinkSync(`/proc/${vimb.pid}/fd/${fd}`));
        check("vimb's stdin and stdout are sockets, as Node hosts give them",
              kinds.every(k => k.startsWith("socket:")), kinds.join(", "));
    }
    const init = await call("initialize", {protocolVersion: "2025-06-18", capabilities: {},
                                           clientInfo: {name: "mcp-node-test", version: "1"}});
    check("initialize", init.serverInfo?.name === "vimb" && init.protocolVersion === "2025-06-18",
          JSON.stringify(init.serverInfo));
    send({jsonrpc: "2.0", method: "notifications/initialized"});

    const tools = (await call("tools/list")).tools.map(t => t.name);
    check("tools listed", tools.includes("open_page") && tools.includes("start_archive"),
          tools.sort().join(", "));

    const archive = await tool("start_archive", {name: "mcp node test", allow_internal: true});
    check("start_archive", archive.state === "recording", JSON.stringify(archive));
    const page = await tool("open_page", {url: SITE + "index.html", archive: archive.archive});
    check("open_page", page.status === 200 && page.title === "Crawl index", JSON.stringify(page));
    const text = await tool("read_page", {tab: page.tab});
    check("read_page", text.text.includes("Crawl test"), JSON.stringify(text.text.slice(0, 40)));
    const saved = await tool("stop_archive", {archive: archive.archive});
    check("stop_archive", saved.saved?.endsWith(".wacz") && existsSync(saved.saved), saved.saved);

    vimb.stdin.end();               // a host going away: vimb saves and quits
    const code = await Promise.race([exited, new Promise(r => setTimeout(() => r("still running"), 20000))]);
    check("vimb quits when its stdin closes", code === 0, String(code));
}

try {
    await main();
} catch (e) {
    check("the run", false, e.message);
    vimb.kill();
}
if (failures.length) console.log(stderr.split("\n").filter(l => !/style file|DRI3|vulkan/.test(l)).slice(-20).join("\n"));
console.log(failures.length ? `${failures.length} failed: ${failures.join(", ")}` : "all ok");
process.exit(failures.length ? 1 : 0);
