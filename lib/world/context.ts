/**
 * 지시 맥락 찾기 — 대표가 "여름 한 줄 패키지 진행이 안 된다"처럼 말하면
 * 클로드 코드 메모리(프로젝트 이력·피드백)와 오피스 아카이브에서 해당 건을 찾아 담당자 브리프에 붙인다.
 * 파일 읽기만 한다. LLM 호출 없음, 비용 0.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { db } from "../db";

export interface FoundContext { key: string; title: string; client: string; text: string; sources: string[]; }
interface Mem { file: string; name: string; type: string; description: string; title: string; body: string; }

const MEM_DIR = process.env.CLAUDE_MEMORY_DIR || path.join(os.homedir(), ".claude/projects/-Users-gimhyotae/memory");
const STOP = new Set(["지금", "현재", "진행", "진행하고", "하고", "있는데", "있는", "전혀", "상황", "상황이야", "해결", "해결해", "해줘", "좀", "그냥", "너무", "계속", "이거", "그거", "저거", "우리", "같이", "관련", "작업", "디자인", "디벨롭", "디베롭", "되고", "않은", "않고", "없는", "있어", "있음", "프로젝트", "건", "PM", "pm", "전체", "모두", "팀"]);
const JOSA = /(으로|에서|에게|한테|까지|부터|이랑|하고|이야|이에요|예요|은|는|이|가|을|를|에|의|도|로|와|과|랑|야)$/;

let cache: { at: number; mems: Mem[] } | null = null;
function loadMems(): Mem[] {
  if (cache && Date.now() - cache.at < 60_000) return cache.mems;
  const mems: Mem[] = [];
  let titles = new Map<string, string>();
  try {
    const idx = fs.readFileSync(path.join(MEM_DIR, "MEMORY.md"), "utf8");
    titles = new Map([...idx.matchAll(/\[([^\]]+)\]\(([^)]+\.md)\)/g)].map((m) => [m[2], m[1]]));
  } catch { /* 색인 없음 */ }
  let files: string[] = [];
  try { files = fs.readdirSync(MEM_DIR).filter((f) => f.endsWith(".md") && f !== "MEMORY.md"); } catch { return []; }
  let evicted = 0;
  for (const f of files) {
    try {
      const fp = path.join(MEM_DIR, f);
      // iCloud에서 비워진 파일(blocks 0)을 읽으면 내려받을 때까지 서버가 멈춘다 → 건너뛰고 백그라운드로 내려받기
      const st = fs.statSync(fp) as fs.Stats & { blocks: number };
      if (st.size > 0 && st.blocks === 0) { evicted++; try { spawn("/usr/bin/brctl", ["download", fp], { detached: true, stdio: "ignore" }).unref(); } catch { /* */ } continue; }
      const raw = fs.readFileSync(fp, "utf8").normalize("NFC");
      const fm = raw.match(/^---\n([\s\S]*?)\n---\n?/);
      const head = fm ? fm[1] : "";
      const get = (k: string) => (head.match(new RegExp(`^\\s*${k}:\\s*(.*)$`, "m"))?.[1] || "").replace(/^["']|["']$/g, "").trim();
      mems.push({ file: f, name: get("name") || f.replace(/\.md$/, ""), type: get("type"), description: get("description"), title: titles.get(f) || get("name"), body: fm ? raw.slice(fm[0].length) : raw });
    } catch { /* skip */ }
  }
  if (evicted) console.warn(`[context] iCloud 미다운로드 메모리 ${evicted}개 — 내려받는 중, 다음 조회부터 반영`);
  cache = { at: Date.now(), mems };
  if (evicted) cache.at = Date.now() - 50_000; // 10초 뒤 다시 읽기
  return mems;
}

function words(body: string): string[] {
  return body.normalize("NFC").replace(/@[^\s@]+/g, " ").replace(/[^\p{L}\p{N}\s#]/gu, " ").split(/\s+/).filter(Boolean);
}
function tokens(ws: string[]): string[] {
  const out = new Set<string>();
  for (let w of ws) { w = w.replace(/^#/, ""); const s = w.replace(JOSA, ""); for (const t of [w, s]) if (t.length >= 2 && !STOP.has(t)) out.add(t); }
  return [...out];
}
/** "여름 한 줄"처럼 한 글자 낱말이 섞인 이름도 잡도록 2~4어절 구 */
function phrases(ws: string[]): string[] {
  const out: string[] = [];
  for (let n = 2; n <= 4; n++) for (let i = 0; i + n <= ws.length; i++) { const p = ws.slice(i, i + n).join(" "); if (p.replace(/\s/g, "").length >= 3) out.push(p); }
  return out;
}

function score(m: Mem, toks: string[], phs: string[]): number {
  const meta = `${m.title} ${m.description} ${m.name}`.toLowerCase();
  const body = m.body.toLowerCase();
  let s = 0;
  for (const p of phs) if (meta.includes(p.toLowerCase())) s += 6;
  for (const t of toks) { const tl = t.toLowerCase(); if (meta.includes(tl)) s += 3; else if (body.includes(tl)) s += 0.5; }
  return s;
}

/** 긴 이력은 앞(개요) + 뒤(최신 진행)만 */
function clip(text: string, head: number, tail: number) {
  const t = text.trim(); if (t.length <= head + tail + 200) return t;
  return `${t.slice(0, head)}\n\n…(중간 이력 생략)…\n\n${t.slice(-tail)}`;
}

export function findContext(body: string): FoundContext | null {
  const mems = loadMems(); if (!mems.length) return archiveOnly(body);
  const ws = words(body); const toks = tokens(ws); const phs = phrases(ws);
  if (!toks.length && !phs.length) return null;
  const ranked = mems.filter((m) => m.type !== "feedback" && m.type !== "user").map((m) => ({ m, s: score(m, toks, phs) })).filter((x) => x.s >= 6).sort((a, b) => b.s - a.s);
  if (!ranked.length) return archiveOnly(body);
  const main = ranked[0].m;
  // 같은 건의 피드백: 본문 [[링크]] + 설명에 같은 고유어(영문 대문자 이름 등)가 들어간 피드백
  const linked = new Set([...main.body.matchAll(/\[\[([^\]]+)\]\]/g)].map((x) => x[1]));
  const key = (main.title.match(/[A-Z][A-Za-z0-9]{2,}/) || [""])[0];
  const fbs = mems.filter((m) => m.type === "feedback" && (linked.has(m.name) || (key && m.description.includes(key))));
  const client = (main.title.split(/\s+/)[0] || "").replace(/[^\p{L}\p{N}]/gu, "").slice(0, 20);
  const parts = [`## ${main.title}\n${main.description}\n\n${clip(main.body, 1500, 7000)}`];
  if (fbs.length) parts.push(`## 이 건에서 대표가 준 피드백·금지 사항\n${fbs.map((f) => `### ${f.title || f.name}\n${clip(f.body, 900, 300)}`).join("\n\n")}`);
  const arch = archiveFor(client, toks);
  if (arch) parts.push(arch);
  return { key: main.name, title: main.title, client, text: parts.join("\n\n").slice(0, 14000), sources: [main.file, ...fbs.map((f) => f.file)] };
}

function archiveFor(client: string, toks: string[]): string {
  const d = db();
  const rows = d.prepare("SELECT dr.id, dr.body, dr.client, a.body_md FROM directives dr LEFT JOIN artifacts a ON a.id = dr.summary_artifact_id WHERE dr.status = 'archived' ORDER BY dr.id DESC LIMIT 40").all() as { id: number; body: string; client: string; body_md: string | null }[];
  const hit = rows.filter((r) => (client && r.client === client) || toks.some((t) => t.length >= 3 && r.body.includes(t))).slice(0, 2);
  if (!hit.length) return "";
  return `## 오피스 아카이브의 관련 기록\n${hit.map((r) => `### 아카이브 #${r.id} ${r.body}\n${clip(r.body_md || "", 1200, 400)}`).join("\n\n")}`;
}
function archiveOnly(body: string): FoundContext | null {
  const toks = tokens(words(body)); const a = archiveFor("", toks);
  return a ? { key: "archive", title: "오피스 아카이브", client: "", text: a, sources: [] } : null;
}
