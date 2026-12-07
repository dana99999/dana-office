import { NextResponse } from "next/server";
import { getWorld } from "@/lib/world/engine";
// 서버 기동 직후 start.sh가 호출 — 화면을 아무도 안 열어도 작업 러너가 돌게 한다(데이터는 내보내지 않음)
export const dynamic = "force-dynamic";
export async function GET() { getWorld().notifyTasksChanged(); return NextResponse.json({ ok: true }); }
