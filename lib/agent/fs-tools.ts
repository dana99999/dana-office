/**
 * 담당자 파일 도구 — 맥미니 로컬 파일을 읽고(미리보기 포함), 정해진 산출 폴더에만 쓰고, 일러스트레이터 JSX를 실행한다.
 * 안전 규칙
 *  - 읽기: 홈 폴더 안(비밀 파일 패턴 제외)
 *  - 쓰기: `…/03.작업물/오피스_*` 폴더 또는 ~/dana-office/data/work 안만. 원본 덮어쓰기·삭제 없음
 *  - 일러스트: 한 번에 하나(직렬), save() 금지(saveAs/exportFile만), 파일 삭제·시스템 명령 금지
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const HOME = os.homedir();
export const ICLOUD_DOCS = path.join(HOME, "Library/Mobile Documents/com~apple~CloudDocs/Documents/문서 - 김효태의 Mac Studio");
export const CLIENT_ROOT = path.join(ICLOUD_DOCS, "@업체 자료");
const WORK_ROOT = path.join(HOME, "dana-office/data/work");
const SECRET = /(\/\.ssh\/|\/\.aws\/|\/\.gnupg\/|\/\.config\/|\/Keychains\/|\.env(\.|$)|password|credential|secret|token|recovery-key|\/\.claude\/settings|cookies)/i;
const PREVIEW_DIR = path.join(os.tmpdir(), "dana-office-preview");

export interface ToolCtx { taskId: number; agentName: string; outDirs: Set<string>; files: string[]; defaultClient?: string; }
type Block = { type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: "image/png" | "image/jpeg"; data: string } };

const nfc = (s: string) => s.normalize("NFC");
/** 사람이 말한 경로(~, @업체 자료/…, 상대 경로)를 실제 경로로. 한글 NFC/NFD 차이는 디렉터리를 훑어 맞춘다 */
export function resolvePath(p: string): string {
  let s = nfc(String(p || "").trim()).replace(/^["']|["']$/g, "");
  if (s.startsWith("~")) s = path.join(HOME, s.slice(1));
  else if (s.startsWith("@업체 자료")) s = path.join(ICLOUD_DOCS, s);
  else if (!path.isAbsolute(s)) s = path.join(CLIENT_ROOT, s);
  s = path.resolve(s);
  if (fs.existsSync(s)) return s;
  // 한 칸씩 내려가며 정규화 비교
  const parts = s.split(path.sep).filter(Boolean); let cur = "/";
  for (const part of parts) {
    const direct = path.join(cur, part);
    if (fs.existsSync(direct)) { cur = direct; continue; }
    let hit = ""; try { hit = fs.readdirSync(cur).find((n) => nfc(n) === nfc(part)) || ""; } catch { /* */ }
    cur = path.join(cur, hit || part);
  }
  return cur;
}
/** 없는 경로일 때: 가장 가까운 상위 폴더의 실제 이름들을 보여줘 다음 시도에서 바로 맞추게 */
function notFound(p: string): Error {
  let dir = path.dirname(p); while (dir !== "/" && !fs.existsSync(dir)) dir = path.dirname(dir);
  let names: string[] = []; try { names = fs.readdirSync(dir).filter((n) => !n.startsWith(".")).map(nfc).slice(0, 40); } catch { /* */ }
  return new Error(`없는 경로: ${p}\n가장 가까운 폴더 ${dir} 안에 있는 것: ${names.join(" | ")}`);
}
/** iCloud에서 내려받지 않은(공간 확보로 비워진) 파일이면 받아질 때까지 기다린다 */
async function ensureLocal(p: string) {
  if (!p.includes("/Mobile Documents/")) return;
  const readable = () => { try { const fd = fs.openSync(p, "r"); const b = Buffer.alloc(16); fs.readSync(fd, b, 0, 16, 0); fs.closeSync(fd); return true; } catch { return false; } };
  const st = (() => { try { return fs.statSync(p); } catch { return null; } })();
  if (st && st.isFile() && (st as fs.Stats & { blocks: number }).blocks > 0 && readable()) return;
  await run("/usr/bin/brctl", ["download", p], { timeout: 30_000 }).catch(() => {});
  for (let i = 0; i < 90; i++) { const s2 = (() => { try { return fs.statSync(p); } catch { return null; } })(); if (s2 && (s2 as fs.Stats & { blocks: number }).blocks > 0 && readable()) return; await new Promise((r) => setTimeout(r, 1000)); }
  throw new Error(`iCloud에서 파일을 내려받지 못함(90초): ${p}`);
}
function canRead(p: string) { return nfc(p).startsWith(HOME + "/") && !SECRET.test(p); }
function canWrite(p: string, ctx: ToolCtx) {
  const n = nfc(path.resolve(p));
  if (n.startsWith(WORK_ROOT + "/")) return true;
  return [...ctx.outDirs].some((d) => n === d || n.startsWith(d + "/"));
}
const stamp = () => { const d = new Date(Date.now() + 9 * 3600e3); return `${String(d.getUTCFullYear()).slice(2)}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`; };

/* ── 도구 정의 (Anthropic tool schema) ─────────────────────── */
export const FS_TOOL_DEFS = {
  list_dir: { name: "list_dir", description: "폴더 안 파일·하위 폴더 목록(이름·크기·수정일). 경로는 절대경로, ~, '@업체 자료/…', 또는 업체 폴더 기준 상대경로('15.INYUL_여름한줄/03.작업물').", input_schema: { type: "object", properties: { path: { type: "string" }, depth: { type: "integer", description: "1~3, 기본 1" } }, required: ["path"] } },
  read_text: { name: "read_text", description: "텍스트 파일 읽기(jsx·py·md·json·svg·csv 등, 최대 120KB). 기존 생성기·설정을 이어 쓸 때.", input_schema: { type: "object", properties: { path: { type: "string" }, offset: { type: "integer" }, length: { type: "integer" } }, required: ["path"] } },
  view_file: { name: "view_file", description: "이미지·PDF·AI 파일을 눈으로 본다(PNG 미리보기로 변환). PDF는 page로 쪽 지정. 시안 검수·레퍼런스 확인용.", input_schema: { type: "object", properties: { path: { type: "string" }, page: { type: "integer" }, size: { type: "integer", description: "긴 변 px, 기본 1400, 최대 1800" } }, required: ["path"] } },
  make_output_dir: { name: "make_output_dir", description: "산출 폴더를 만든다. client_folder(예: '15.INYUL_여름한줄')를 주면 그 업체의 03.작업물/오피스_날짜_담당자_작업번호 폴더를, 없으면 오피스 작업 폴더를 만든다. 파일 쓰기·일러스트 저장은 이 폴더 안에서만 가능.", input_schema: { type: "object", properties: { client_folder: { type: "string" }, label: { type: "string", description: "폴더 이름 끝에 붙일 짧은 설명" } } } },
  write_text: { name: "write_text", description: "산출 폴더 안에 텍스트 파일(jsx·svg·md·json 등)을 쓴다.", input_schema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  copy_file: { name: "copy_file", description: "원본 파일(ai·psd·이미지 등)을 산출 폴더로 복사한다. 원본을 고치지 않고 사본으로 작업할 때.", input_schema: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } }, required: ["from", "to"] } },
  run_illustrator: { name: "run_illustrator", description: "맥미니 Adobe Illustrator에서 ExtendScript(JSX)를 실행한다. 스크립트 앞에 OUT_DIR(산출 폴더 경로 문자열) 변수가 자동으로 붙는다. 저장은 saveAs/exportFile로 OUT_DIR 안에만. doc.save() 금지(원본 보호), 파일 삭제·system 호출 금지. BridgeTalk(포토샵 호출)·$.sleep 대기 루프 금지 — 일러스트가 응답 없음으로 멈춤. 래스터 색은 일러스트 안에서 색상 오버레이+블렌드 모드로 맞출 것. 무거운 작업은 여러 번에 나눠 실행. 기존 라이브러리는 #include \"절대경로\"로 불러올 수 있다. 끝에 문자열을 반환식으로 두면 결과로 돌려받는다. 열었던 문서는 닫을 것.", input_schema: { type: "object", properties: { out_dir: { type: "string", description: "make_output_dir로 만든 폴더" }, script: { type: "string" }, timeout_sec: { type: "integer", description: "기본 300" } }, required: ["out_dir", "script"] } },
} as const;
export const FS_TOOL_GROUPS: Record<string, (keyof typeof FS_TOOL_DEFS)[]> = {
  read_files: ["list_dir", "read_text", "view_file"],
  write_files: ["make_output_dir", "write_text", "copy_file"],
  run_illustrator: ["run_illustrator"],
};

