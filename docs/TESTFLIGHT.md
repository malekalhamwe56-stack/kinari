# رفع التطبيق إلى TestFlight (دليل بالعربية)

> **تنبيه صريح:** مسار الرفع هذا (`.github/workflows/testflight.yml`) **لم يُشغَّل قط**. بناء المحاكي واختبارات الوحدة تنجح على CI، لكن
> التوقيع وإنشاء الأرشيف والرفع لم يُجرَّبا، ولم يُشغَّل التطبيق على جهاز بعد. توقّع أن يلزم تعديل أو أكثر قبل أن ينجح الرفع.
> الأخطاء تظهر كـ Annotations في صفحة التشغيل وفي Summary.

## ما الذي ستحصل عليه

بعد نجاح كل الخطوات: تشغّل workflow يدويًا من GitHub، فيبني GitHub التطبيق على جهاز macOS ويوقّعه عبر مفتاح App Store Connect API
ويرفعه إلى TestFlight. لا تُخزَّن أي شهادات أو ملفات provisioning في GitHub.

## الشرط الأهم: التطبيق لا يعمل بدون خادم

التطبيق يتصل بـ **API** وبـ **Supabase**. إن لم يكن عندك خادم منشور ومشروع Supabase فسيفتح التطبيق على شاشة خطأ أو لن يسجّل الدخول.
قبل أول اختبار حقيقي يلزمك:

1. مشروع Supabase (Auth: البريد OTP وApple، وقاعدة بيانات، وحاوية تخزين **خاصة**).
2. تطبيق المهاجرات: `infra/migrate.sh` (بدون `--with-dev-shim`).
3. نشر الـ API والـ worker على استضافة تدعم Docker أو Node 22 مع ffmpeg، بعنوان **HTTPS** عام.
4. متغيرات البيئة الخاصة بالخادم: انظر `docs/DEPLOYMENT.md` (كلها أسرار ولا تذهب إلى GitHub Variables الخاصة بالتطبيق).

لم أنشر شيئًا من هذا لأنه يحتاج حساباتك. الأوامر والخطوات موجودة في `docs/DEPLOYMENT.md`، وكلها غير مجرَّبة على بنية حقيقية.

## الخطوات على Apple

1. **معرّف الحزمة (Bundle ID):** الافتراضي `app.kinari.ios` اسم عمل فقط وقد يكون محجوزًا. اختر معرّفًا يخصك مثل `com.<اسمك>.kinari`.
   سجّله في Certificates, Identifiers & Profiles بالقدرات: Sign in with Apple, Push Notifications, Associated Domains.
   (Associated Domains يشير حاليًا إلى `kinari.app` وهو نطاق لا أعرف أنك تملكه: غيّره في `ios/KinariApp/KinariApp.entitlements` أو أزله.)
2. **أنشئ التطبيق** في App Store Connect → Apps → New App بنفس الـ Bundle ID. الاسم الظاهر يجب أن يكون متاحًا لدى Apple.
3. **مفتاح API:** App Store Connect → Users and Access → Integrations → App Store Connect API → أنشئ **Team Key** بدور
   **Admin** (أنصح به: التوقيع السحابي قد يفشل بدور أقل، ولم أتحقق من الحد الأدنى المطلوب). نزّل ملف `.p8` **مرة واحدة فقط** (لن يتيح لك Apple تنزيله ثانية)،
   وسجّل **Key ID** و**Issuer ID**.
4. **Team ID:** من developer.apple.com → Membership details (10 أحرف).

## الإعدادات على GitHub

المستودع → Settings → Secrets and variables → Actions.

**Secrets** (سرية):

| الاسم | القيمة |
|---|---|
| `ASC_KEY_ID` | Key ID |
| `ASC_ISSUER_ID` | Issuer ID |
| `ASC_KEY_P8` | **كامل** محتوى ملف `.p8` بما فيه سطري BEGIN/END |

**Variables** (قيم عامة غير سرية):

| الاسم | القيمة |
|---|---|
| `APPLE_TEAM_ID` | معرّف الفريق |
| `BUNDLE_ID` | معرّف الحزمة الذي سجّلته |
| `KINARI_API_URL` | عنوان الـ API العام، يبدأ بـ `https://` |
| `KINARI_SUPABASE_URL` | عنوان مشروع Supabase |
| `KINARI_SUPABASE_ANON_KEY` | مفتاح **anon / publishable** فقط. **لا تضع service_role هنا أبدًا** |

لا ترسل لي هذه الأسرار في المحادثة. ضعها في GitHub مباشرة.

## التشغيل

1. تبويب **Actions** → `ci`: تأكد أن البناء على macOS ينجح (هذا أول ترجمة حقيقية للكود).
2. Actions → `testflight` → **Run workflow**.
3. بعد نجاحه تنتظر معالجة Apple (غالبًا 10–30 دقيقة)، ثم يظهر في App Store Connect → TestFlight.
4. أضف نفسك في **Internal Testing** (حسابات الفريق فقط، لا تحتاج مراجعة Apple). الاختبار الخارجي يحتاج مراجعة بيتا من Apple.
5. ثبّت تطبيق TestFlight على الآيفون وافتح الدعوة.

كل تشغيل يستخدم رقم التشغيل في GitHub كرقم بناء (`CURRENT_PROJECT_VERSION`) فلا يتكرر.

## ما قد يفشل (متوقع)

- **أخطاء بناء الجهاز (Release)**: بناء المحاكي ينجح، لكن بناء Release للجهاز لم يُجرَّب، وقد تظهر أخطاء مختلفة.
- **فشل التوقيع**: غالبًا بسبب دور مفتاح API أقل من اللازم، أو أن Bundle ID غير مسجَّل، أو قدرة (Capability) ناقصة.
- **رفض التحقق عند الرفع**: مثلًا ناقص مفتاح في Info.plist أو أيقونة. الأيقونة الحالية **مؤقتة** (1024×1024 بدون شفافية) وتصلح للاختبار لا للإصدار.
- **تسجيل Apple داخل التطبيق**: يلزم ضبط مزود Apple في Supabase (Services ID وKey) ولم يُجرَّب.
- **الدفع**: المنتجات داخل التطبيق تحتاج إنشاءها في App Store Connect (انظر `docs/APP_STORE.md`)، وإلا تفشل الشاشة بدون أن يمنع هذا الدخول.

## ما لا يغطيه هذا الدليل

الإصدار العام على App Store (مراجعة Apple، سياسة الخصوصية، الشروط، تقييم العمر). انظر `docs/APP_STORE.md`.
