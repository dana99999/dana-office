/**
 * 전체 지시(브로드캐스트) — 사람이 특정 담당자를 부르지 않고 업무를 말하면
 * PM이 접수 → 관련 담당자들이 각자 역할을 선언하고 작업에 들어감 → 모두 끝나면 PM이 종합 정리 → 아카이브.
 * 역할 선언·접수 문장은 저장된 템플릿(LLM 호출 없음). 실제 산출물은 기존 runQueuedTask 경로(mock/live)로만 만들어진다.
 */
import { db } from "../db";
import type { Agent, Artifact, Project, Task, User } from "../types";
import { callName } from "../types";
import { findContext, type FoundContext } from "./context";
import { findClientFolder } from "../agent/fs-tools";

export interface DirectiveRow { id: number; source: string; client: string; body: string; requester_id: number | null; requester_name: string; project_id: number; member_task_ids: string; summary_task_id: number | null; summary_artifact_id: number | null; status: "open" | "summarizing" | "archived"; created_at: string; archived_at: string | null; }
export interface WorldPort { say(kind: "agent" | "human" | "system", id: number, name: string, body: string): void; summon(agentId: number): void; notifyTasksChanged(): void; }

export const PM_SLUG = "mugyeol";
const BROADCAST_RE = /^\s*@(전체|모두|팀|all|team)\b/i;
// 멘션 없이 말해도 업무로 보는 표현 (잡담 비용 0을 지키려고 명령·필요·문제 해결 표현만)
const TASK_HINT = /(해\s?줘|해\s?주세요|해\s?주라|해\s?봐|부탁(해|드려|합니다)|만들어|작성해|준비해|정리해|기획해|제작해|조사해|분석해|검토해|설계해|뽑아|잡아|짜\s?줘|짜\s?봐|올려\s?줘|시작해|진행해|착수|해결해|해결\s?좀|고쳐|살려|수습해|디[벨베]롭해|개선해|손\s?봐|챙겨|확인해|점검해|살펴|봐\s?줘|알아봐|찾아\s?(줘|봐|와)|바꿔|수정해|다시\s?해|짜야|해야\s?(돼|되|해|함|됨|할)|만들어야|필요해|필요함|해\s?줄래|해\s?볼래|어떻게\s?(하|해|할)|방법\s?(좀|있)|하자\b)/;
/** 담당자를 직접 불렀을 때만 쓰는 느슨한 판정 — 문장 끝 "~해." "~해라" "~하세요" 같은 명령형 */
const SOFT_HINT = /(해|해라|하세요|해요|하자|해봐|해줘|줘|줘요|줄래|할래|돼\?|될까\??|어때\??|가능\??|가능해\??|있어\??)\s*[.!?~ㅠㅜ]*\s*$/;
const SMALLTALK = /^\s*(안녕|하이|ㅎㅇ|hi|hello|고마워|고맙|감사|수고|ㅋ+|ㅎ+|굿|좋아|좋네|오케이|ok|ㅇㅋ|넵|네|응|그래)[\s.!~ㅋㅎ]*$/i;
/** 진행이 막혔다는 말 — PM이 진단·돌파 모드로 편성한다 */
const PROBLEM_RE = /(안\s?되|안\s?돼|안\s?나와|못\s?하|못\s?나|막혀|막힌|막혔|진전|진척.*없|디[벨베]롭.*(안|못|않)|(안|않).*디[벨베]롭|전혀|해결|문제|답답|엉망|별로|산으로|정체|제자리|멈춰|꼬였|미치겠|반려)/;
/** 특정 담당자 멘션이 없고 업무 지시로 읽히면 전체 지시로 본다 */
export function isBroadcast(body: string): boolean {
  if (BROADCAST_RE.test(body)) return true;
  if (/@[^\s@]+/.test(body)) return false;
  return body.trim().length >= 8 && TASK_HINT.test(body); // 업무 표현이 없으면 잡담으로 본다 (비용 0)
}
/** 업무 지시로 읽히는 문장인가 */
export function looksLikeTask(body: string): boolean { return body.trim().length >= 6 && TASK_HINT.test(body); }
/** 담당자를 직접 불렀을 때 — 명령형 끝맺음이나 문제 상황이면 업무로 본다. pm=true면 인사·맞장구만 아니면 전부 접수 */
export function looksLikeMentionTask(body: string, pm = false): boolean {
  const t = body.replace(/@[^\s@]+/g, " ").replace(/\s+/g, " ").trim();
  if (t.length < 4 || SMALLTALK.test(t)) return false;
  if (TASK_HINT.test(t) || PROBLEM_RE.test(t) || SOFT_HINT.test(t)) return true;
  return pm && t.length >= 8;
}
export function isProblem(body: string): boolean { return PROBLEM_RE.test(body); }
export function stripBroadcast(body: string) { return body.replace(BROADCAST_RE, "").trim(); }

