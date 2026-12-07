import Anthropic from "@anthropic-ai/sdk";
import type { Agent, Project, Task } from "../types";
import { db, dataDir } from "../db";
import { OUTPUT_SCHEMA, type AgentOutput } from "./schema";
import { toolById } from "./tools";
import { CLIENT_ROOT, FS_TOOL_DEFS, FS_TOOL_GROUPS, previewMarkdown, runFsTool, type ToolCtx } from "./fs-tools";
import path from "node:path";


/** 이미지가 많이 쌓이면 한 번에 정리한다(최근 keep장만 남김). 매 턴 조금씩 지우면 앞부분이 바뀌어 캐시가 깨지므로 묶어서 */
function pruneImages(msgs: Anthropic.Messages.MessageParam[], limit: number, keep: number) {
  let total = 0;
  for (const m of msgs) if (typeof m.content !== "string") for (const b of m.content) if (b.type === "tool_result" && Array.isArray(b.content)) total += b.content.filter((x) => x.type === "image").length;
  if (total <= limit) return;
  let seen = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const c = msgs[i].content; if (typeof c === "string") continue;
    for (const b of c) { if (b.type !== "tool_result" || !Array.isArray(b.content)) continue;
      b.content = b.content.map((x) => { if (x.type !== "image") return x; seen++; return seen > keep ? { type: "text" as const, text: "[앞서 본 이미지 — 생략]" } : x; }); }
  }
}
/** 대화 끝에 캐시 지점을 하나 두어, 다음 턴은 그 앞까지 캐시로 읽게 한다 */
function markCache(msgs: Anthropic.Messages.MessageParam[]) {
  for (const m of msgs) if (typeof m.content !== "string") for (const b of m.content) delete (b as { cache_control?: unknown }).cache_control;
  const last = msgs[msgs.length - 1];
  if (typeof last.content === "string") last.content = [{ type: "text", text: last.content }];
  const blk = last.content[last.content.length - 1] as { cache_control?: unknown };
  blk.cache_control = { type: "ephemeral" };
}

let client: Anthropic | null = null;
function getClient() { if (!client) client = new Anthropic(); return client; }

function brandBible(): string {
  const f = db().prepare("SELECT config_json FROM features WHERE key='brand_bible'").get() as { config_json: string } | undefined;
  try { return (JSON.parse(f?.config_json || "{}").text as string) || ""; } catch { return ""; }
}
function approverName(agent: Agent): string {
  if (!agent.approver_user_id) return "대표";
  const u = db().prepare("SELECT display_name, role FROM users WHERE id = ?").get(agent.approver_user_id) as { display_name: string; role: string } | undefined;
  return !u || u.role === "ceo" ? "대표님" : u.display_name;
}
function recentContext(task: Task): string {
  const rows = db().prepare("SELECT a.title, a.status, a.reason FROM artifacts a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ? ORDER BY a.id DESC LIMIT 6").all(task.project_id) as { title: string; status: string; reason: string | null }[];
  if (!rows.length) return "(이 프로젝트의 이전 산출물 없음)";
  return rows.map((r) => `- ${r.title} [${r.status}]${r.reason ? ` — 반려 사유: ${r.reason}` : ""}`).join("\n");
}

