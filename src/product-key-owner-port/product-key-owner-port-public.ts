export {
  PRODUCT_KEY_OWNER_PORT, PRODUCT_KEY_OWNER_PORT_NAME, PRODUCT_KEY_OWNER_OPS, PRODUCT_KEY_OWNER_ERROR, PRODUCT_KEY_OWNER_LIMITS, ProductKeyOwnerPortError,
  assertProductKeyOwnerCall, normalizeProductSecretAnswer, productKeyOwnerPortMode,
  type ProductKeyOwnerPort, type ProductKeyOwnerOp, type ProductKeyOwnerPortMode, type ProductSecretAnswer, type ProductSecretView,
} from '../common/ports/product-key-owner-port';
export { RemoteProductKeyOwnerPort, productKeyOwnerHttpError, assertProductKeyOwnerPortConfig } from './remote-product-key-owner-port';