const RULES: [RegExp, string][] = [
  [/디자인|시안|무드보드|컨셉|비주얼|아트|브랜드 방향|BI|CI|로고|리브랜딩/i, "sora"],
  [/상세페이지|레이아웃|배너|썸네일|카드뉴스|패키지|이미지|SNS|인스타|비주얼 제작/i, "dodam"],
  [/카피|문구|네이밍|슬로건|톤앤매너|헤드라인|문안|소개글|메시지/i, "yeoul"],
  [/광고|퍼포먼스|ROAS|CPA|예산|메타|소재 테스트|성과|전환/i, "haram"],
  [/시딩|인플루언서|해외|글로벌|아웃리치|틱톡|유튜버|크리에이터|북미|일본/i, "sia"],
  [/조사|리서치|경쟁사|트렌드|사례|레퍼런스|분석|인사이트|시장|벤치마킹/i, "naru"],
  [/제안서|견적|영업|세일즈|리드|미팅|피칭|계약|수주/i, "hangyeol"],
  [/CS|문의|응대|온보딩|킥오프|고객 리포트|보고서|고객|클라이언트 공유/i, "onyu"],
];
const DEFAULT_TEAM = ["naru", "sora", "yeoul"];
const MAX_MEMBERS = 4;

/** 역할 선언 문장 + 작업 제목 접미 (템플릿, 비용 0) */
const ROLE: Record<string, { claim: (d: string) => string; suffix: string; brief: (d: string) => string }> = {
  sora: { claim: () => "컨셉 방향은 제가 잡겠습니다. 키워드·컬러·레퍼런스 유형으로 3안 정리해 올릴게요.", suffix: "컨셉 방향", brief: (d) => `전체 지시 「${d}」에 대한 아트 디렉션. 방향 3안, 각 안마다 키워드 3개·컬러·레퍼런스 유형. 추천안 1개 명시.` },
  dodam: { claim: () => "작업 폴더 실제 파일부터 열어 보고, 일러스트 파일로 바로 만들어 올리겠습니다.", suffix: "디자인 시안 (파일)", brief: (d) => `지시 「${d}」의 디자인 결과물을 실제 파일로 만든다. 경로·업체 폴더가 나오면 list_dir·view_file로 실제 파일을 먼저 보고, make_output_dir → (원본은 copy_file 사본) → run_illustrator로 ai·pdf·png 저장 → view_file로 다시 보며 검수·수정. body_md에 설계 근거, 면별 스펙, 만든 파일 경로, 자체 검수 결과.` },
  yeoul: { claim: () => "카피는 제가요. 톤앤매너 정리하고 후보 문안 뽑겠습니다. 네이밍이 섞이면 상표 검색 키워드도 붙일게요.", suffix: "카피 · 톤앤매너", brief: (d) => `전체 지시 「${d}」의 카피. 톤앤매너 3줄 + 헤드/서브 카피 후보. 네이밍이면 한/영 병기와 상표 검색 키워드 포함. 과장·최상급 금지.` },
  haram: { claim: () => "성과 쪽은 제가 봅니다. 채널·예산·소재 테스트 설계안으로 정리하겠습니다.", suffix: "퍼포먼스 설계", brief: (d) => `전체 지시 「${d}」의 퍼포먼스 마케팅 설계. 채널 조합, 예산 배분안, 소재 테스트 매트릭스, 핵심 지표. 숫자는 근거 표시.` },
  sia: { claim: () => "해외 시딩 후보 리스트와 아웃리치 초안은 제가 준비합니다. 발송은 승인 뒤에요.", suffix: "시딩 후보 · 아웃리치", brief: (d) => `전체 지시 「${d}」에 맞는 해외 인플루언서 후보 리스트(플랫폼·팔로워·참여율·적합 이유)와 아웃리치 메일 초안. 발송 금지, 초안만.` },
  naru: { claim: () => "리서치는 제가 맡겠습니다. 경쟁사·사례·트렌드 브리프로 정리하고 출처를 표시해 올릴게요.", suffix: "리서치 브리프", brief: (d) => `전체 지시 「${d}」를 위한 리서치 브리프. 경쟁사·사례·트렌드 5건, 시사점 3줄. 출처 명시, 미확인 수치는 '추정'.` },
  hangyeol: { claim: () => "제안·견적 레인지는 제가 잡겠습니다. 팔로업 시퀀스도 함께 붙일게요.", suffix: "제안 · 견적 레인지", brief: (d) => `전체 지시 「${d}」의 제안 개요와 견적 레인지, 팔로업 시퀀스. 확정 금액은 대표 승인 후.` },
  onyu: { claim: () => "광고주 커뮤니케이션 초안과 킥오프 문서는 제가 정리하겠습니다.", suffix: "광고주 커뮤니케이션", brief: (d) => `전체 지시 「${d}」 관련 광고주 안내 메일 초안 또는 킥오프 문서. 발송·게시 금지, 초안만.` },
};