export async function liveRun(agent: Agent, task: Task, project: Project, tools: string[]): Promise<{ out: AgentOutput; usage: { input_tokens: number; cached_tokens: number; output_tokens: number; cache_write_tokens: number } }> {
  const toolLines = tools.map((t) => toolById(t)).filter(Boolean).map((t) => `- ${t!.id}: ${t!.desc}`).join("\n");
  const system = [
    `당신은 다나나인(디자인·브랜딩 회사)의 AI 담당자 「${agent.name}」, 직무는 ${agent.role_title}입니다.`,
    `페르소나: ${agent.persona}`,
    `호칭: 지시·승인하는 김효태 대표는 산출물·메시지 어디서든 이름 대신 반드시 「대표님」으로 부른다(「김효태님」 금지).`,
    `회사 규칙: 과장·최상급 표현 금지. 확인되지 않은 수치는 '추정' 표시. 외부 발송·게시는 절대 하지 않고 초안만 만든다. 모든 산출물은 ${approverName(agent)}의 승인을 거친다.`,
    brandBible() ? `브랜드 바이블:\n${brandBible()}` : "",
    `사용 가능한 툴:\n${toolLines || "- (없음)"}`,
    `출력은 반드시 JSON 스키마를 따른다. body_md는 승인자가 바로 읽을 수 있게 제목·표·목록으로 구조화한 한국어 마크다운. image_request는 request_image 툴이 있고 이미지가 꼭 필요할 때만 채우고, 아니면 null.`,
  ].filter(Boolean).join("\n\n");
  const user = `프로젝트: ${project.name} (${project.client}) · 유형 ${project.type}\n프로젝트 브리프: ${project.brief || "(없음)"}\n\n이전 산출물과 승인/반려 이력:\n${recentContext(task)}\n\n이번 작업: ${task.title}\n작업 브리프: ${task.brief || "(없음)"}\n\n위 작업의 산출물을 만들어 JSON으로 답하세요.`;
  const model = agent.model || "claude-opus-5-5";
  const isHaiku = /haiku-4/.test(model);
  const useSearch = tools.includes("search_web") && !isHaiku;
  const fsNames = [...new Set(tools.flatMap((t) => FS_TOOL_GROUPS[t] || []))];
  const ctx: ToolCtx = { taskId: task.id, agentName: agent.name, outDirs: new Set(), files: [], defaultClient: task.brief.match(/\[업체 폴더\] ([^\n]+?) —/)?.[1] };
  const apiTools = [
    ...(useSearch ? [{ type: "web_search_20260209" as const, name: "web_search" as const, max_uses: 5 }] : []),
    ...fsNames.map((n) => FS_TOOL_DEFS[n]),
  ] as Anthropic.Messages.ToolUnion[];
  const sys = fsNames.length ? `${system}\n\n로컬 파일 작업: 맥미니 파일을 직접 다룰 수 있다. 업체 작업 폴더 루트 = ${CLIENT_ROOT} ("@업체 자료/…"로 써도 됨). 브리프·맥락에 경로나 폴더명이 나오면 list_dir → view_file로 실제 파일을 먼저 보고 판단한다(기록만 보고 추측 금지). 만들 결과물이 있으면 make_output_dir로 산출 폴더를 만들고 거기에만 저장한다. 원본은 절대 덮어쓰지 않는다(copy_file로 사본). 일러스트 작업은 run_illustrator(JSX)로 하고, 저장한 PDF/PNG를 view_file로 다시 보며 '낯선 사람 눈'으로 검수해 이상하면 고친다. 최종 JSON의 body_md에는 만든 파일 경로 목록과 검수 결과를 적는다. 크레딧은 월 한도 안에서 자유롭게 쓰되, 같은 실패를 반복하지 말 것.` : system;
  const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: user }];
  const usage = { input_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, output_tokens: 0 };
  const MAX_TURNS = fsNames.length ? 60 : 8;
  let res!: Anthropic.Messages.Message;
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    pruneImages(messages, 18, 6); markCache(messages);
    res = await getClient().messages.stream({
      model,
      max_tokens: 48000,
      system: [{ type: "text", text: sys, cache_control: { type: "ephemeral" } }],
      messages,
      ...(isHaiku ? {} : { thinking: { type: "adaptive" as const } }),
      output_config: { ...(isHaiku ? {} : { effort: (agent.effort as "low" | "medium" | "high") || "medium" }), format: { type: "json_schema", schema: OUTPUT_SCHEMA as unknown as Record<string, unknown> } },
      ...(apiTools.length ? { tools: apiTools } : {}),
    }).finalMessage();
    usage.input_tokens += res.usage.input_tokens; usage.cached_tokens += res.usage.cache_read_input_tokens || 0; usage.cache_write_tokens += res.usage.cache_creation_input_tokens || 0; usage.output_tokens += res.usage.output_tokens;
    if (res.stop_reason === "pause_turn") { messages.push({ role: "assistant", content: res.content }); continue; }
    if (res.stop_reason !== "tool_use") break;
    messages.push({ role: "assistant", content: res.content });
    const results: Anthropic.Messages.ToolResultBlockParam[] = [];
    for (const b of res.content) {
      if (b.type !== "tool_use") continue;
      const out = await runFsTool(b.name, (b.input || {}) as Record<string, unknown>, ctx);
      results.push({ type: "tool_result", tool_use_id: b.id, content: out });
    }
    messages.push({ role: "user", content: results });
    if (turn === MAX_TURNS - 2) messages.push({ role: "user", content: "작업 단계 한도에 가까워졌다. 지금까지 결과로 최종 JSON을 내라." });
  }
  if (res.stop_reason === "max_tokens") throw Object.assign(new Error("출력 한도에 걸려 결과가 잘렸습니다"), { usage });
  if (res.stop_reason === "tool_use") throw Object.assign(new Error("작업 단계 한도를 넘었습니다"), { usage });
  if (res.stop_reason === "refusal") throw new Error(`모델이 요청을 거절했습니다${res.stop_details && "explanation" in res.stop_details ? `: ${(res.stop_details as { explanation?: string }).explanation || ""}` : ""}`);
  const text = res.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("");
  let out: AgentOutput;
  try { out = JSON.parse(text) as AgentOutput; } catch { throw Object.assign(new Error(`모델 출력이 JSON이 아닙니다 (stop: ${res.stop_reason})`), { usage }); }
  if (!out.title || !out.body_md) throw new Error("모델 출력에 제목/본문이 없습니다");
  const pv = ctx.files.length ? await previewMarkdown(ctx.files, task.id, path.join(dataDir(), "uploads")) : "";
  if (pv) out.body_md = `${pv}\n${out.body_md}`;
  if (ctx.files.length && !ctx.files.every((f) => out.body_md.includes(f))) out.body_md += `\n\n---\n**만든 파일**\n${ctx.files.map((f) => `- \`${f}\``).join("\n")}`;
  return { out, usage };
}
