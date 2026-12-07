/** DB 시각(SQLite datetime('now') = UTC "YYYY-MM-DD HH:MM:SS")을 한국 시간 같은 형식으로. 이미 시간대가 붙어 있으면 그대로 해석 */
export function kst(ts: string | null | undefined): string {
  if (!ts) return "";
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : ts.replace(" ", "T") + "Z";
  const t = Date.parse(iso); if (Number.isNaN(t)) return ts;
  return new Date(t + 9 * 3600e3).toISOString().slice(0, 19).replace("T", " ");
}
