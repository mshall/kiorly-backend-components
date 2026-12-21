/** Environment switch (the established TEST pattern, like PASSPORT_SUPPLY_INTELLIGENCE_ENABLED): default OFF unless "true". No registry flag is created or flipped. */
export const PASSPORT_V2_HUB_VAR = 'PASSPORT_V2_HUB_ENABLED';
export const passportV2HubOn = (): boolean => process.env[PASSPORT_V2_HUB_VAR] === 'true';
/** Delivery is only ever to the test sink. A real channel adapter is bound by a later, explicitly authorised change. */
export const hubSinkMode = (): 'TEST_SINK' => 'TEST_SINK';