/* ── 실행 ─────────────────────────────────────────────────── */
export async function runFsTool(name: string, input: Record<string, unknown>, ctx: ToolCtx): Promise<Block[]> {
  try {
    switch (name) {
      case "list_dir": return [{ type: "text", text: listDir(input) }];
      case "read_text": await ensureLocal(resolvePath(String(input.path))); return [{ type: "text", text: readText(input) }];
      case "view_file": return await viewFile(input);
      case "make_output_dir": return [{ type: "text", text: makeOutDir(input, ctx) }];
      case "write_text": return [{ type: "text", text: writeText(input, ctx) }];
      case "copy_file": return [{ type: "text", text: await copyFile(input, ctx) }];
      case "run_illustrator": return [{ type: "text", text: await runIllustrator(input, ctx) }];
    }
    return [{ type: "text", text: `알 수 없는 도구 ${name}` }];
  } catch (e) { return [{ type: "text", text: `오류: ${(e as Error).message}` }]; }
}

function listDir(i: Record<string, unknown>) {
  const p = resolvePath(String(i.path)); if (!canRead(p)) throw new Error("읽을 수 없는 경로");
  if (!fs.existsSync(p)) throw notFound(p);
  const depth = Math.min(3, Math.max(1, Number(i.depth) || 1)); const out: string[] = [`[폴더] ${p}`]; let n = 0;
  const walk = (dir: string, lv: number) => {
    let names: string[] = []; try { names = fs.readdirSync(dir).filter((x) => !x.startsWith(".")).sort(); } catch { return; }
    for (const name of names) {
      if (n++ > 400) { out.push("  …(400개 넘음, 생략)"); return; }
      const f = path.join(dir, name); let st: fs.Stats; try { st = fs.statSync(f); } catch { continue; }
      const pad = "  ".repeat(lv);
      out.push(st.isDirectory() ? `${pad}${nfc(name)}/` : `${pad}${nfc(name)}  (${(st.size / 1024).toFixed(0)}KB, ${st.mtime.toISOString().slice(0, 16).replace("T", " ")})`);
      if (st.isDirectory() && lv < depth) walk(f, lv + 1);
    }
  };
  walk(p, 1); return out.join("\n");
}
function readText(i: Record<string, unknown>) {
  const p = resolvePath(String(i.path)); if (!canRead(p)) throw new Error("읽을 수 없는 경로");
  if (!fs.existsSync(p)) throw notFound(p);
  const buf = fs.readFileSync(p); const off = Math.max(0, Number(i.offset) || 0); const len = Math.min(120_000, Number(i.length) || 120_000);
  const t = buf.subarray(off, off + len).toString("utf8");
  return `${p} (${buf.length} bytes${buf.length > off + len ? `, ${off}~${off + len}만 표시 — offset으로 이어 읽기` : ""})\n\n${t}`;
}
async function viewFile(i: Record<string, unknown>): Promise<Block[]> {
  const p = resolvePath(String(i.path)); if (!canRead(p)) throw new Error("읽을 수 없는 경로");
  if (!fs.existsSync(p)) throw notFound(p);
  await ensureLocal(p);
  const size = Math.min(1800, Math.max(400, Number(i.size) || 1400)); const ext = path.extname(p).toLowerCase();
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  const out = path.join(PREVIEW_DIR, `v_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.png`);
  if ([".pdf", ".ai"].includes(ext)) {
    const page = Math.max(1, Number(i.page) || 1); const base = out.replace(/\.png$/, "");
    try { await run("/opt/homebrew/bin/pdftoppm", ["-png", "-f", String(page), "-l", String(page), "-scale-to", String(size), "-singlefile", p, base], { timeout: 60_000 }); }
    catch { const td = path.join(PREVIEW_DIR, `ql_${Date.now()}`); fs.mkdirSync(td); await run("/usr/bin/qlmanage", ["-t", "-s", String(size), "-o", td, p], { timeout: 60_000 }); const f = fs.readdirSync(td)[0]; if (!f) throw new Error("미리보기 변환 실패"); fs.renameSync(path.join(td, f), out); }
  } else if ([".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".gif", ".heic", ".psd", ".bmp"].includes(ext)) {
    await run("/opt/homebrew/bin/magick", [`${p}${ext === ".psd" || ext === ".tif" || ext === ".tiff" ? "[0]" : ""}`, "-colorspace", "sRGB", "-resize", `${size}x${size}>`, out], { timeout: 60_000 });
  } else if (ext === ".svg") {
    await run("/opt/homebrew/bin/magick", ["-density", "150", p, "-resize", `${size}x${size}>`, out], { timeout: 60_000 });
  } else throw new Error(`미리보기 지원 안 함: ${ext} (텍스트면 read_text)`);
  if (!fs.existsSync(out)) throw new Error("미리보기 생성 실패");
  const data = fs.readFileSync(out).toString("base64"); fs.rmSync(out, { force: true });
  return [{ type: "text", text: `${p}${i.page ? ` (p.${i.page})` : ""}` }, { type: "image", source: { type: "base64", media_type: "image/png", data } }];
}
function makeOutDir(i: Record<string, unknown>, ctx: ToolCtx) {
  const label = String(i.label || "").replace(/[\/:*?"<>|]/g, "").trim().slice(0, 30);
  const name = `오피스_${stamp()}_${ctx.agentName}_${ctx.taskId}${label ? "_" + label : ""}`;
  let dir: string;
  const clientFolder = i.client_folder || ctx.defaultClient;
  if (clientFolder) {
    const cf = resolvePath(String(clientFolder));
    if (!nfc(cf).startsWith(nfc(CLIENT_ROOT) + "/") || !fs.existsSync(cf)) throw new Error(`업체 폴더를 못 찾음: ${cf} (list_dir '@업체 자료'로 이름 확인)`);
    const top = path.join(CLIENT_ROOT, path.relative(CLIENT_ROOT, cf).split(path.sep)[0]);
    let work = path.join(top, "03.작업물");
    if (!fs.existsSync(work)) { const alt = fs.readdirSync(top).find((n) => nfc(n).startsWith("03")); work = alt ? path.join(top, alt) : work; }
    dir = path.join(work, name);
  } else dir = path.join(WORK_ROOT, name);
  fs.mkdirSync(dir, { recursive: true }); ctx.outDirs.add(nfc(dir));
  return `산출 폴더: ${dir}`;
}
function writeText(i: Record<string, unknown>, ctx: ToolCtx) {
  const p = resolvePath(String(i.path)); if (!canWrite(p, ctx)) throw new Error("산출 폴더(make_output_dir) 안에만 쓸 수 있음");
  if (fs.existsSync(p) && !ctx.files.includes(p)) throw new Error("기존 파일 덮어쓰기 금지 — 다른 이름으로");
  fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, String(i.content ?? "")); if (!ctx.files.includes(p)) ctx.files.push(p);
  return `저장: ${p}`;
}
async function copyFile(i: Record<string, unknown>, ctx: ToolCtx) {
  const from = resolvePath(String(i.from)); const to = resolvePath(String(i.to));
  if (!canRead(from)) throw new Error("읽을 수 없는 원본"); if (!canWrite(to, ctx)) throw new Error("산출 폴더 안으로만 복사 가능");
  if (fs.existsSync(to)) throw new Error("이미 있는 파일");
  await ensureLocal(from);
  fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); ctx.files.push(to);
  return `복사: ${from} → ${to}`;
}

const BANNED_JSX: [RegExp, string][] = [
  [/\.\s*remove\s*\(/, "파일·폴더 삭제(.remove) 금지"], [/\.\s*rename\s*\(/, "이름 바꾸기 금지"], [/system\s*\.\s*callSystem|app\s*\.\s*system|\.execute\s*\(/, "시스템 명령 금지"],
  [/BridgeTalk/, "BridgeTalk(포토샵 등 다른 앱 호출) 금지 — 일러스트가 응답 없음으로 멈춘다. 래스터 색 보정은 일러스트 안에서(색상 오버레이 사각형+블렌드 모드·불투명도, 클리핑 마스크) 하거나 이미 있는 이미지를 그대로 쓸 것"],
  [/while\s*\([^)]*\)\s*\{?[^}]{0,200}\$\.sleep/, "대기 루프($.sleep) 금지 — 일러스트가 멈춘다"],
  [/\.\s*save\s*\(\s*\)/, "doc.save() 금지 — saveAs(new File(OUT_DIR + '/이름.ai'))로"], [/app\s*\.\s*quit/, "앱 종료 금지"],
];
let illoQueue: Promise<unknown> = Promise.resolve();
async function runIllustrator(i: Record<string, unknown>, ctx: ToolCtx): Promise<string> {
  const outDir = resolvePath(String(i.out_dir)); if (!canWrite(outDir, ctx)) throw new Error("out_dir는 make_output_dir로 만든 폴더여야 함");
  const script = String(i.script || ""); for (const [re, why] of BANNED_JSX) if (re.test(script)) throw new Error(why);
  // $.evalFile / #include 로 불러오는 산출 폴더의 jsx도 같은 규칙으로 검사(우회 방지)
  if (/evalFile|#include/.test(script)) for (const n of fs.readdirSync(outDir).filter((x) => /\.jsx$/i.test(x))) {
    let src = ""; try { src = fs.readFileSync(path.join(outDir, n), "utf8"); } catch { continue; }
    for (const [re, why] of BANNED_JSX) if (re.test(src)) throw new Error(`${n}: ${why}`);
  }
  // 쓰기 대상 경로 문자열 점검: OUT_DIR 밖 절대경로로 saveAs/exportFile/open("w") 금지
  for (const m of script.matchAll(/new\s+File\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    const fp = resolvePath(m[1]); const near = script.slice(Math.max(0, (m.index || 0) - 80), (m.index || 0) + 200);
    if (/saveAs|exportFile|\.open\s*\(\s*["'][wa]/.test(near) && !canWrite(fp, ctx)) throw new Error(`OUT_DIR 밖에 저장하려 함: ${fp}`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const before = new Set(fs.readdirSync(outDir));
  const file = path.join(outDir, `_run_${Date.now()}.jsx`);
  fs.writeFileSync(file, `#target illustrator\nvar OUT_DIR = ${JSON.stringify(outDir)};\napp.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;\n${script}\n`);
  const timeout = Math.min(1800, Math.max(30, Number(i.timeout_sec) || 300));
  const job = illoQueue.then(async () => {
    await run("/usr/bin/open", ["-a", "/Applications/Adobe Illustrator 2027/Adobe Illustrator.app"]).catch(() => {});
    await new Promise((r) => setTimeout(r, 800));
    const r = await run("/usr/bin/osascript", ["-e", `with timeout of ${timeout} seconds`, "-e", `tell application "Adobe Illustrator" to do javascript file (POSIX file ${JSON.stringify(file)})`, "-e", "end timeout"], { timeout: (timeout + 30) * 1000, maxBuffer: 4 << 20 });
    return (r.stdout || "").trim();
  });
  illoQueue = job.catch(() => {});
  let res = ""; try { res = await job; } catch (e) { const err = e as { stderr?: string; message: string }; res = `실행 오류: ${(err.stderr || err.message).slice(0, 2000)}`; }
  fs.rmSync(file, { force: true }); // 실행용 임시 스크립트는 남기지 않는다
  const made = fs.readdirSync(outDir).filter((n) => !before.has(n) && !n.startsWith("_run_")).map((n) => path.join(outDir, n));
  for (const f of made) if (!ctx.files.includes(f)) ctx.files.push(f);
  return `${res || "(반환값 없음)"}\n새로 생긴 파일: ${made.length ? made.map((f) => path.basename(f)).join(", ") : "없음"}`;
}

/** 지시 문장·맥락으로 업체 폴더(@업체 자료/NN.이름)를 찾는다 */
export function findClientFolder(texts: string[]): string {
  let dirs: string[] = []; try { dirs = fs.readdirSync(CLIENT_ROOT).filter((n) => !n.startsWith(".")).map(nfc); } catch { return ""; }
  const hay = nfc(texts.filter(Boolean).join(" "));
  // 1) 폴더 이름이 그대로 언급됨  2) 폴더 이름의 고유어(번호 뒤 첫 덩어리)가 언급됨
  const direct = dirs.find((d) => hay.includes(d)); if (direct) return direct;
  let best = "", bestLen = 0;
  for (const d of dirs) {
    const core = d.replace(/^\d+[._\s-]*/, ""); const parts = core.split(/[_\s]+/).filter((x) => x.length >= 2);
    for (const p of parts) if (hay.includes(p) && p.length > bestLen) { best = d; bestLen = p.length; }
  }
  return bestLen >= 2 ? best : "";
}

/** 만든 파일 중 시안 이미지를 승인 큐에서 보이게 uploads로 미리보기 복사 → 마크다운 이미지 줄 */
export async function previewMarkdown(files: string[], taskId: number, uploadsDir: string): Promise<string> {
  const imgs = files.filter((f) => /\.(png|jpe?g)$/i.test(f) && fs.existsSync(f));
  const named = imgs.filter((f) => !path.basename(f).startsWith("_"));
  let pick = [...named, ...imgs.filter((f) => !named.includes(f))].slice(0, 6);
  if (!pick.length) { const doc = files.find((f) => /\.(pdf|ai)$/i.test(f) && fs.existsSync(f)); if (doc) pick = [doc]; }
  if (!pick.length) return "";
  fs.mkdirSync(uploadsDir, { recursive: true }); const lines: string[] = [];
  for (const [i, f] of pick.entries()) {
    const name = `t${taskId}-${i}-${Math.random().toString(36).slice(2, 8)}.png`; const out = path.join(uploadsDir, name);
    try {
      if (/\.(pdf|ai)$/i.test(f)) await run("/opt/homebrew/bin/pdftoppm", ["-png", "-f", "1", "-l", "1", "-scale-to", "1600", "-singlefile", f, out.replace(/\.png$/, "")], { timeout: 60_000 });
      else await run("/opt/homebrew/bin/magick", [f, "-colorspace", "sRGB", "-resize", "1600x1600>", out], { timeout: 60_000 });
      if (fs.existsSync(out)) lines.push(`![${nfc(path.basename(f))}](/api/files/${name})`);
    } catch { /* 미리보기 실패는 건너뜀 */ }
  }
  return lines.length ? `## 시안 미리보기\n${lines.join("\n")}\n` : "";
}
