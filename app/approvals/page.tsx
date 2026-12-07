import { getSession } from "@/lib/auth";
import { redirect } from "next/navigation";
import { listArtifacts, listImageRequests } from "@/lib/queries";
import { gensparkUrl, imageMode } from "@/lib/image/genspark";
import { ApprovalsClient } from "./client";
import Link from "next/link";
import { db } from "@/lib/db";
import { kst } from "@/lib/time";

const LAB: Record<string, string> = { queued: "대기열", doing: "작업 중", wait: "앞 단계 기다림", part: "완료", review: "승인 대기", approved: "승인", rejected: "반려", blocked: "보류" };
/** 진행 중인 지시 — 담당자별 단계와 끝난 중간 결과를 바로 열어볼 수 있게 */
function InProgress() {
  const d = db();
  const dirs = d.prepare("SELECT * FROM directives WHERE status IN ('open','summarizing') ORDER BY id DESC").all() as { id: number; body: string; member_task_ids: string; status: string; created_at: string }[];
  if (!dirs.length) return null;
  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="lhead">진행 중인 지시 — 끝나면 PM 종합 하나로 아래 승인 큐에 올라옵니다</div>
      {dirs.map((dir) => {
        const ids = JSON.parse(dir.member_task_ids) as number[];
        const rows = ids.map((id) => d.prepare("SELECT t.id, t.title, t.status, t.stage, a.name, (SELECT x.id FROM artifacts x WHERE x.task_id = t.id ORDER BY x.id DESC LIMIT 1) AS art FROM tasks t JOIN agents a ON a.id = t.assignee_agent_id WHERE t.id = ?").get(id) as { id: number; title: string; status: string; stage: number; name: string; art: number | null } | undefined).filter((r): r is NonNullable<typeof r> => !!r);
        return (
          <div key={dir.id} style={{ padding: "8px 0", borderTop: "1px solid var(--line)" }}>
            <div><b>{dir.body.length > 60 ? dir.body.slice(0, 60) + "…" : dir.body}</b> <span className="muted">· {kst(dir.created_at).slice(5, 16)}{dir.status === "summarizing" ? " · PM 종합 중" : ""}</span></div>
            <div className="row" style={{ gap: 6, flexWrap: "wrap", marginTop: 6 }}>
              {rows.map((r) => (
                <span key={r.id} className={`chip ${r.status === "doing" ? "work" : r.status === "part" || r.status === "review" ? "idle" : "away"}`}>
                  {r.name} · {r.title.replace(/^.* — /, "")} · {LAB[r.status] || r.status}
                  {r.art && ["part", "review"].includes(r.status) && <> · <Link href={`/artifacts/${r.art}`}>보기</Link></>}
                </span>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
export const dynamic = "force-dynamic";
export default async function Approvals() {
  const s = await getSession(); if (!s) redirect("/login");
  const mine = s.role === "ceo" ? listArtifacts("ar.status = 'review'") : listArtifacts("ar.status = 'review' AND (ag.approver_user_id = ? OR ag.approver_user_id IS NULL)", s.uid);
  const images = listImageRequests().filter((i) => i.status === "pending");
  return <><InProgress /><ApprovalsClient items={mine} images={images} me={{ id: s.uid, role: s.role }} genspark={{ url: gensparkUrl(), mode: imageMode() }} /></>;
}