/** 막힌 건을 풀 때의 역할 (진단 → 돌파 방향 → 적용 스펙) */
const RESCUE: Record<string, { claim: string; suffix: string; brief: (d: string) => string }> = {
  sora: { claim: "지금까지 시안 이력부터 보고 왜 계속 반려되는지 원인을 짚겠습니다. 버릴 것·지킬 것 정리하고 돌파 방향 잡을게요.", suffix: "막힌 원인 진단 · 돌파 방향", brief: (d) => `대표 원문: 「${d}」\n\n이 건은 여러 차례 시안이 반려되며 진행이 막혀 있다. 아래 [맥락]의 차수별 이력과 대표 피드백을 끝까지 읽고 다음을 만들 것.\n1) 반려가 반복된 원인 진단 3가지 — 차수·피드백 원문을 근거로 인용\n2) 대표가 이미 확정한 것(유지 필수)과 다시 꺼내면 안 되는 방향 목록\n3) 돌파 방향 2안 + 추천 1안: 앞면 구도·색(CMYK 값)·서체(크기 pt)·그라데이션 처리·면별(앞/옆/뒤/윗면) 구성까지 디자이너가 바로 그릴 수 있는 수준으로\n4) 대표에게 확인받아야 할 결정 1~2개\n일반론·무드 형용사만 나열하면 실패. 이미 반려된 방향을 이름만 바꿔 다시 내지 말 것.` },
  dodam: { claim: "작업 폴더 실제 파일부터 열어 보고, 칼선 위에 다음 시안을 일러스트 파일로 바로 뽑겠습니다.", suffix: "칼선 위 실제 시안 (ai)", brief: (d) => `대표 원문: 「${d}」\n\n[맥락]의 업체 폴더(03.작업물)에서 최근 차수 결과물과 칼선·작업 ai, 기존 생성 스크립트(JSX)를 직접 열어 보고(list_dir·view_file·read_text) 시작할 것. 기록만 보고 추측하지 말 것.\n1) 최근 3개 차수를 실제로 보고 무엇이 왜 어색한지 짧게 진단\n2) 대표가 확정한 것(스틱과 한 세트·그라데이션·현재 서체·마루부리 제품명 등 맥락의 확정 사항)을 지키는 다음 시안 1안을 칼선 위에 실제로 제작: make_output_dir(업체 폴더) → 칼선 ai 사본 → run_illustrator로 그래픽·글자 배치 → ai + pdf + 앞면 png 저장\n3) 저장한 결과를 view_file로 다시 보며 '낯선 사람 눈' 검수(무엇으로 읽히나·스틱과 세트로 보이나·글자 크기 규정) 후 고칠 것 있으면 고치기\n4) body_md: 진단, 이번 안의 설계 근거, 면별 스펙(mm·pt·CMYK), 만든 파일 경로, 자체 검수 결과, 대표 확인이 필요한 것\n이미 반려된 방향(맥락의 피드백·금지 사항)은 쓰지 말 것.` },
  naru: { claim: "같은 카테고리 실제 출시 제품 중 완성도 높은 사례를 근거로 붙이겠습니다. 막힌 지점에 바로 쓸 규칙까지요.", suffix: "근거 레퍼런스 · 적용 규칙", brief: (d) => `대표 원문: 「${d}」\n\n[맥락]을 읽고 이 건이 막힌 지점(반복 반려 사유)에 직접 답이 되는 실제 출시 제품 레퍼런스 5개를 찾을 것: 브랜드·제품명·어떤 점이 완성도를 만드는지·이 건에 옮길 규칙. 출처 링크 필수, 확인 안 된 정보는 '추정'. 이미 써 본 레퍼런스(맥락에 나온 것)는 제외하거나 왜 다시 보는지 밝힐 것. 마지막에 이 건에 적용할 규칙 3줄.` },
};

