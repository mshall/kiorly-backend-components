import { birthDate, personName } from './person-fields';

describe('person fields', () => {
  it.each(['unknown', ' N/A ', 'Test Test', '-', '123', 'x', 'مجهول', 'غير  معروف', 'XXX'])('refuses the placeholder name %j', (n) => expect(() => personName(n)).toThrow());
  it.each(['Na Li', 'Testa Rossi', 'Mona Ali', 'منى علي', "O'Neil", 'Nour'])('accepts %j', (n) => expect(personName(n)).toBe(n));
  it.each(['2999-01-01', '1800-01-01', '2020-02-30', 'yesterday', ''])('refuses the birth date %j', (d) => expect(() => birthDate(d)).toThrow());
  it('accepts a real birth date', () => expect(birthDate('2020-02-29').toISOString()).toContain('2020-02-29'));
});
