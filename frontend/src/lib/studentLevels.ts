import { useEffect, useState } from 'react';
import api from './api';

// Khối / kỳ thi (tsa, hsa) học sinh đang học, suy ra từ lớp + khóa học (GET /student/levels).
// null = đang tải; cả 2 mảng rỗng = không suy ra được → trang hiện tất cả các khối.
export type StudentLevels = { grades: number[]; tracks: string[] };

export function useStudentLevels(): StudentLevels | null {
  const [levels, setLevels] = useState<StudentLevels | null>(null);
  useEffect(() => {
    api.get('/student/levels').then((r) => setLevels(r.data)).catch(() => setLevels({ grades: [], tracks: [] }));
  }, []);
  return levels;
}

export const hasLevels = (l: StudentLevels | null | undefined): l is StudentLevels => !!l && (l.grades.length > 0 || l.tracks.length > 0);
