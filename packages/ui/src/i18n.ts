export const LANGUAGES = ['ar', 'en'] as const;

export type Language = (typeof LANGUAGES)[number];

export type Direction = 'rtl' | 'ltr';

export const DEFAULT_LANGUAGE: Language = 'ar';

export const LANGUAGE_STORAGE_KEY = 'penguin.lang';

const english = {
  productTagline: 'Local-first AI workspace',
  phaseLabel: 'S4 · Conversation',
  navChat: 'Chat',
  navSettings: 'Provider settings',
  themeLight: 'Light',
  themeDark: 'Dark',
  switchToLightTheme: 'Switch to light theme',
  switchToDarkTheme: 'Switch to dark theme',
  switchLanguage: 'العربية',
  switchLanguageLabel: 'Switch language to Arabic',
  sessionsTitle: 'Sessions',
  sessionsDescription: 'Your local conversations.',
  newConversation: 'New conversation',
  noSessions: 'No sessions yet',
  noSessionsHint: 'Start a new conversation to see it here.',
  loadingSessions: 'Loading sessions...',
  conversationTitle: 'Conversation',
  conversationDescription: 'Send a message to the local engine host.',
  selectSession: 'Select a session or start a new conversation.',
  messagesEmpty: 'No messages yet.',
  messageInputLabel: 'Your message',
  messagePlaceholder: 'Write a message...',
  send: 'Send',
  cancelRun: 'Cancel run',
  running: 'Running...',
  cancelling: 'Cancelling...',
  stopped: 'Run cancelled.',
  loadingMessages: 'Loading messages...',
  you: 'You',
  assistant: 'Assistant',
  tool: 'Tool',
  connectionTitle: 'Connect to the local engine host',
  connectionDescription: 'Enter the local auth token. It stays in memory only.',
  tokenLabel: 'Local auth token',
  connect: 'Connect',
  errorSessions: 'Could not load sessions.',
  errorMessages: 'Could not load messages.',
  errorSend: 'Could not send the message.',
  errorCreateSession: 'Could not create the session.',
  errorCancel: 'Could not cancel the run.',
  errorAuth: 'The auth token is not valid. Check PENGUIN_ENGINE_TOKEN.',
  errorUnreachable: 'The local host is not available. Start pnpm dev:server.',
  errorOrigin: 'The UI origin is not allowed by the local host.',
  errorRunInProgress: 'A run is already active for this session.',
  errorProviderConfig: 'Provider settings are incomplete. Choose a provider and model.',
  errorProviderKey: 'The API key is not stored or is not valid.',
  errorProviderLimit: 'The provider rate limit was reached.',
  errorProviderTimeout: 'The provider request timed out.',
  errorProviderNetwork: 'Could not reach the AI provider.',
  errorProviderHttp: 'The provider rejected the request.',
  errorProviderUnavailable: 'The provider is not available.',
  errorSecretStore: 'The OS secret store is not available.',
  errorStore: 'The local store could not save the message.',
  errorRunFailed: 'The run failed.',
  errorGeneric: 'The local host request failed.',
  settingsTitle: 'Provider settings',
  settingsDescription: 'The key is saved only in the OS keychain.',
  providerLabel: 'Provider',
  modelLabel: 'Model',
  modelPlaceholder: 'Model name (required)',
  modelHint: 'There is no default paid model.',
  apiKeyLabel: 'API key',
  apiKeyPlaceholder: 'Enter the key once',
  saveKey: 'Save key',
  savingKey: 'Saving...',
  deleteKey: 'Delete key',
  deletingKey: 'Deleting...',
  keySaved: 'Key saved in the OS keychain.',
  keyDeleted: 'Key deleted.',
  configured: 'Configured',
  notConfigured: 'Not configured',
  saveProviderSettings: 'Save provider settings',
  savingProviderSettings: 'Saving settings...',
  settingsSaved: 'Settings saved.',
  noProviderCall: 'This screen does not call the AI provider.',
  loadingProviders: 'Loading provider settings...',
  errorProviders: 'Could not load provider settings.',
  errorSaveKey: 'Could not save the API key.',
  errorDeleteKey: 'Could not delete the API key.',
  errorSettings: 'Could not save the provider settings.',
  keyRequired: 'Enter the API key first.',
  connectRequired: 'Connect to the local engine host first.',
  keyNotShown: 'The key will not be shown again after saving.',
  footer: 'Runs locally · no telemetry',
} as const;

export type TranslationKey = keyof typeof english;

