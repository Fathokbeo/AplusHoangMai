// Tiến trình con: đọc + thu nhỏ ảnh bài làm rồi trả JPEG về server, xong thì thoát (trả lại RAM cho hệ điều hành).
// Xem preparePagesIsolated trong gradingPages.js.
const { preparePagesRaw } = require('./gradingPages');

process.once('message', async ({ filePaths }) => {
  try {
    const pages = await preparePagesRaw(filePaths);
    process.send({ ok: true, pages }, () => process.exit(0));
  } catch (e) {
    process.send({ ok: false, error: e.message }, () => process.exit(0));
  }
});
