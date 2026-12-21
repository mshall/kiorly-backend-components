export { ContentI18nModule } from './content-i18n.module';
export { ContentI18nService, cmsTranslationsEnabled, messagingFrEsEnabled, type ResolvedTranslation, type TranslationOverlay } from './content-i18n.service';
export { registerContentSources, staticSources, staticSource } from './content-i18n.sources';
export {
  checkTranslation, commsKeyCandidates, directionOf, effectiveMessagingStatus, emailHtml, placeholdersOf, renderability, sourceRevision, sourceRevisionOf, toContractStatus, truncateForPush,
  TRANSLATION_ENTITIES, TRANSLATION_LANGUAGES, type SourceItem, type TranslationEntity, type TranslationLanguage, type TranslationReview, type VendorStatus,
} from './content-i18n.core';