const arabic: Record<TranslationKey, string> = {
  productTagline: 'مساحة عمل ذكاء اصطناعي محلية',
  phaseLabel: 'S4 · المحادثة',
  navChat: 'المحادثة',
  navSettings: 'إعدادات المزوّد',
  themeLight: 'فاتح',
  themeDark: 'داكن',
  switchToLightTheme: 'التبديل إلى الثيم الفاتح',
  switchToDarkTheme: 'التبديل إلى الثيم الداكن',
  switchLanguage: 'English',
  switchLanguageLabel: 'التبديل إلى اللغة الإنجليزية',
  sessionsTitle: 'الجلسات',
  sessionsDescription: 'محادثاتك المحلية.',
  newConversation: 'محادثة جديدة',
  noSessions: 'لا توجد جلسات بعد',
  noSessionsHint: 'ابدأ محادثة جديدة لتظهر هنا.',
  loadingSessions: 'جارٍ تحميل الجلسات...',
  conversationTitle: 'المحادثة',
  conversationDescription: 'أرسل رسالة إلى المضيف المحلي.',
  selectSession: 'اختر جلسة أو ابدأ محادثة جديدة.',
  messagesEmpty: 'لا توجد رسائل بعد.',
  messageInputLabel: 'رسالتك',
  messagePlaceholder: 'اكتب رسالة...',
  send: 'إرسال',
  cancelRun: 'إلغاء التشغيل',
  running: 'جارٍ التشغيل...',
  cancelling: 'جارٍ الإلغاء...',
  stopped: 'تم إلغاء التشغيل.',
  loadingMessages: 'جارٍ تحميل الرسائل...',
  you: 'أنت',
  assistant: 'المساعد',
  tool: 'أداة',
  connectionTitle: 'الاتصال بالمضيف المحلي',
  connectionDescription: 'أدخل رمز المصادقة المحلي. يبقى في الذاكرة فقط.',
  tokenLabel: 'رمز المصادقة المحلي',
  connect: 'اتصال',
  errorSessions: 'تعذر تحميل الجلسات.',
  errorMessages: 'تعذر تحميل الرسائل.',
  errorSend: 'تعذر إرسال الرسالة.',
  errorCreateSession: 'تعذر إنشاء الجلسة.',
  errorCancel: 'تعذر إلغاء التشغيل.',
  errorAuth: 'رمز المصادقة غير صالح. تحقق من PENGUIN_ENGINE_TOKEN.',
  errorUnreachable: 'المضيف المحلي غير متاح. شغّل pnpm dev:server.',
  errorOrigin: 'أصل الواجهة غير مسموح لدى المضيف المحلي.',
  errorRunInProgress: 'يوجد تشغيل نشط لهذه الجلسة.',
  errorProviderConfig: 'إعدادات المزوّد غير مكتملة. اختر مزوّداً ونموذجاً.',
  errorProviderKey: 'مفتاح API غير محفوظ أو غير صالح.',
  errorProviderLimit: 'تم بلوغ حد الطلبات لدى المزوّد.',
  errorProviderTimeout: 'انتهت مهلة طلب المزوّد.',
  errorProviderNetwork: 'تعذر الاتصال بمزوّد الذكاء الاصطناعي.',
  errorProviderHttp: 'رفض المزوّد الطلب.',
  errorProviderUnavailable: 'المزوّد غير متاح.',
  errorSecretStore: 'مخزن أسرار نظام التشغيل غير متاح.',
  errorStore: 'تعذر على المخزن المحلي حفظ الرسالة.',
  errorRunFailed: 'فشل تشغيل المحادثة.',
  errorGeneric: 'فشل طلب المضيف المحلي.',
  settingsTitle: 'إعدادات المزوّد',
  settingsDescription: 'يُحفظ المفتاح في مخزن أسرار نظام التشغيل فقط.',
  providerLabel: 'المزوّد',
  modelLabel: 'النموذج',
  modelPlaceholder: 'اسم النموذج (مطلوب)',
  modelHint: 'لا يوجد نموذج افتراضي مدفوع.',
  apiKeyLabel: 'مفتاح API',
  apiKeyPlaceholder: 'أدخل المفتاح مرة واحدة',
  saveKey: 'حفظ المفتاح',
  savingKey: 'جارٍ الحفظ...',
  deleteKey: 'حذف المفتاح',
  deletingKey: 'جارٍ الحذف...',
  keySaved: 'تم حفظ المفتاح في مخزن الأسرار.',
  keyDeleted: 'تم حذف المفتاح.',
  configured: 'مُهيأ',
  notConfigured: 'غير مهيأ',
  saveProviderSettings: 'حفظ إعدادات المزوّد',
  savingProviderSettings: 'جارٍ حفظ الإعدادات...',
  settingsSaved: 'تم حفظ الإعدادات.',
  noProviderCall: 'لا يتصل هذا الإعداد بمزوّد الذكاء الاصطناعي.',
  loadingProviders: 'جارٍ تحميل إعدادات المزوّد...',
  errorProviders: 'تعذر تحميل إعدادات المزوّد.',
  errorSaveKey: 'تعذر حفظ مفتاح API.',
  errorDeleteKey: 'تعذر حذف مفتاح API.',
  errorSettings: 'تعذر حفظ إعدادات المزوّد.',
  keyRequired: 'أدخل مفتاح API أولاً.',
  connectRequired: 'اتصل بالمضيف المحلي أولاً.',
  keyNotShown: 'لن يظهر المفتاح مرة أخرى بعد الحفظ.',
  footer: 'يعمل محلياً · بلا تتبّع',
};

export const translations: Record<Language, Record<TranslationKey, string>> = {
  ar: arabic,
  en: english,
};

export function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value);
}

export function getDirection(language: Language): Direction {
  return language === 'ar' ? 'rtl' : 'ltr';
}

export function translate(language: Language, key: TranslationKey): string {
  return translations[language][key];
}

export function readInitialLanguage(storage: Storage | undefined): Language {
  let stored: string | null;
  try {
    stored = storage?.getItem(LANGUAGE_STORAGE_KEY) ?? null;
  } catch {
    return DEFAULT_LANGUAGE;
  }
  return isLanguage(stored) ? stored : DEFAULT_LANGUAGE;
}

export function applyLanguage(language: Language, root: HTMLElement): void {
  root.setAttribute('lang', language);
  root.setAttribute('dir', getDirection(language));
}

export function storeLanguage(language: Language, storage: Storage | undefined): void {
  try {
    storage?.setItem(LANGUAGE_STORAGE_KEY, language);
  } catch {
    // Storage can be blocked. The in-memory language still applies for this window.
  }
}
