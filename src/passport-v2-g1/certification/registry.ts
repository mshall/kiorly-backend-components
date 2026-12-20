import { ADOPTERS, createOpticalAdapter } from '../sdk/adopters/products';
import type { AdapterFactory } from './runner';

/** The six existing products plus the disposable seventh. The seventh lives only in fixtures: no migration, no deployment, no authentication code. */
export const SIX_PRODUCTS: Record<string, AdapterFactory> = { PHARMACY: ADOPTERS.PHARMACY, LAB: ADOPTERS.LAB, CLINIC: ADOPTERS.CLINIC, DENTAL: ADOPTERS.DENTAL, RADIOLOGY: ADOPTERS.RADIOLOGY, NURSING: ADOPTERS.NURSING };
export const SEVENTH: AdapterFactory = createOpticalAdapter;
export const ALL_SEVEN: Record<string, AdapterFactory> = { ...SIX_PRODUCTS, OPTICAL_DISPOSABLE: SEVENTH };
