/** Entity-set scope of a scoped PLATFORM read (`kind` closed to `ENTITY_SET` in `platform-zone-read-policy.ts`); lives in `common` so shared `prisma` types can name it without importing `service-ports`. */
export interface EntitySetScope { kind: 'ENTITY_SET'; ids: string[] }
