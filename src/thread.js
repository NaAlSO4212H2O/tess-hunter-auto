// 拡張機能の worker.js / deepworker.js を、Node.js の worker_threads でそのまま動かすための橋渡し
const { parentPort, workerData } = require("worker_threads");
const fs = require("fs"), path = require("path"), vm = require("vm");
const dir = path.join(__dirname, "..", "engine");
const load = (f) => vm.runInThisContext(fs.readFileSync(path.join(dir, f), "utf8"), { filename: f });
globalThis.self = globalThis;
globalThis.importScripts = (...f) => f.forEach(load);
globalThis.postMessage = (m) => { if (m.progress) return; delete m.data; parentPort.postMessage(m); }; // data はグラフ用の大きな配列。ここでは使わない
load(workerData.script);
parentPort.on("message", (data) => globalThis.onmessage({ data }));
