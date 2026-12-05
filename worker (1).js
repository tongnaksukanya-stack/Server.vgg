// Black God Hub - เซิร์ฟเวอร์จับคู่รหัส 6 หลัก (Cloudflare Worker + Durable Object)
const CODE_TTL = 5 * 60 * 1000;      // รหัสใช้ยืนยันได้ภายใน 5 นาที
const SESSION_IDLE = 60 * 1000;      // ถ้าเกมไม่ส่งสัญญาณเกิน 60 วิ ถือว่าหลุด
const MAX_FAILS = 8;                 // กดรหัสผิดได้กี่ครั้งต่อ IP
const FAIL_WINDOW = 10 * 60 * 1000;

const json = (o, s = 200) => new Response(JSON.stringify(o), {
  status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export default {
  async fetch(req, env) {
    const id = env.HUB.idFromName("main");
    return env.HUB.get(id).fetch(req);
  },
};

export class Hub {
  constructor() { this.sessions = new Map(); this.fails = new Map(); }

  sweep() {
    const now = Date.now();
    for (const [c, s] of this.sessions) {
      const dead = s.verified ? now - s.lastSeen > SESSION_IDLE * 10 : now - s.created > CODE_TTL + 60000;
      if (dead) this.sessions.delete(c);
    }
    for (const [ip, f] of this.fails) if (now - f.t > FAIL_WINDOW) this.fails.delete(ip);
  }

  newCode() {
    for (let i = 0; i < 50; i++) {
      const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
      const code = String(n).padStart(6, "0");
      if (!this.sessions.has(code)) return code;
    }
    return null;
  }

  async fetch(req) {
    this.sweep();
    const url = new URL(req.url);
    const p = url.pathname;
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const now = Date.now();

    // เกม: ขอรหัสใหม่ (ทุกครั้งที่รันไฟล์รหัส)
    if (p === "/api/register") {
      const code = this.newCode();
      if (!code) return json({ ok: false }, 503);
      this.sessions.set(code, { created: now, verified: false, token: null, state: {}, queue: [], lastSeen: now });
      return json({ ok: true, code, expiresIn: CODE_TTL / 1000 });
    }

    // เกม: เช็กว่าเว็บยืนยันแล้วหรือยัง (ไว้เปลี่ยนข้อความในกล่องรหัส)
    if (p === "/api/status") {
      const s = this.sessions.get(url.searchParams.get("code") || "");
      return json({ ok: !!s, verified: !!(s && s.verified) });
    }

    // เกม: ดึงคำสั่งจากเว็บ
    if (p === "/api/poll") {
      const s = this.sessions.get(url.searchParams.get("code") || "");
      if (!s) return json({ ok: false });
      s.lastSeen = now;
      const commands = s.queue.splice(0);
      return json({ ok: true, commands });
    }

    // เกม: รายงานสถานะปัจจุบัน
    if (p === "/api/report") {
      const s = this.sessions.get(String(body.code || ""));
      if (!s) return json({ ok: false });
      s.lastSeen = now;
      if (body.state && typeof body.state === "object") s.state = body.state;
      return json({ ok: true });
    }

    // เว็บ: ยืนยันรหัส 6 หลัก
    if (p === "/api/verify") {
      const ip = req.headers.get("cf-connecting-ip") || "x";
      const f = this.fails.get(ip) || { n: 0, t: now };
      if (f.n >= MAX_FAILS) return json({ ok: false, error: "ลองผิดหลายครั้งเกินไป รอสักครู่แล้วลองใหม่" }, 429);
      const code = String(body.code || "");
      const s = /^\d{6}$/.test(code) ? this.sessions.get(code) : null;
      if (!s) { this.fails.set(ip, { n: f.n + 1, t: f.t }); return json({ ok: false, error: "รหัสไม่ถูกต้อง" }, 401); }
      if (!s.verified && now - s.created > CODE_TTL) {
        this.sessions.delete(code);
        return json({ ok: false, error: "รหัสหมดอายุแล้ว (เกิน 5 นาที) รันไฟล์รหัสใหม่ในเกม" }, 410);
      }
      if (s.verified) { this.fails.set(ip, { n: f.n + 1, t: f.t }); return json({ ok: false, error: "รหัสนี้ถูกใช้ยืนยันไปแล้ว" }, 409); }
      s.verified = true;
      s.token = crypto.randomUUID();
      this.fails.delete(ip);
      return json({ ok: true, token: s.token });
    }

    // เว็บ: ดูสถานะ / ส่งคำสั่ง (ต้องมี token)
    if (p === "/api/state" || p === "/api/command") {
      const token = req.headers.get("x-token") || "";
      let s = null;
      for (const v of this.sessions.values()) if (v.verified && v.token === token) s = v;
      if (!s) return json({ ok: false, error: "เซสชันหมดอายุ" }, 401);
      if (p === "/api/state") return json({ ok: true, online: now - s.lastSeen < 8000, state: s.state });
      if (typeof body.key !== "string") return json({ ok: false }, 400);
      s.queue.push({ key: body.key, value: body.value });
      if (s.queue.length > 50) s.queue.shift();
      return json({ ok: true });
    }

    return json({ ok: false }, 404);
  }
}
