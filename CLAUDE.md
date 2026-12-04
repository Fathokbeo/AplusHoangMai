## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.
- **On this machine `graphify.exe` is blocked by Windows App Control.** Wherever these rules say `graphify <cmd>`, run it as `"C:/Users/Admin/AppData/Roaming/uv/tools/graphifyy/Scripts/python.exe" -m graphify <cmd>` instead (works from Bash and PowerShell).

## Giao việc cho Antigravity (smart-delegate)

- Việc lớn (tính năng mới, sửa nhiều file, refactor, viết test, đọc/tóm tắt nhiều code): luôn dùng skill `smart-delegate` để giao phần thực thi cho agy qua `dlg run`, không cần người dùng nhắc. Opus vẫn lập kế hoạch và review.
- Claude tự làm: việc nhỏ (< ~20 dòng, 1 file), kiểm tra giao diện bằng trình duyệt, push/deploy, việc đụng `.env`/bí mật.
- Nếu `dlg` không có trong PATH, gọi bằng `bash ~/.local/bin/dlg`. Cấu hình model nằm ở `.delegate/config.json` (đã có, không cần `dlg init`).
