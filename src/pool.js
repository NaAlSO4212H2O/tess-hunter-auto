const { Worker } = require("worker_threads"), path = require("path");
// script を動かすスレッドを n 本用意し、1本につき cap 件まで同時に受け持たせる
class Pool {
  constructor(script, n, cap, timeoutMs) {
    Object.assign(this, { script, cap, timeoutMs, seq: 0, queue: [], closed: false, workers: new Map() });
    for (let i = 0; i < n; i++) this.spawn();
  }
  spawn() {
    const w = new Worker(path.join(__dirname, "thread.js"), { workerData: { script: this.script } }), jobs = new Map();
    this.workers.set(w, jobs);
    w.on("message", (m) => { const j = jobs.get(m.id); if (!j) return; clearTimeout(j.timer); jobs.delete(m.id); m.ok ? j.resolve(m) : j.reject(new Error(m.error)); this.next(); });
    w.on("error", (e) => this.drop(w, e)); w.on("exit", () => this.drop(w, new Error("スレッドが終了した")));
  }
  drop(w, e) { // 落ちた・応答しないスレッドを入れ替える
    const jobs = this.workers.get(w); if (!jobs) return;
    this.workers.delete(w); w.terminate();
    for (const j of jobs.values()) { clearTimeout(j.timer); j.reject(new Error("解析スレッドの異常: " + e.message)); }
    if (!this.closed) { this.spawn(); this.next(); }
  }
  run(msg) { return new Promise((resolve, reject) => { this.queue.push({ msg, resolve, reject }); this.next(); }); }
  next() {
    while (this.queue.length && !this.closed) {
      let w = null, n = this.cap; for (const [x, jobs] of this.workers) if (jobs.size < n) { w = x; n = jobs.size; }
      if (!w) return;
      const j = this.queue.shift(), id = ++this.seq;
      j.timer = setTimeout(() => this.drop(w, new Error("時間切れ")), this.timeoutMs);
      this.workers.get(w).set(id, j); w.postMessage({ ...j.msg, id });
    }
  }
  async close() { this.closed = true; await Promise.all([...this.workers.keys()].map((w) => w.terminate())); }
}
module.exports = { Pool };
