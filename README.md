# Ladi Excel Import

Extension Chrome: đọc file Excel (Tên, SĐT, Địa chỉ) → điền từng dòng vào form LadiPage → bấm gửi → ghi kết quả.

## Cài
1. Chrome → `chrome://extensions` → bật **Developer mode**
2. **Load unpacked** → chọn thư mục `~/ladi-excel-import`

## Dùng
1. Mở landing page có form → bấm icon extension (link tự điền theo tab đang mở)
2. Chọn file Excel. Dòng đầu là tiêu đề (Họ tên / SĐT / Địa chỉ — tự nhận diện); không có tiêu đề thì cột A, B, C.
3. Bấm **Thử 1 dòng** để kiểm tra, rồi **Gửi tất cả**. Có thể bấm **Dừng** bất cứ lúc nào.
4. Xong thì **Tải file kết quả (.csv)**.

## Ghi chú
- SĐT tự sửa: thêm số 0 bị Excel làm mất, đổi +84/84 → 0.
- Mỗi dòng tải lại trang rồi mới điền, nên chạy được cả khi trang chuyển sang trang cảm ơn.
- "KHÔNG RÕ" = đã bấm gửi nhưng form không xoá trắng / không hiện lời cảm ơn → kiểm tra lại trong LadiPage.
