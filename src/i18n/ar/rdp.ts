import type { rdp as en } from "../en/rdp";
import type { Messages } from "../types";

/** Remote desktop (RDP) sessions, in Arabic. */
export const rdp: Messages<typeof en> = {
  terminalOnly: "غير متاح لأسطح المكتب البعيدة",
  view: {
    label: "سطح المكتب البعيد {address}",
    notYet: "اتصالات سطح المكتب البعيد غير متاحة بعد في هذا الإصدار.",
  },
  form: {
    host: "المضيف البعيد",
    hostPlaceholder: "المضيف أو المجال\\المستخدم@المضيف:المنفذ",
    namePlaceholder: "المجال\\المستخدم@المضيف",
    domain: "المجال (اختياري)",
    resolution: "الدقة",
    fit: "ملاءمة اللوحة",
    fixed: "حجم ثابت",
    width: "العرض",
    height: "الارتفاع",
    scale: "التحجيم",
    scaleAuto: "اتباع الشاشة",
    performance: "ملف تعريف الأداء",
    performanceAuto: "تلقائي",
    performanceLan: "شبكة محلية (LAN)",
    performanceBroadband: "نطاق عريض",
    performanceLow: "نطاق ترددي منخفض",
    adminSession: "الاتصال بجلسة المسؤول (وحدة التحكم)",
    clipboard: "مشاركة الحافظة",
    allowNonNla: "السماح بتسجيل الدخول دون مصادقة على مستوى الشبكة (NLA)",
    nonNlaWarning: "تُكتب كلمة المرور في شاشة تسجيل الدخول البعيدة؛ فيراها الخادم قبل أن يتحقق من هويتك.",
    gateway: "بوابة سطح المكتب البعيد (للعميل الأصلي فقط)",
    gatewayUser: "اسم مستخدم البوابة",
    passwordNote: "لا تُحفظ كلمة المرور مع الجلسة أبدًا: تُطلب عند الاتصال.",
    addressInvalid: "اكتب العنوان بالشكل [المجال\\]المستخدم@المضيف[:المنفذ]",
    controlCharacters: "لا يمكن أن تحتوي الحقول على أحرف تحكم مثل علامات الجدولة أو فواصل الأسطر",
    invalidValue: "يحتوي أحد الإعدادات على قيمة لا يمكن لهذا الإصدار حفظها",
    usernameBackslash: "لا يمكن أن يحتوي اسم المستخدم على \\: اكتب المجال في حقل المجال",
    domainInvalid: "لا يمكن أن يحتوي المجال على \\ أو @",
    sizeRange: "يجب أن يكون العرض والارتفاع عددين صحيحين من {min} إلى {max}",
  },
  quickConnect: {
    protocol: "البروتوكول",
    title: "جلسة RDP",
    address: "العنوان",
    addressPlaceholder: "المجال\\المستخدم@المضيف:المنفذ",
  },
  import: {
    skippedInvalid: "جلسات RDP ذات عنوان أو منفذ أو اسم مستخدم غير صالح",
  },
  palette: {
    newConnection: "اتصال RDP جديد",
  },
};
