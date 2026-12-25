export const WALLET_ADAPTER_LOCALES = ['ar', 'en', 'fr', 'es'] as const;
export type WalletAdapterLocale = (typeof WALLET_ADAPTER_LOCALES)[number];

export const WALLET_ADAPTER_STRING_REVIEW_STATUS = 'MACHINE_DRAFT' as const;

export const WALLET_ADAPTER_MESSAGE_KEYS = [
  'wallet_adapter.unavailable_title',
  'wallet_adapter.unavailable_body',
] as const;
export type WalletAdapterMessageKey = (typeof WALLET_ADAPTER_MESSAGE_KEYS)[number];

type Table = Readonly<Record<WalletAdapterLocale, Readonly<Record<WalletAdapterMessageKey, string>>>>;

export const WALLET_ADAPTER_MESSAGES: Table = Object.freeze({
  en: Object.freeze({
    'wallet_adapter.unavailable_title': 'Wallet pass not available yet',
    'wallet_adapter.unavailable_body': 'A wallet pass cannot be added right now. You can use the code shown in the app instead.',
  }),
  ar: Object.freeze({
    'wallet_adapter.unavailable_title': 'بطاقة المحفظة غير متاحة بعد',
    'wallet_adapter.unavailable_body': 'لا يمكن إضافة بطاقة إلى المحفظة الآن. يمكنك استخدام الرمز الظاهر في التطبيق بدلاً من ذلك.',
  }),
  fr: Object.freeze({
    'wallet_adapter.unavailable_title': 'Carte de portefeuille indisponible',
    'wallet_adapter.unavailable_body': "La carte ne peut pas être ajoutée au portefeuille pour le moment. Vous pouvez utiliser le code affiché dans l'application.",
  }),
  es: Object.freeze({
    'wallet_adapter.unavailable_title': 'Tarjeta de cartera no disponible aún',
    'wallet_adapter.unavailable_body': 'La tarjeta no se puede añadir a la cartera en este momento. Puedes usar el código mostrado en la aplicación.',
  }),
});

export function walletAdapterMessage(locale: string, key: WalletAdapterMessageKey): string {
  const table = (WALLET_ADAPTER_MESSAGES as Record<string, Readonly<Record<WalletAdapterMessageKey, string>>>)[locale] ?? WALLET_ADAPTER_MESSAGES.en;
  return table[key] ?? WALLET_ADAPTER_MESSAGES.en[key];
}
