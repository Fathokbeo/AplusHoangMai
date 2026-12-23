// Test: phân quyền giữa các giáo viên, khóa tài khoản, xóa giáo viên có đủ dữ liệu con, chấm điểm sai thang
const BASE = process.env.TEST_BASE || 'http://localhost:5000/api';
let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => { cond ? pass++ : fail++; console.log(`  ${cond ? '✅' : '❌'} ${name}${cond ? '' : ` → ${detail}`}`); };

async function req(method, url, { token, json, form } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  let body = form;
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  const res = await fetch(BASE + url, { method, headers, body });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}
const login = async (username, password) => (await req('POST', '/auth/login', { json: { username, password } })).data.token;
const PDF = new Blob([Buffer.from('%PDF-1.4\n%%EOF')], { type: 'application/pdf' });
const PNG = new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')], { type: 'image/png' });

(async () => {
  const ts = Date.now();
  const admin = await login('admin', 'admin123');
  const mk = async (n) => {
    const u = `gvp${n}_${ts}`;
    const id = (await req('POST', '/admin/users', { token: admin, json: { username: u, password: 'gv123456', full_name: `GV ${n}`, role: 'teacher' } })).data.id;
    const token = await login(u, 'gv123456');
    const course = (await req('POST', '/teacher/courses', { token, json: { title: `Toán HSA ${n} ${ts}`, category: 'HSA' } })).data.id;
    const cls = (await req('POST', `/teacher/courses/${course}/classes`, { token, json: { title: `Lớp ${n}` } })).data.id;
    return { id, token, course, cls };
  };
  const a = await mk('A'); const b = await mk('B');
  const hs = `hsp_${ts}`;
  const sid = (await req('POST', `/teacher/classes/${a.cls}/students`, { token: a.token, json: { username: hs, password: 'hs123456', full_name: 'Trần Minh' } })).data.student_id;
  const st = await login(hs, 'hs123456');
  const chapter = (await req('POST', `/teacher/classes/${a.cls}/chapters`, { token: a.token, json: { title: 'Chương 1' } })).data.id;
  const lesson = (await req('POST', `/teacher/classes/${a.cls}/lessons`, { token: a.token, json: { title: 'Bài 1', chapter_id: chapter } })).data.id;
  await req('POST', `/teacher/classes/${a.cls}/assistants`, { token: a.token, json: { full_name: 'Trợ giảng A' } });
  const f = new FormData(); f.append('title', 'BTVN'); f.append('max_score', '10'); f.append('pdf_file', PDF, 'de.pdf');
  const hw = (await req('POST', `/classes/${a.cls}/homework`, { token: a.token, form: f })).data.id;
  const sf = new FormData(); sf.append('files', PNG, 'bai.png');
  let r = await req('POST', `/homework/${hw}/submit`, { token: st, form: sf });
  ok('Nộp bài: phản hồi không lộ dữ liệu nội bộ', r.status === 200 && !['best_attempt', 'raw_score', 'penalty_kind', 'feedback'].some((k) => k in r.data.submission), JSON.stringify(r.data));
  const sub = r.data.submission.id;

  console.log('Giáo viên B không đụng được lớp của giáo viên A');
  const denied = [
    ['GET', `/homework/${hw}`], ['DELETE', `/homework/${hw}`], ['PUT', `/submissions/${sub}/grade`, { score: 9 }], ['POST', `/submissions/${sub}/regrade`, {}],
    ['DELETE', `/teacher/classes/${a.cls}/students/${sid}`], ['DELETE', `/teacher/lessons/${lesson}`],
    ['PUT', `/teacher/students/${sid}/move`, { from_class_id: a.cls, to_class_id: b.cls }],
  ];
  for (const [m, u, json] of denied) { r = await req(m, u, { token: b.token, json }); ok(`${m} ${u} → 403`, r.status === 403, `${r.status} ${JSON.stringify(r.data)?.slice(0, 120)}`); }
  const tf = new FormData(); tf.append('thumbnail', PNG, 'a.png');
  r = await req('POST', `/teacher/courses/${a.course}/thumbnail`, { token: b.token, form: tf }); ok('Đổi ảnh khóa của người khác → 403', r.status === 403, r.status);
  await req('POST', `/teacher/classes/${b.cls}/students/bulk-delete`, { token: b.token, json: { student_ids: [sid] } });
  r = await req('GET', '/student/my-classes', { token: st }); ok('Xóa hàng loạt ở lớp B không xóa học sinh lớp A', r.status === 200 && r.data.length === 1, r.status);

  console.log('Chấm điểm tay');
  for (const score of [-5, 99, 'abc', '', null]) { r = await req('PUT', `/submissions/${sub}/grade`, { token: a.token, json: { score } }); ok(`Điểm ${JSON.stringify(score)} → 400`, r.status === 400, r.status); }
  r = await req('PUT', `/submissions/${sub}/grade`, { token: a.token, json: { score: '8,5', feedback: 'Tốt' } });
  const row = (await req('GET', `/homework/${hw}`, { token: a.token })).data.roster[0];
  ok('Điểm "8,5" lưu thành 8.5', r.status === 200 && row.score === 8.5, row.score);

  console.log('Dữ liệu sai không gây lỗi 500');
  r = await req('POST', `/teacher/classes/${a.cls}/students`, { token: a.token, json: { student_id: 999999 } }); ok('Thêm học sinh không tồn tại → 404', r.status === 404, r.status);
  r = await req('POST', `/teacher/classes/${a.cls}/students`, { token: a.token, json: { student_id: b.id } }); ok('Thêm giáo viên làm học sinh → 404', r.status === 404, r.status);
  r = await req('PUT', '/auth/change-password', { token: st, json: {} }); ok('Đổi mật khẩu thiếu dữ liệu → 400', r.status === 400, r.status);
  const wrong = new FormData(); wrong.append('pdf_file', PNG, 'a.png'); wrong.append('title', 'x');
  r = await req('POST', `/classes/${a.cls}/homework`, { token: a.token, form: wrong }); ok('Tải sai loại file → 400', r.status === 400, r.status);
  r = await req('POST', `/teacher/classes/${b.cls}/lessons`, { token: b.token, json: { title: 'x', chapter_id: chapter, video_type: 'bậy' } }); ok('Chương lớp khác / loại video lạ vẫn lưu được', r.status === 201, r.status);
  const lb = (await req('GET', `/teacher/classes/${b.cls}`, { token: b.token })).data.lessons[0]; ok('… và không gắn vào chương lớp khác', lb.chapter_id === null, lb.chapter_id);
  r = await req('GET', '/student/levels', { token: st }); ok('Nhận ra học sinh lớp HSA', r.data.tracks?.includes('hsa'), JSON.stringify(r.data));

  console.log('Tài khoản');
  const me = (await req('GET', '/auth/me', { token: admin })).data.id;
  r = await req('PUT', `/admin/users/${me}`, { token: admin, json: { active: false } }); ok('Admin không tự khóa mình → 400', r.status === 400, r.status);
  await req('PUT', `/admin/users/${sid}`, { token: admin, json: { active: false } });
  r = await req('GET', '/student/my-classes', { token: st }); ok('Khóa tài khoản → token cũ hết tác dụng', r.status === 401, r.status);
  await req('PUT', `/admin/users/${sid}`, { token: admin, json: { active: true } });
  r = await req('DELETE', `/admin/users/${a.id}`, { token: admin }); ok('Xóa giáo viên có chương, trợ giảng, bài nộp', r.status === 200, `${r.status} ${JSON.stringify(r.data)}`);
  r = await req('GET', '/admin/users', { token: admin }); ok('… học sinh vẫn còn tài khoản', r.data.some((u) => u.id === sid));
  await req('DELETE', `/admin/users/${b.id}`, { token: admin });
  await req('POST', '/admin/users/bulk-delete', { token: admin, json: { ids: [sid] } });
  for (const c of [a.course, b.course]) await req('DELETE', `/admin/courses/${c}`, { token: admin });

  console.log(`\nKẾT QUẢ: ${pass} đạt, ${fail} lỗi`);
  process.exit(fail ? 1 : 0);
})();