/** 광고주 태그 추정: 프로젝트 광고주 → 본문 속 알려진 광고주명 → #태그 */
export function knownClients(): string[] {
  const d = db();
  const a = (d.prepare("SELECT DISTINCT client FROM projects WHERE client <> '' AND client <> '내부' ORDER BY client").all() as { client: string }[]).map((r) => r.client);
  const b = (d.prepare("SELECT DISTINCT client FROM directives WHERE client <> '' ORDER BY client").all() as { client: string }[]).map((r) => r.client);
  return [...new Set([...a, ...b])];
}
export function guessClient(body: string, project?: Project | null, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim().slice(0, 40);
  if (project && project.type !== "직접 지시" && project.client && project.client !== "내부") return project.client;
  const tag = body.match(/#([^\s#]{2,20})/); if (tag) return tag[1];
  for (const c of knownClients()) if (c && body.includes(c)) return c;
  return "";
}
export function pickTeam(body: string, agents: Agent[]): Agent[] {
  const slugs: string[] = [];
  for (const [re, slug] of RULES) if (re.test(body) && !slugs.includes(slug)) slugs.push(slug);
  const chosen = (slugs.length ? slugs : DEFAULT_TEAM).slice(0, MAX_MEMBERS);
  return chosen.map((s) => agents.find((a) => a.slug === s && a.active)).filter((a): a is Agent => !!a);
}
export function shortTitle(body: string) { const t = stripBroadcast(body).replace(/\s+/g, " "); return t.length > 34 ? t.slice(0, 34).trimEnd() + "…" : t; }

function resolveProject(d: ReturnType<typeof db>, body: string, agentIds: number[]): Project {
  const active = d.prepare("SELECT * FROM projects WHERE status='active' ORDER BY id DESC").all() as Project[];
  const hit = active.find((p) => p.type !== "직접 지시" && p.name && body.includes(p.name));
  let p = hit || active.find((x) => x.type === "직접 지시");
  if (!p) {
    const r = d.prepare("INSERT INTO projects (client, name, type, brief, budget_usd) VALUES ('내부','직접 지시','직접 지시','채팅·프로필에서 바로 시킨 단건 업무',0)").run();
    p = d.prepare("SELECT * FROM projects WHERE id = ?").get(Number(r.lastInsertRowid)) as Project;
  }
  const ins = d.prepare("INSERT OR IGNORE INTO assignments (project_id, agent_id) VALUES (?,?)");
  for (const id of agentIds) ins.run(p.id, id);
  return p;
}

/** 전체 지시 시작: PM 접수 → 담당자 역할 선언(순차) → 작업 생성 */
export function startDirective(w: WorldPort, u: User, body: string, opts: { source?: string; context?: string; client?: string; only?: number[]; viaPm?: boolean } = {}): DirectiveRow | null {
  const d = db();
  const agents = d.prepare("SELECT * FROM agents WHERE active = 1").all() as Agent[];
  const pm = agents.find((a) => a.slug === PM_SLUG); if (!pm) return null;
  // 멘션으로 담당자를 직접 지정했으면 그 담당자만, 아니면 본문 키워드로 편성 (PM만 멘션하면 PM이 편성)
  const forced = (opts.only || []).map((id) => agents.find((a) => a.id === id && a.slug !== PM_SLUG)).filter((a): a is Agent => !!a);
  const rescue = !forced.length && isProblem(body);
  let found: FoundContext | null = null; try { found = findContext(body); } catch (e) { console.error("context lookup failed", e); }
  let team = forced.length ? forced : pickTeam(body, agents);
  if (rescue) { // 막힌 건: 진단(아트디렉터)·근거(리서처)는 항상, 손 쓰는 담당자는 본문으로
    const need = ["sora", "naru"].map((sl) => agents.find((a) => a.slug === sl && a.active)).filter((a): a is Agent => !!a);
    team = [...need, ...team.filter((a) => !need.includes(a))].slice(0, MAX_MEMBERS);
    if (/디자인|시안|패키지|상세|배너|레이아웃|단상자|칼선/.test(body) && !team.some((a) => a.slug === "dodam")) { const dd = agents.find((a) => a.slug === "dodam" && a.active); if (dd) team = [...team.slice(0, MAX_MEMBERS - 1), dd]; }
  }
  if (!team.length) return null;
  const project = resolveProject(d, body, [pm.id, ...team.map((a) => a.id)]);
  const clean = stripBroadcast(body); const short = shortTitle(body);
  const ins = d.prepare("INSERT INTO tasks (project_id, title, brief, requester_id, assignee_agent_id, priority) VALUES (?,?,?,?,?,2)");
  const taskIds: number[] = [];
  const clientFolder = findClientFolder([body, found?.client || "", found?.title || "", opts.client || ""]);
  const folderLine = clientFolder ? `\n\n[업체 폴더] ${clientFolder} — 작업 파일은 '@업체 자료/${clientFolder}'에서 찾고, 시안·파일 결과물은 make_output_dir로 이 업체의 03.작업물 아래 오피스 폴더에 저장한다(따로 경로를 안 줘도 자동). 시안을 만들었으면 앞면·전개도 등 확인용 PNG도 함께 저장해 승인 큐에서 보이게 한다.` : "";
  const ctx = folderLine + (opts.context ? `\n\n[지시자가 함께 넘긴 맥락]\n${opts.context}` : "") + (found ? `\n\n[맥락 — PM이 찾아 붙인 이 건의 이력·피드백 (${found.title})]\n${found.text}` : "");
  const generic = (a: Agent) => `대표 원문: 「${clean}」\n\n이 지시에서 ${a.role_title} 몫을 맡는다. 원문이 실제로 원하는 것을 먼저 한 줄로 정리하고, [맥락]이 있으면 지금까지의 진행·피드백을 근거로 바로 쓸 수 있는 결과물을 만들 것.`;
  for (const a of team) {
    const rr = rescue ? RESCUE[a.slug] : undefined; const r = ROLE[a.slug];
    const title = `${short} — ${rr?.suffix || r?.suffix || a.role_title}`.slice(0, 120);
    const brief = rr ? rr.brief(clean) : rescue ? `${generic(a)}\n이 건은 진행이 막혀 있다. ${a.role_title} 관점에서 막힌 원인과 해결안을 구체적으로.` : r ? `${r.brief(clean)}\n(대표 원문 그대로: 「${clean}」)` : generic(a);
    const t = ins.run(project.id, title, (brief + ctx).slice(0, 20000), u.id, a.id); taskIds.push(Number(t.lastInsertRowid));
  }
  const row = d.prepare("INSERT INTO directives (body, requester_id, requester_name, project_id, member_task_ids, source, client) VALUES (?,?,?,?,?,?,?)").run(clean, u.id, u.display_name, project.id, JSON.stringify(taskIds), opts.source || "office", guessClient(`${clean}\n${opts.context || ""}`, project, opts.client || found?.client));
  const dir = d.prepare("SELECT * FROM directives WHERE id = ?").get(Number(row.lastInsertRowid)) as DirectiveRow;
  // PM 접수 → 담당자 순차 역할 선언 → 출근·작업 시작
  const names = team.map((a) => a.name).join(", ");
  const solo = team.length === 1;
  w.summon(pm.id);
  if (opts.source && opts.source !== "office") w.say("system", 0, "PM", `${opts.source}에서 넘어온 지시: 「${short}」`);
  const ctxLine = found && found.key !== "archive" ? `「${found.title}」 건으로 파악했고, 지금까지 이력·피드백 기록을 담당자들에게 같이 넘겼습니다.` : found ? "관련 아카이브 기록을 같이 넘겼습니다." : "관련 기록은 못 찾아서 말씀하신 내용만으로 진행합니다. (#광고주명을 붙여 주시면 이력까지 붙여요)";
  const pmLine = rescue
    ? `${callName(u)}, 진행이 막힌 상황으로 이해했습니다. ${ctxLine} 순서는 ① 반려가 반복된 원인 진단 ② 돌파 방향 + 추천안 ③ 바로 그릴 수 있는 적용 스펙입니다. 참여: ${names}. 다 들어오면 제가 종합해 결정할 것과 다음 액션까지 정리해 올리겠습니다.`
    : `${callName(u)} 지시 접수했습니다. 「${short}」 — ${found ? ctxLine + " " : ""}${solo ? `${names} 단독 진행, 끝나면 바로 승인 큐에 올라갑니다.` : `참여: ${names}. 산출물이 모두 들어오면 제가 종합해서 아카이브합니다.`}`;
  setTimeout(() => w.say("agent", pm.id, pm.name, pmLine), 700);
  team.forEach((a, i) => setTimeout(() => { w.summon(a.id); w.say("agent", a.id, a.name, (rescue ? RESCUE[a.slug]?.claim : undefined) || ROLE[a.slug]?.claim(clean) || `${a.role_title} 몫은 제가 맡겠습니다.`); }, 1800 + i * 1300));
  setTimeout(() => w.notifyTasksChanged(), 1800 + team.length * 1300);
  return dir;
}

// blocked(한도·크레딧 보류)는 끝난 게 아니다 — 재개되면 그때 종합한다
const TERMINAL = new Set(["review", "approved", "rejected", "part"]);
/** 담당자 2명 이상인 진행 중 지시의 개별 작업인가 */
export function isDirectivePart(taskId: number): boolean {
  const rows = db().prepare("SELECT member_task_ids FROM directives WHERE status IN ('open','summarizing')").all() as { member_task_ids: string }[];
  return rows.some((r) => { const ids = JSON.parse(r.member_task_ids) as number[]; return ids.length > 1 && ids.includes(taskId); });
}
/** 종합 산출물 끝에 담당자 원문 링크를 붙인다 */
export function appendMemberLinks(dir: { member_task_ids: string }, artifactId: number) {
  const d = db(); const ids = JSON.parse(dir.member_task_ids) as number[];
  const links = ids.map((id) => d.prepare("SELECT x.id, x.title, a.name FROM artifacts x JOIN agents a ON a.id = x.agent_id WHERE x.task_id = ? ORDER BY x.id DESC LIMIT 1").get(id) as { id: number; title: string; name: string } | undefined).filter(Boolean) as { id: number; title: string; name: string }[];
  if (!links.length) return;
  const md = `\n\n---\n### 담당자 원문 (이 종합에 포함 — 승인 큐에는 따로 올라가지 않음)\n${links.map((l) => `- [${l.name} · ${l.title}](/artifacts/${l.id})`).join("\n")}`;
  d.prepare("UPDATE artifacts SET body_md = body_md || ? WHERE id = ?").run(md, artifactId);
}
/** 종합을 승인하면 포함된 담당자 산출물도 승인 처리 */
export function cascadeSummaryApproval(summaryTaskId: number, uid: number) {
  const d = db(); const dir = d.prepare("SELECT member_task_ids FROM directives WHERE summary_task_id = ?").get(summaryTaskId) as { member_task_ids: string } | undefined; if (!dir) return;
  for (const id of JSON.parse(dir.member_task_ids) as number[]) { d.prepare("UPDATE artifacts SET status='approved', approved_by=? WHERE task_id = ? AND status='part'").run(uid, id); d.prepare("UPDATE tasks SET status='approved', updated_at=datetime('now') WHERE id = ? AND status='part'").run(id); }
}
/** 작업 하나가 끝났을 때 — 소속 지시의 진척 확인 → 종합 작업 생성 또는 아카이브 확정 */
export function onTaskFinished(w: WorldPort, taskId: number, artifactId?: number) {
  const d = db();
  const asSummary = d.prepare("SELECT * FROM directives WHERE summary_task_id = ? AND status = 'summarizing'").get(taskId) as DirectiveRow | undefined;
  if (asSummary) {
    d.prepare("UPDATE directives SET status='archived', summary_artifact_id=?, archived_at=datetime('now') WHERE id = ?").run(artifactId ?? null, asSummary.id);
    if (artifactId) appendMemberLinks(asSummary, artifactId);
    const pm = d.prepare("SELECT * FROM agents WHERE slug = ?").get(PM_SLUG) as Agent | undefined;
    if (pm) w.say("agent", pm.id, pm.name, `「${shortTitle(asSummary.body)}」 종합 정리 끝. 승인 큐에는 이 종합 하나만 올렸고, 담당자별 원문은 그 안에 링크로 묶었습니다. (아카이브 #${asSummary.id})`);
    return;
  }
  const open = d.prepare("SELECT * FROM directives WHERE status = 'open'").all() as DirectiveRow[];
  for (const dir of open) {
    const ids = JSON.parse(dir.member_task_ids) as number[]; if (!ids.includes(taskId)) continue;
    const tasks = ids.map((id) => d.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Task | undefined).filter((t): t is Task => !!t);
    if (!tasks.every((t) => TERMINAL.has(t.status))) return;
    const pm = d.prepare("SELECT * FROM agents WHERE slug = ?").get(PM_SLUG) as Agent | undefined; if (!pm) return;
    // 담당자 한 명이면 종합 단계 없이 그 산출물을 그대로 아카이브 (비용·대기 절약)
    if (tasks.length === 1) {
      const art = d.prepare("SELECT id FROM artifacts WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(tasks[0].id) as { id: number } | undefined;
      d.prepare("UPDATE directives SET status='archived', summary_artifact_id=?, archived_at=datetime('now') WHERE id = ?").run(art?.id ?? null, dir.id);
      setTimeout(() => w.say("agent", pm.id, pm.name, `「${shortTitle(dir.body)}」 완료 — 승인 큐와 아카이브 #${dir.id}에 올렸습니다.`), 600);
      return;
    }
    // 종합 브리프: 지시 원문 + 담당자별 산출물 본문
    const secs = tasks.map((t) => {
      const a = d.prepare("SELECT name, role_title FROM agents WHERE id = ?").get(t.assignee_agent_id) as { name: string; role_title: string } | undefined;
      const art = d.prepare("SELECT * FROM artifacts WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(t.id) as Artifact | undefined;
      return `### ${a?.name || "?"} · ${art?.title || t.title} [${t.status}]\n${art ? art.body_md : `(산출물 없음 — 작업 상태 ${t.status})`}`;
    });
    const brief = `지시: ${dir.body}\n지시자: ${dir.requester_id === 1 || dir.requester_name === "김효태" ? "대표님" : dir.requester_name}\n참여: ${tasks.map((t) => (d.prepare("SELECT name FROM agents WHERE id = ?").get(t.assignee_agent_id) as { name: string } | undefined)?.name).filter(Boolean).join(", ")}\n\n담당자별 산출물을 아래에 붙였다. 이를 종합해 (1) 지시 요약 (2) 담당자별 핵심 결론 (3) 산출물 간 충돌·공백 (4) 다음 액션 순으로 정리한 아카이브 문서를 만들 것.\n\n${secs.join("\n\n")}`.slice(0, 60000);
    const r = d.prepare("INSERT INTO tasks (project_id, title, brief, requester_id, assignee_agent_id, priority) VALUES (?,?,?,?,?,1)").run(dir.project_id, `[종합] ${shortTitle(dir.body)}`.slice(0, 120), brief, dir.requester_id, pm.id);
    d.prepare("UPDATE directives SET status='summarizing', summary_task_id=? WHERE id = ?").run(Number(r.lastInsertRowid), dir.id);
    w.summon(pm.id);
    setTimeout(() => w.say("agent", pm.id, pm.name, `「${shortTitle(dir.body)}」 담당자 산출물이 모두 들어왔습니다. 종합 정리 들어갑니다.`), 600);
    w.notifyTasksChanged();
    return;
  }
}

export interface DirectiveView extends DirectiveRow { project_name: string; members: { task_id: number; agent_name: string; role_title: string; title: string; status: string; artifact_id: number | null }[]; summary_title: string | null; }
export function setDirectiveClient(id: number, client: string) { db().prepare("UPDATE directives SET client = ? WHERE id = ?").run(client.trim().slice(0, 40), id); }
export function listDirectives(client?: string): DirectiveView[] {
  const d = db();
  const where = client === undefined ? "" : client === "" ? " WHERE dr.client = ''" : " WHERE dr.client = ?";
  const rows = (client ? d.prepare(`SELECT dr.*, p.name AS project_name FROM directives dr JOIN projects p ON p.id = dr.project_id${where} ORDER BY dr.id DESC`).all(client) : d.prepare(`SELECT dr.*, p.name AS project_name FROM directives dr JOIN projects p ON p.id = dr.project_id${where} ORDER BY dr.id DESC`).all()) as (DirectiveRow & { project_name: string })[];
  return rows.map((r) => {
    const ids = JSON.parse(r.member_task_ids) as number[];
    const members = ids.map((id) => d.prepare("SELECT t.id AS task_id, a.name AS agent_name, a.role_title, t.title, t.status, (SELECT x.id FROM artifacts x WHERE x.task_id = t.id ORDER BY x.id DESC LIMIT 1) AS artifact_id FROM tasks t LEFT JOIN agents a ON a.id = t.assignee_agent_id WHERE t.id = ?").get(id) as DirectiveView["members"][number] | undefined).filter((m): m is DirectiveView["members"][number] => !!m);
    const st = r.summary_artifact_id ? (d.prepare("SELECT title FROM artifacts WHERE id = ?").get(r.summary_artifact_id) as { title: string } | undefined)?.title || null : null;
    return { ...r, members, summary_title: st };
  });
}

/** 외부(클로드 코드 등)에서 넘어온 내용을 곧바로 아카이브 문서로 보관 — LLM 호출 없음, 비용 0 */
export function archiveExternal(w: WorldPort, u: User, input: { title: string; body: string; source: string; client?: string }): { directiveId: number; artifactId: number } {
  const d = db();
  const pm = d.prepare("SELECT * FROM agents WHERE slug = ?").get(PM_SLUG) as Agent | undefined; if (!pm) throw new Error("PM 에이전트 없음");
  const project = resolveProject(d, input.title, [pm.id]);
  const title = input.title.trim().slice(0, 120);
  const t = d.prepare("INSERT INTO tasks (project_id, title, brief, requester_id, assignee_agent_id, status, priority) VALUES (?,?,?,?,?,'approved',3)").run(project.id, `[아카이브] ${title}`.slice(0, 120), `${input.source}에서 넘어온 기록`, u.id, pm.id);
  const body = `# ${title}\n\n**출처** ${input.source} · **기록자** ${u.display_name} · **일시** ${new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}\n\n${input.body.trim()}`;
  const a = d.prepare("INSERT INTO artifacts (task_id, agent_id, kind, title, body_md, status, approved_by) VALUES (?,?,?,?,?,'approved',?)").run(Number(t.lastInsertRowid), pm.id, "report", title.slice(0, 80), body.slice(0, 200000), u.id);
  const r = d.prepare("INSERT INTO directives (body, requester_id, requester_name, project_id, member_task_ids, summary_task_id, summary_artifact_id, status, archived_at, source, client) VALUES (?,?,?,?,'[]',?,?,'archived',datetime('now'),?,?)").run(title, u.id, u.display_name, project.id, Number(t.lastInsertRowid), Number(a.lastInsertRowid), input.source, guessClient(`${title}\n${input.body}`, project, input.client));
  w.say("system", 0, "PM", `${input.source}에서 아카이브 추가: 「${title}」 (아카이브 #${Number(r.lastInsertRowid)})`);
  return { directiveId: Number(r.lastInsertRowid), artifactId: Number(a.lastInsertRowid) };
}

export function deleteDirective(id: number) {
  const d = db(); const row = d.prepare("SELECT * FROM directives WHERE id = ?").get(id) as DirectiveRow | undefined; if (!row) return;
  d.transaction(() => { if (row.summary_task_id) d.prepare("DELETE FROM tasks WHERE id = ?").run(row.summary_task_id); d.prepare("DELETE FROM directives WHERE id = ?").run(id); })();
}
