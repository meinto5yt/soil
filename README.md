# Soil Kiosk Server

سيرفر ولوحة تحكم لأكشاك تجميع الزيت (ESP32). يستقبل أحداث الجهاز، يمنع التكرار، ويعرض الإجماليات والعمليات.

## التشغيل محلياً
```bash
cp .env.example .env      # عدّل كلمة المرور والتوكن
npm install
export $(grep -v '^#' .env | xargs) && npm start
```
افتح http://localhost:3000 وادخل بكلمة مرور الإدارة.

## واجهة الجهاز
`POST /api/events` مع الهيدر `Authorization: Bearer <token>` وجسم JSON.
- `201` تم الحفظ، `409` العملية مكررة (الجهاز يعتبرها نجاحاً)، `401` توكن خاطئ.
- المفتاح الفريد: `tx_id` أو `pickup_id` أو `event_id`.
- أحداث `HEARTBEAT` تحدّث حالة الجهاز فقط (`ads_ok`, `queue_pending`).
- الحقول المقروءة: `event`/`type`، `kiosk_id`، الوزن `oil_g`/`net_g`/`collected_g` (جرام)، المبلغ `payout_piasters`/`citizen_piasters` (قرش). الجسم الأصلي يُحفظ كاملاً.
- مع `DEVICE_TOKENS` يُفرض `kiosk_id` من التوكن، فلا يستطيع جهاز الكتابة باسم جهاز آخر.

## النشر
GitHub يخزّن الكود فقط، والسيرفر يحتاج استضافة تشغّل Node أو Docker:
- **Render**: New → Blueprint واختر المستودع (ملف `render.yaml` جاهز). أضف ADMIN_PASSWORD وAPI_TOKEN. القرص الدائم مطلوب لأن SQLite ملف.
- أو أي VPS: `docker build -t soil . && docker run -d -p 3000:3000 -v soil-data:/data -e ADMIN_PASSWORD=... -e API_TOKEN=... soil`

ضع رابط HTTPS النهائي في `SERVER_URL` بالكود (مثلاً `https://your-app.onrender.com/api/events`)، والتوكن في `API_TOKEN`، وشهادة الجذر في `ROOT_CA` (لـ Render/Let's Encrypt: ISRG Root X1).

## الاختبار
`npm test`
