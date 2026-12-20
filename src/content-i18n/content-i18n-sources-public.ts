/** Light barrel for modules that only REGISTER their translatable sources (no Nest, no Prisma): the engagement, comms and reference catalogue copy files import this one. */
export { registerContentSources, staticSources, staticSource } from './content-i18n.sources';
export {
  checkTranslation, commsKeyCandidates, directionOf, effectiveMessagingStatus, emailHtml, placeholdersOf, renderability, sourceRevision, sourceRevisionOf, toContractStatus, truncateForPush,
  TRANSLATION_ENTITIES, TRANSLATION_LANGUAGES, type SourceItem, type TranslationEntity, type TranslationLanguage, type TranslationReview, type VendorStatus,
} from './content-i18n.core';
