// Ảnh bài làm đã chấm (AI vẽ ✓/✗, gạch chỗ sai, sắp đúng thứ tự trang) + kết quả đối chiếu 2 lần chấm.
// Server lưu ở cột graded_pages: { pages: [{ name, page, file, filePage, rotate? }], review?: {...} }.
// file = tên file bài GỐC trong /uploads/submissions/, filePage = trang trong file (PDF),
// rotate = số độ xoay theo chiều kim đồng hồ (tính SAU EXIF) để ảnh gốc đứng thẳng; thứ tự mảng = thứ tự trang đúng.
// Học sinh chỉ nhận được { pages } và chỉ từ "Thời gian xem đáp án".

export type GradedReview = {
  run1?: { score: number; model: string } | null;
  run2?: { score: number; model: string } | null;
  final?: { score: number; model?: string } | null;
  spread?: number | null;
  // Tổng các câu → điểm cả bài. Bài chấm trước 27/12/2026 không có: run1/run2/final là điểm PHẦN AI, chưa quy đổi.
  total?: { raw: number; raw_max: number; score: number; max: number; converted: boolean };
  skipped?: boolean;
  group_size?: number;
  used_fallback?: boolean;
  needs_teacher?: boolean;
  note?: string;
  illegible?: { short: string; page: number }[]; // ý/trang AI không đọc được → "?" trên ảnh, chờ giáo viên xem lại
  rubric_note?: string; // cách AI tự chia điểm khi hướng dẫn chấm thiếu điểm chi tiết
  comparison?: { question: string; run1_points: number; run2_points: number; final_points: number; analysis: string }[];
  not_handwritten?: boolean;         // cả 2 lần chấm đều nhận bài không tự viết tay → 0 điểm
  not_handwritten_suspect?: boolean; // 1 lần chấm nghi không tự viết tay → giữ điểm, giáo viên xem lại
};

export type GradedPage = { name: string; page?: number; file?: string; filePage?: number; rotate?: number };
type Graded = { pages: GradedPage[]; review?: GradedReview };

export function parseGraded(raw: unknown): Graded | null {
  if (!raw) return null;
  try {
    const o = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!o || !Array.isArray((o as Graded).pages)) return null;
    return o as Graded;
  } catch { return null; }
}

export function gradedPageUrls(raw: unknown): string[] {
  const g = parseGraded(raw);
  return g ? g.pages.filter((p) => p && p.name).map((p) => `/uploads/graded/${p.name}`) : [];
}

export function gradedReview(raw: unknown): GradedReview | null {
  return parseGraded(raw)?.review || null;
}

// Ảnh bài GỐC theo đúng thứ tự trang AI đọc, kèm số độ cần xoay (chiều kim đồng hồ) để đứng thẳng.
// Bỏ trang không có file gốc.
export function originalPagesInOrder(raw: unknown): { url: string; rotate: number; filePage: number }[] {
  const g = parseGraded(raw);
  if (!g) return [];
  return g.pages
    .filter((p) => p && typeof p.file === 'string' && p.file)
    .map((p) => {
      const r = Number(p.rotate) || 0;
      return {
        url: `/uploads/submissions/${p.file}`,
        rotate: ((Math.round(r / 90) * 90) % 360 + 360) % 360,
        filePage: Number(p.filePage) || 1,
      };
    });
}
