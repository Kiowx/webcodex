export const DEFAULT_WEB_LOCALE = "zh-CN";

type LocaleEnvironment = {
  CODEX_WEB_LOCALE?: string;
};

export function resolveWebLocale(
  environment: LocaleEnvironment = process.env,
): string {
  const configuredLocale = environment.CODEX_WEB_LOCALE?.trim();
  if (!configuredLocale) {
    return DEFAULT_WEB_LOCALE;
  }

  try {
    return Intl.getCanonicalLocales(configuredLocale)[0] ?? DEFAULT_WEB_LOCALE;
  } catch {
    return DEFAULT_WEB_LOCALE;
  }
}
