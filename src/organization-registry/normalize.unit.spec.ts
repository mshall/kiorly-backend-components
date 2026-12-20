import { identifierKey, nameKey } from './normalize';

describe('identity comparison keys', () => {
  it('reads the same registration number however it was typed', () => {
    expect(identifierKey('lic-001 / 7')).toBe(identifierKey('LIC 1/007'));
    expect(identifierKey('١٢٣٤')).toBe('1234');
    expect(identifierKey('1007')).not.toBe(identifierKey('17'));
  });
  it('folds Arabic letter forms, diacritics and titles in names', () => {
    expect(nameKey('د. أَحمد  علي')).toBe(nameKey('احمد على'));
    expect(nameKey('Dr. José Ali')).toBe('jose ali');
  });
});
