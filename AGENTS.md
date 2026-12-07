---
summary: Quy tắc cứng bắt buộc bảo vệ tuyệt đối toàn bộ link bán hàng, link rút gọn is.gd, link dashboard CTV và cơ chế gắn mã tracking doanh số.
---

# Quy Tắc Cứng: Bảo Vệ Link Bán Hàng & Link Rút Gọn CTV

Mọi thay đổi mã nguồn trong dự án `fintrack-dashboard` (giao diện, thống kê, đồng bộ, API, DB) đều PHẢI tuân thủ quy tắc bất biến sau đây vì các link đã phát hành trực tiếp cho CTV bán hàng và gắn liền với ghi nhận doanh số trên AccessTrade:

1. **KHÔNG ĐƯỢC CHẠM / LÀM THAY ĐỔI LINK BÁN HÀNG ĐÃ CẤP CHO CTV:**
   - Tuyệt đối không sửa định dạng URL cầu chuyển hướng `/l/<ref>` và `/l/<ref>/<projectKey>` (`vietcredit`, `tnex`, ...).
   - Tuyệt đối không xóa, ghi đè, đổi thuật toán khóa cache `ctvShortLinks` (`buildShortLinkCacheKey`, `mergeShortLinksImmutable`, `mergeClientShortLinksImmutable`), hay tự ý làm thay đổi các link `is.gd` / `tinyurl` / `shorten.asia` đã tồn tại trong Supabase hoặc localStorage.
   - Tuyệt đối không sửa định dạng link Dashboard CTV (`/xem/<viewCode>`, `/x/<viewCode>`, `view_code`, `legacyViews`, `healAndPreserveCtvViews`).
2. **KHÔNG ĐƯỢC LÀM MẤT MÃ TRACKING DOANH SỐ:**
   - Tuyệt đối giữ nguyên toàn bộ tham số gắn trên chuyển hướng `302` của `/l/:ref`: `sub2` (hoặc `ctvField`), `sub4` gốc (vd `oneatweb`), `utm_source=<ref>`, `utm_campaign=<ref>`, `utm_content=<projectKey>` (`appendParallelUtmToRedirectUrl`), và cơ chế trích xuất (`pickAtTrackingField`, `resolveLeadRefWithFallbackServer`, `getLeadCtvCode`).
   - Không bật ép chế độ `force_refresh` tự động cho link đã có sẵn `shortUrl` hợp lệ.
3. **KHI CÓ YÊU CẦU LIÊN QUAN ĐẾN LINK HOẶC CHUYỂN HƯỚNG:**
   - PHẢI đọc và làm theo quy trình trong skill `.agents/skills/protect-sales-links/SKILL.md` trước khi chỉnh sửa bất kỳ dòng code nào.
   - Nếu yêu cầu của người dùng có nguy cơ làm thay đổi URL bán hàng / rút gọn cũ của CTV, PHẢI dừng lại phân tích tác động và xin xác nhận tường minh từ người dùng trước khi viết code.
4. **KIỂM THỬ BẮT BUỘC SAU MỖI LẦN SỬA CODE:**
   - Trước khi hoàn tất bất kỳ thay đổi nào trên `server.js` hoặc `index.html`, bắt buộc chạy qua toàn bộ bộ test kiểm chứng link & doanh số (`tests/verify-multi-project.mjs`, `tests/verify-order-detail-sync.mjs`, `tests/verify.mjs`) và `npm run build`.
